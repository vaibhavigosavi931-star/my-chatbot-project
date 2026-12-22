"""Python AI engine for streaming chat completions and discovering models.

Reads a JSON payload from stdin and writes newline-delimited JSON events
to stdout so the web server can stream responses over SSE in real time.
"""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterator

PROVIDER_DEFAULTS: dict[str, dict[str, Any]] = {
    "gemini": {
        "model": "gemini-3.1-flash-lite",
        "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
        "models": [
            "gemini-3.1-flash-lite",
            "gemini-3.5-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.8-flash",
            "gemini-flash-latest",
            "gemini-pro-latest",
        ],
    },
    "openai": {
        "model": "gpt-4o-mini",
        "baseUrl": "https://api.openai.com/v1",
        "models": ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini", "gpt-4.1"],
    },
    "ollama": {
        "model": "llama3.2",
        "baseUrl": "http://localhost:11434",
        "models": ["llama3.2", "qwen2.5", "mistral", "gemma3"],
    },
}

_DATA_URL_RE = re.compile(r"^data:([^;]+);base64,(.+)$", re.DOTALL)


def emit(event_type: str, **payload: Any) -> None:
    """Write a single NDJSON event to stdout immediately."""
    sys.stdout.write(json.dumps({"type": event_type, **payload}, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def parse_data_url(data_url: str) -> tuple[str, str] | None:
    """Extract (mime_type, base64_data) from a data URL string."""
    if not isinstance(data_url, str):
        return None
    match = _DATA_URL_RE.match(data_url)
    if not match:
        return None
    return match.group(1), match.group(2)


def format_text_attachment(attachment: dict[str, Any]) -> str:
    """Format an attached text or code file for inclusion in a prompt."""
    name = attachment.get("name") or "attachment.txt"
    content = attachment.get("textContent") or ""
    return f"\n\n[Attached file: {name}]\n```\n{content}\n```"


def build_gemini_payload(
    messages: list[dict[str, Any]], system_prompt: str
) -> dict[str, Any]:
    """Build a Gemini generateContent/streamGenerateContent request payload."""
    contents: list[dict[str, Any]] = []
    for msg in messages:
        parts: list[dict[str, Any]] = []
        text = msg.get("content") or ""
        for att in msg.get("attachments") or []:
            if att.get("kind") == "image" and att.get("dataUrl"):
                parsed = parse_data_url(att["dataUrl"])
                if parsed:
                    mime_type, b64_data = parsed
                    parts.append({"inlineData": {"mimeType": mime_type, "data": b64_data}})
            elif att.get("kind") == "text" and att.get("textContent"):
                text += format_text_attachment(att)

        if text or not parts:
            parts.insert(0, {"text": text or " "})

        contents.append(
            {
                "role": "model" if msg.get("role") == "assistant" else "user",
                "parts": parts,
            }
        )

    payload: dict[str, Any] = {"contents": contents}
    if system_prompt and system_prompt.strip():
        payload["systemInstruction"] = {"parts": [{"text": system_prompt.strip()}]}
    return payload


def build_openai_messages(
    messages: list[dict[str, Any]], system_prompt: str
) -> list[dict[str, Any]]:
    """Build an OpenAI-compatible chat/completions messages array."""
    out: list[dict[str, Any]] = []
    if system_prompt and system_prompt.strip():
        out.append({"role": "system", "content": system_prompt.strip()})

    for msg in messages:
        attachments = msg.get("attachments") or []
        image_atts = [a for a in attachments if a.get("kind") == "image" and a.get("dataUrl")]
        text_atts = [a for a in attachments if a.get("kind") == "text" and a.get("textContent")]

        text = msg.get("content") or ""
        for att in text_atts:
            text += format_text_attachment(att)

        if image_atts and msg.get("role") == "user":
            parts: list[dict[str, Any]] = []
            if text:
                parts.append({"type": "text", "text": text})
            for img in image_atts:
                parts.append({"type": "image_url", "image_url": {"url": img["dataUrl"]}})
            out.append({"role": "user", "content": parts})
        else:
            out.append(
                {
                    "role": "assistant" if msg.get("role") == "assistant" else "user",
                    "content": text,
                }
            )
    return out


def build_ollama_messages(
    messages: list[dict[str, Any]], system_prompt: str
) -> list[dict[str, Any]]:
    """Build an Ollama /api/chat messages array."""
    out: list[dict[str, Any]] = []
    if system_prompt and system_prompt.strip():
        out.append({"role": "system", "content": system_prompt.strip()})

    for msg in messages:
        text = msg.get("content") or ""
        images: list[str] = []
        for att in msg.get("attachments") or []:
            if att.get("kind") == "image" and att.get("dataUrl"):
                parsed = parse_data_url(att["dataUrl"])
                if parsed:
                    images.append(parsed[1])
            elif att.get("kind") == "text" and att.get("textContent"):
                text += format_text_attachment(att)

        entry: dict[str, Any] = {
            "role": "assistant" if msg.get("role") == "assistant" else "user",
            "content": text,
        }
        if images:
            entry["images"] = images
        out.append(entry)
    return out


def extract_http_error(err: urllib.error.HTTPError) -> str:
    """Parse a concise error message from an HTTP error response."""
    try:
        raw = err.read().decode("utf-8", errors="replace")
        if not raw:
            return f"HTTP {err.code} {err.reason}"
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            nested = parsed.get("error")
            if isinstance(nested, dict) and nested.get("message"):
                return str(nested["message"])
            if isinstance(nested, str):
                return nested
            if parsed.get("message"):
                return str(parsed["message"])
        return f"HTTP {err.code}: {raw[:300]}"
    except Exception:
        return f"HTTP {err.code} {err.reason}"


def open_with_retry(
    request: urllib.request.Request, timeout: int = 120, retry_503: bool = False
):
    """Open an HTTP request, optionally retrying once on transient 503 overload."""
    attempts = 2 if retry_503 else 1
    for attempt in range(attempts):
        try:
            return urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as err:
            if err.code == 503 and attempt + 1 < attempts:
                time.sleep(0.8)
                continue
            raise RuntimeError(extract_http_error(err)) from err


def iter_lines(response) -> Iterator[str]:
    """Yield decoded lines incrementally from an HTTP streaming response."""
    while True:
        raw_line = response.readline()
        if not raw_line:
            break
        yield raw_line.decode("utf-8", errors="replace").rstrip("\r\n")


def stream_gemini(config: dict[str, Any], messages: list[dict[str, Any]]) -> Iterator[str]:
    """Stream text deltas from Google Gemini via SSE."""
    api_key = (config.get("apiKey") or "").strip()
    if not api_key:
        raise RuntimeError("Gemini API key is not configured. Add it in Settings to start chatting.")

    model = (config.get("model") or PROVIDER_DEFAULTS["gemini"]["model"]).removeprefix("models/")
    base_url = (config.get("baseUrl") or PROVIDER_DEFAULTS["gemini"]["baseUrl"]).rstrip("/")
    url = f"{base_url}/models/{urllib.parse.quote(model, safe='')}:streamGenerateContent?alt=sse"
    payload = build_gemini_payload(messages, config.get("systemPrompt") or "")

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        method="POST",
    )

    with open_with_retry(req, timeout=120, retry_503=True) as resp:
        for line in iter_lines(resp):
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str or data_str == "[DONE]":
                continue
            try:
                parsed = json.loads(data_str)
            except json.JSONDecodeError:
                continue
            candidates = parsed.get("candidates") or []
            if not candidates:
                continue
            parts = (candidates[0].get("content") or {}).get("parts") or []
            for part in parts:
                text = part.get("text")
                if isinstance(text, str) and text and not part.get("thought"):
                    yield text


def stream_openai(config: dict[str, Any], messages: list[dict[str, Any]]) -> Iterator[str]:
    """Stream text deltas from an OpenAI-compatible chat/completions endpoint."""
    api_key = (config.get("apiKey") or "").strip()
    if not api_key:
        raise RuntimeError("API key is not configured. Add it in Settings to start chatting.")

    model = config.get("model") or PROVIDER_DEFAULTS["openai"]["model"]
    base_url = (config.get("baseUrl") or PROVIDER_DEFAULTS["openai"]["baseUrl"]).rstrip("/")
    url = f"{base_url}/chat/completions"
    payload = {
        "model": model,
        "stream": True,
        "messages": build_openai_messages(messages, config.get("systemPrompt") or ""),
    }

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )

    with open_with_retry(req, timeout=120) as resp:
        for line in iter_lines(resp):
            if not line.startswith("data:"):
                continue
            data_str = line[5:].strip()
            if not data_str:
                continue
            if data_str == "[DONE]":
                break
            try:
                parsed = json.loads(data_str)
            except json.JSONDecodeError:
                continue
            choices = parsed.get("choices") or []
            if not choices:
                continue
            delta = (choices[0].get("delta") or {}).get("content")
            if isinstance(delta, str) and delta:
                yield delta


