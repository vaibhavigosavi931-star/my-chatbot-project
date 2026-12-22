"""Python PDF extraction and RAG retrieval engine.

Extracts text page-by-page from uploaded PDFs using pypdf and retrieves
relevant chunks with page references using TF-IDF + lexical scoring.
"""

from __future__ import annotations

import base64
import io
import json
import math
import re
import sys
from collections import Counter
from typing import Any

from pypdf import PdfReader

try:
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.metrics.pairwise import cosine_similarity

    HAS_SKLEARN = True
except Exception:
    HAS_SKLEARN = False

_WORD_RE = re.compile(r"[a-zA-Z0-9]{2,}")
_SUMMARY_HINT_RE = re.compile(
    r"\b(summar(?:y|ize|ise)|overview|tl;?dr|main points?|key takeaways?|what is this (?:pdf|doc|document|file|book|notes?) about|explain (?:this|the) (?:pdf|doc|document))\b",
    re.IGNORECASE,
)


def clean_page_text(raw: str) -> str:
    """Normalize PDF page text whitespace while preserving paragraph breaks."""
    if not raw:
        return ""
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in raw.replace("\r\n", "\n").split("\n")]
    paragraphs: list[str] = []
    current: list[str] = []
    for ln in lines:
        if not ln:
            if current:
                paragraphs.append(" ".join(current))
                current = []
        else:
            current.append(ln)
    if current:
        paragraphs.append(" ".join(current))
    return "\n\n".join(paragraphs).strip()


