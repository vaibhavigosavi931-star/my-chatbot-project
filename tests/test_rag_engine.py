import io
import sys
import unittest
from pathlib import Path

from pypdf import PdfWriter

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))

import rag_engine  # noqa: E402


def make_pdf_bytes_with_pages(page_count: int) -> bytes:
    """Create a valid minimal PDF with empty pages for structural testing."""
    writer = PdfWriter()
    for _ in range(page_count):
        writer.add_blank_page(width=612, height=792)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


class TestRagEngine(unittest.TestCase):
    def test_chunk_text_splits_with_overlap(self):
        text = "Sentence one about neural networks. " * 40
        chunks = rag_engine.chunk_text(text, chunk_size=200, overlap=40)
        self.assertGreater(len(chunks), 2)
        for c in chunks:
            self.assertLessEqual(len(c), 240)

    def test_retrieve_relevant_chunks_ranks_matching_page_first(self):
        chunks = [
            {"docName": "notes.pdf", "pageNumber": 1, "chunkIndex": 0, "content": "Introduction to databases and SQL joins."},
            {"docName": "notes.pdf", "pageNumber": 4, "chunkIndex": 0, "content": "Backpropagation computes gradients using the chain rule in neural networks."},
            {"docName": "notes.pdf", "pageNumber": 9, "chunkIndex": 0, "content": "Operating systems manage virtual memory and scheduling."},
        ]
        results = rag_engine.retrieve_relevant_chunks("How does backpropagation compute gradients?", chunks, top_k=2)
        self.assertEqual(results[0]["pageNumber"], 4)

    def test_retrieve_explicit_page_reference_boosts_page(self):
        chunks = [
            {"docName": "book.pdf", "pageNumber": 2, "chunkIndex": 0, "content": "Alpha topic"},
            {"docName": "book.pdf", "pageNumber": 7, "chunkIndex": 0, "content": "Beta topic"},
        ]
        results = rag_engine.retrieve_relevant_chunks("Explain page 7", chunks, top_k=1)
        self.assertEqual(results[0]["pageNumber"], 7)

    def test_extract_pdf_chunks_handles_blank_pages(self):
        pdf_bytes = make_pdf_bytes_with_pages(2)
        result = rag_engine.extract_pdf_chunks(pdf_bytes)
        self.assertEqual(result["pageCount"], 2)
        self.assertEqual(result["pagesWithText"], 0)
        self.assertEqual(result["chunks"], [])


if __name__ == "__main__":
    unittest.main()