def stream_ollama(config: dict[str, Any], messages: list[dict[str, Any]]) -> Iterator[str]:
    """Stream text tokens from a local Ollama server."""
    model = config.get("model") or PROVIDER_DEFAULTS["ollama"]["model"]
    base_url = (config.get("baseUrl") or PROVIDER_DEFAULTS["ollama"]["baseUrl"]).rstrip("/")
    url = f"{base_url}/api/chat"
    payload = {
        "model": model,
        "stream": True,
        "messages": build_ollama_messages(messages, config.get("systemPrompt") or ""),
    }

    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    try:
        resp_ctx = open_with_retry(req, timeout=120)
    except urllib.error.URLError as err:
        raise RuntimeError(
            f"Could not connect to Ollama at {base_url}. Make sure Ollama is running. ({err.reason})"
        ) from err

    with resp_ctx as resp:
        for line in iter_lines(resp):
            trimmed = line.strip()
            if not trimmed:
                continue
            try:
                parsed = json.loads(trimmed)
            except json.JSONDecodeError:
                continue
            if parsed.get("error"):
                raise RuntimeError(str(parsed["error"]))
            token = (parsed.get("message") or {}).get("content")
            if isinstance(token, str) and token:
                yield token


def fetch_available_models(config: dict[str, Any]) -> dict[str, Any]:
    """Fetch live available models for the configured provider, with safe fallback defaults."""
    provider = config.get("provider") or "gemini"
    defaults = PROVIDER_DEFAULTS.get(provider, {}).get("models", [])
    base_url = (config.get("baseUrl") or PROVIDER_DEFAULTS.get(provider, {}).get("baseUrl", "")).rstrip("/")
    api_key = (config.get("apiKey") or "").strip()

    try:
        if provider == "gemini":
            if not api_key:
                return {"models": defaults, "source": "defaults"}
            req = urllib.request.Request(
                f"{base_url}/models",
                headers={"x-goog-api-key": api_key},
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            models = [
                str(m.get("name", "")).removeprefix("models/")
                for m in data.get("models") or []
                if "generateContent" in (m.get("supportedGenerationMethods") or [])
                and "embedding" not in str(m.get("name", ""))
            ]
            return {"models": models or defaults, "source": "live" if models else "defaults"}

        if provider == "openai":
            if not api_key:
                return {"models": defaults, "source": "defaults"}
            req = urllib.request.Request(
                f"{base_url}/models",
                headers={"Authorization": f"Bearer {api_key}"},
            )
            with urllib.request.urlopen(req, timeout=8) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            models = sorted(str(m.get("id")) for m in data.get("data") or [] if m.get("id"))
            return {"models": models or defaults, "source": "live" if models else "defaults"}

        if provider == "ollama":
            req = urllib.request.Request(f"{base_url}/api/tags")
            with urllib.request.urlopen(req, timeout=4) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            models = [str(m.get("name")) for m in data.get("models") or [] if m.get("name")]
            return {"models": models or defaults, "source": "live" if models else "defaults"}
    except Exception:
        return {"models": defaults, "source": "defaults"}

    return {"models": defaults, "source": "defaults"}


def stream_assistant(config: dict[str, Any], messages: list[dict[str, Any]]) -> Iterator[str]:
    """Dispatch streaming generation to the active provider."""
    provider = config.get("provider")
    if provider == "gemini":
        yield from stream_gemini(config, messages)
    elif provider == "openai":
        yield from stream_openai(config, messages)
    elif provider == "ollama":
        yield from stream_ollama(config, messages)
    else:
        raise RuntimeError(f"Unsupported provider: {provider}")


def main() -> int:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)

    raw_input = sys.stdin.read()
    request = json.loads(raw_input) if raw_input.strip() else {}
    action = request.get("action")
    config = request.get("config") or {}
    messages = request.get("messages") or []

    try:
        if action == "models":
            emit("models", result=fetch_available_models(config))
            return 0

        if action == "stream":
            for chunk in stream_assistant(config, messages):
                emit("chunk", text=chunk)
            emit("done")
            return 0

        emit("error", error=f"Unknown action: {action}")
        return 1
    except Exception as exc:
        emit("error", error=str(exc) or "Python AI engine error.")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