def chunk_text(text: str, chunk_size: int = 900, overlap: int = 150) -> list[str]:
    """Split text into overlapping chunks near sentence/whitespace boundaries."""
    if not text:
        return []
    if len(text) <= chunk_size:
        return [text]

    chunks: list[str] = []
    start = 0
    n = len(text)
    while start < n:
        end = min(start + chunk_size, n)
        if end < n:
            split_at = max(
                text.rfind(". ", start + chunk_size // 2, end),
                text.rfind("\n", start + chunk_size // 2, end),
                text.rfind(" ", start + chunk_size // 2, end),
            )
            if split_at > start:
                end = split_at + 1
        piece = text[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= n:
            break
        start = max(start + 1, end - overlap)
    return chunks


def extract_pdf_chunks(
    pdf_bytes: bytes, chunk_size: int = 900, overlap: int = 150
) -> dict[str, Any]:
    """Extract per-page text and overlapping chunks from PDF bytes."""
    reader = PdfReader(io.BytesIO(pdf_bytes))
    page_count = len(reader.pages)
    chunks: list[dict[str, Any]] = []
    pages_with_text = 0

    for idx, page in enumerate(reader.pages, start=1):
        try:
            raw_text = page.extract_text() or ""
        except Exception:
            raw_text = ""
        cleaned = clean_page_text(raw_text)
        if not cleaned:
            continue
        pages_with_text += 1
        for chunk_idx, piece in enumerate(chunk_text(cleaned, chunk_size=chunk_size, overlap=overlap)):
            chunks.append(
                {
                    "pageNumber": idx,
                    "chunkIndex": chunk_idx,
                    "content": piece,
                }
            )

    return {
        "pageCount": page_count,
        "pagesWithText": pages_with_text,
        "chunks": chunks,
    }


def _tokenize(text: str) -> list[str]:
    return [w.lower() for w in _WORD_RE.findall(text or "")]


def _fallback_tfidf_scores(query: str, docs: list[str]) -> list[float]:
    q_tokens = _tokenize(query)
    if not q_tokens:
        return [0.0] * len(docs)
    doc_tokens_list = [_tokenize(d) for d in docs]
    n_docs = len(docs)
    df: Counter[str] = Counter()
    for tokens in doc_tokens_list:
        df.update(set(tokens))

    q_tf = Counter(q_tokens)
    scores: list[float] = []
    for tokens in doc_tokens_list:
        if not tokens:
            scores.append(0.0)
            continue
        d_tf = Counter(tokens)
        dot = 0.0
        q_norm = 0.0
        d_norm = 0.0
        for term, cnt in q_tf.items():
            idf = math.log((1 + n_docs) / (1 + df.get(term, 0))) + 1.0
            w = cnt * idf
            q_norm += w * w
            if term in d_tf:
                dot += w * (d_tf[term] * idf)
        for term, cnt in d_tf.items():
            idf = math.log((1 + n_docs) / (1 + df.get(term, 0))) + 1.0
            dw = cnt * idf
            d_norm += dw * dw
        denom = math.sqrt(q_norm) * math.sqrt(d_norm)
        scores.append(dot / denom if denom > 0 else 0.0)
    return scores


def retrieve_relevant_chunks(
    query: str, chunks: list[dict[str, Any]], top_k: int = 6
) -> list[dict[str, Any]]:
    """Rank and return top-K relevant PDF chunks for a user query."""
    if not chunks:
        return []

    top_k = max(1, min(top_k, len(chunks)))
    docs = [str(c.get("content") or "") for c in chunks]

    # Check explicit page number mention (e.g., "page 5" or "p. 12")
    explicit_pages = {
        int(m)
        for m in re.findall(r"\b(?:page|p\.?)\s*(\d+)\b", query or "", flags=re.IGNORECASE)
    }

    if HAS_SKLEARN and len(docs) >= 1:
        try:
            vectorizer = TfidfVectorizer(
                ngram_range=(1, 2),
                stop_words="english",
                lowercase=True,
                sublinear_tf=True,
            )
            matrix = vectorizer.fit_transform([query or ""] + docs)
            sims = cosine_similarity(matrix[0:1], matrix[1:])[0].tolist()
        except Exception:
            sims = _fallback_tfidf_scores(query or "", docs)
    else:
        sims = _fallback_tfidf_scores(query or "", docs)

    q_terms = set(_tokenize(query or ""))
    scored: list[tuple[float, int, dict[str, Any]]] = []
    for idx, chunk in enumerate(chunks):
        c_terms = set(_tokenize(docs[idx]))
        overlap_bonus = (len(q_terms & c_terms) / len(q_terms)) * 0.25 if q_terms else 0.0
        page_bonus = 0.6 if int(chunk.get("pageNumber", 0)) in explicit_pages else 0.0
        total_score = float(sims[idx]) + overlap_bonus + page_bonus
        scored.append((total_score, idx, chunk))

    is_summary = bool(_SUMMARY_HINT_RE.search(query or ""))
    max_score = max(s for s, _, _ in scored) if scored else 0.0

    # For broad summary prompts or low-signal queries, spread samples across the document
    if is_summary or max_score < 0.03:
        if len(chunks) <= top_k:
            selected = list(enumerate(chunks))
        else:
            step = (len(chunks) - 1) / (top_k - 1)
            indices = sorted({round(i * step) for i in range(top_k)})
            selected = [(i, chunks[i]) for i in indices]
        return [
            {
                **c,
                "score": round(next((s for s, idx, _ in scored if idx == i), 0.1), 4),
            }
            for i, c in selected
        ]

    scored.sort(key=lambda item: item[0], reverse=True)
    results: list[dict[str, Any]] = []
    for score, _, chunk in scored[:top_k]:
        results.append({**chunk, "score": round(score, 4)})
    return results


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    raw = sys.stdin.read()
    request = json.loads(raw) if raw.strip() else {}
    action = request.get("action")

    try:
        if action == "extract":
            pdf_b64 = request.get("pdfBase64") or ""
            pdf_bytes = base64.b64decode(pdf_b64)
            result = extract_pdf_chunks(pdf_bytes)
            sys.stdout.write(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
            return 0

        if action == "retrieve":
            query = request.get("query") or ""
            chunks = request.get("chunks") or []
            top_k = int(request.get("topK") or 6)
            result = retrieve_relevant_chunks(query, chunks, top_k=top_k)
            sys.stdout.write(json.dumps({"ok": True, "chunks": result}, ensure_ascii=False))
            return 0

        sys.stdout.write(json.dumps({"ok": False, "error": f"Unknown action: {action}"}))
        return 1
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
