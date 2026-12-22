import { PROVIDER_DEFAULTS } from './config.mjs';

function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], base64: match[2] };
}

function formatTextAttachment(att) {
  const name = att.name || 'attachment.txt';
  const text = typeof att.textContent === 'string' ? att.textContent : '';
  return `\n\n[Attached file: ${name}]\n\`\`\`\n${text}\n\`\`\``;
}

function buildGeminiContents(messages) {
  return messages.map((msg) => {
    const parts = [];
    let text = msg.content || '';
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];

    for (const att of attachments) {
      if (att.kind === 'image' && att.dataUrl) {
        const parsed = parseDataUrl(att.dataUrl);
        if (parsed) {
          parts.push({
            inlineData: {
              mimeType: parsed.mimeType,
              data: parsed.base64
            }
          });
        }
      } else if (att.kind === 'text' && att.textContent) {
        text += formatTextAttachment(att);
      }
    }

    if (text || parts.length === 0) {
      parts.unshift({ text: text || ' ' });
    }

    return {
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts
    };
  });
}

function buildOpenAIMessages(messages, systemPrompt) {
  const out = [];
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt.trim() });
  }

  for (const msg of messages) {
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    const imageAtts = attachments.filter((a) => a.kind === 'image' && a.dataUrl);
    const textAtts = attachments.filter((a) => a.kind === 'text' && a.textContent);

    let text = msg.content || '';
    for (const att of textAtts) {
      text += formatTextAttachment(att);
    }

    if (imageAtts.length > 0 && msg.role === 'user') {
      const contentParts = [];
      if (text) {
        contentParts.push({ type: 'text', text });
      }
      for (const img of imageAtts) {
        contentParts.push({
          type: 'image_url',
          image_url: { url: img.dataUrl }
        });
      }
      out.push({ role: 'user', content: contentParts });
    } else {
      out.push({
        role: msg.role === 'assistant' ? 'assistant' : 'user',
        content: text
      });
    }
  }

  return out;
}

function buildOllamaMessages(messages, systemPrompt) {
  const out = [];
  if (systemPrompt && systemPrompt.trim()) {
    out.push({ role: 'system', content: systemPrompt.trim() });
  }

  for (const msg of messages) {
    const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
    let text = msg.content || '';
    const images = [];

    for (const att of attachments) {
      if (att.kind === 'image' && att.dataUrl) {
        const parsed = parseDataUrl(att.dataUrl);
        if (parsed) images.push(parsed.base64);
      } else if (att.kind === 'text' && att.textContent) {
        text += formatTextAttachment(att);
      }
    }

    const entry = {
      role: msg.role === 'assistant' ? 'assistant' : 'user',
      content: text
    };
    if (images.length > 0) {
      entry.images = images;
    }
    out.push(entry);
  }

  return out;
}

async function readErrorBody(response) {
  try {
    const text = await response.text();
    if (!text) return `HTTP ${response.status} ${response.statusText}`;
    try {
      const parsed = JSON.parse(text);
      return (
        parsed?.error?.message ||
        parsed?.error ||
        parsed?.message ||
        `HTTP ${response.status}: ${text.slice(0, 300)}`
      );
    } catch {
      return `HTTP ${response.status}: ${text.slice(0, 300)}`;
    }
  } catch {
    return `HTTP ${response.status} ${response.statusText}`;
  }
}

async function* iterateLines(readableStream) {
  const reader = readableStream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      yield buffer;
    }
  } finally {
    reader.releaseLock();
  }
}

async function* streamGemini({ model, baseUrl, apiKey, systemPrompt, messages, signal, fetchImpl }) {
  if (!apiKey) {
    throw new Error('Gemini API key is not configured. Add it in Settings to start chatting.');
  }
  const cleanModel = model.replace(/^models\//, '');
  const url = `${baseUrl}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
  const body = {
    contents: buildGeminiContents(messages)
  };
  if (systemPrompt && systemPrompt.trim()) {
    body.systemInstruction = { parts: [{ text: systemPrompt.trim() }] };
  }

  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify(body),
      signal
    });
    if (response.status !== 503 || attempt === 1) break;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 800);
      signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
  }

  if (!response.ok) {
    throw new Error(await readErrorBody(response));
  }
  if (!response.body) {
    throw new Error('No response stream received from Gemini.');
  }

  for await (const line of iterateLines(response.body)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const parts = parsed?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (typeof part?.text === 'string' && part.text.length > 0 && !part.thought) {
          yield part.text;
        }
      }
    }
  }
}

async function* streamOpenAI({ model, baseUrl, apiKey, systemPrompt, messages, signal, fetchImpl }) {
  if (!apiKey) {
    throw new Error('API key is not configured. Add it in Settings to start chatting.');
  }
  const url = `${baseUrl}/chat/completions`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      stream: true,
      messages: buildOpenAIMessages(messages, systemPrompt)
    }),
    signal
  });

  if (!response.ok) {
    throw new Error(await readErrorBody(response));
  }
  if (!response.body) {
    throw new Error('No response stream received from the provider.');
  }

  for await (const line of iterateLines(response.body)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') break;
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    const delta = parsed?.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
      yield delta;
    }
  }
}

async function* streamOllama({ model, baseUrl, systemPrompt, messages, signal, fetchImpl }) {
  const url = `${baseUrl}/api/chat`;
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: true,
        messages: buildOllamaMessages(messages, systemPrompt)
      }),
      signal
    });
  } catch (err) {
    throw new Error(`Could not connect to Ollama at ${baseUrl}. Make sure Ollama is running. (${err.message})`);
  }

  if (!response.ok) {
    throw new Error(await readErrorBody(response));
  }
  if (!response.body) {
    throw new Error('No response stream received from Ollama.');
  }

  for await (const line of iterateLines(response.body)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed?.error) {
      throw new Error(parsed.error);
    }
    const token = parsed?.message?.content;
    if (typeof token === 'string' && token.length > 0) {
      yield token;
    }
  }
}

export async function* streamAssistantResponse({ config, messages, signal, fetchImpl = fetch }) {
  const { provider, model, baseUrl, apiKey, systemPrompt } = config;
  if (provider === 'gemini') {
    yield* streamGemini({ model, baseUrl, apiKey, systemPrompt, messages, signal, fetchImpl });
  } else if (provider === 'openai') {
    yield* streamOpenAI({ model, baseUrl, apiKey, systemPrompt, messages, signal, fetchImpl });
  } else if (provider === 'ollama') {
    yield* streamOllama({ model, baseUrl, systemPrompt, messages, signal, fetchImpl });
  } else {
    throw new Error(`Unsupported provider: ${provider}`);
  }
}

export async function fetchAvailableModels(config, fetchImpl = fetch) {
  const defaults = PROVIDER_DEFAULTS[config.provider]?.models || [];
  try {
    if (config.provider === 'gemini') {
      if (!config.apiKey) return { models: defaults, source: 'defaults' };
      const res = await fetchImpl(`${config.baseUrl}/models`, {
        headers: { 'x-goog-api-key': config.apiKey },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) return { models: defaults, source: 'defaults' };
      const data = await res.json();
      const models = (data.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter((name) => name && !name.includes('embedding'));
      return { models: models.length ? models : defaults, source: 'live' };
    }

    if (config.provider === 'openai') {
      if (!config.apiKey) return { models: defaults, source: 'defaults' };
      const res = await fetchImpl(`${config.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) return { models: defaults, source: 'defaults' };
      const data = await res.json();
      const models = (data.data || []).map((m) => m.id).filter(Boolean).sort();
      return { models: models.length ? models : defaults, source: 'live' };
    }

    if (config.provider === 'ollama') {
      const res = await fetchImpl(`${config.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(4000)
      });
      if (!res.ok) return { models: defaults, source: 'defaults' };
      const data = await res.json();
      const models = (data.models || []).map((m) => m.name).filter(Boolean);
      return { models: models.length ? models : defaults, source: 'live' };
    }
  } catch {
    return { models: defaults, source: 'defaults' };
  }

  return { models: defaults, source: 'defaults' };
}
