import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigStore, loadDotEnv } from './lib/config.mjs';
import { ChatDatabase } from './lib/db.mjs';
import { SupabaseDatabase } from './lib/supabase_db.mjs';
import { FirestoreDatabase } from './lib/firestore_db.mjs';
import { verifyFirebaseIdToken } from './lib/firebase_auth.mjs';
import { fetchAvailableModels, streamAssistantResponse } from './lib/ai.mjs';
import {
  extractPdfViaPython,
  fetchModelsViaPython,
  retrievePdfChunksViaPython,
  streamViaPython
} from './lib/python_bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const MAX_BODY_BYTES = 32 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function sendSseEvent(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request payload too large.'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function deriveTitleFromPrompt(content, attachments = []) {
  const clean = String(content || '').replace(/\s+/g, ' ').trim();
  if (clean) {
    return clean.length > 48 ? `${clean.slice(0, 45).trimEnd()}...` : clean;
  }
  if (attachments.length > 0 && attachments[0].name) {
    return String(attachments[0].name).slice(0, 48);
  }
  return 'New chat';
}

function sanitizeAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  return rawAttachments
    .slice(0, 5)
    .filter((att) => att && typeof att === 'object')
    .map((att) => ({
      name: String(att.name || 'file').slice(0, 120),
      mimeType: String(att.mimeType || 'application/octet-stream').slice(0, 100),
      kind: att.kind === 'image' ? 'image' : 'text',
      dataUrl: att.kind === 'image' && typeof att.dataUrl === 'string' ? att.dataUrl : undefined,
      textContent:
        att.kind === 'text' && typeof att.textContent === 'string'
          ? att.textContent.slice(0, 100_000)
          : undefined
    }))
    .filter((att) => (att.kind === 'image' && att.dataUrl) || (att.kind === 'text' && att.textContent !== undefined));
}

function formatSourcesSummary(retrievedChunks) {
  const seen = new Set();
  const sources = [];
  for (const chunk of retrievedChunks) {
    const docName = chunk.docName || 'document.pdf';
    const page = Number(chunk.pageNumber) || 1;
    const key = `${docName}::${page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const snippet = String(chunk.content || '').replace(/\s+/g, ' ').trim().slice(0, 260);
    sources.push({ docName, page, snippet, score: chunk.score ?? 0 });
  }
  return sources;
}

function buildMessagesWithRag(messages, retrievedChunks) {
  if (!Array.isArray(retrievedChunks) || retrievedChunks.length === 0) {
    return messages;
  }
  const cloned = messages.map((m) => ({ ...m }));
  const lastIdx = cloned.length - 1;
  const last = cloned[lastIdx];
  if (!last || last.role !== 'user') return cloned;

  const contextBlock = retrievedChunks
    .map(
      (c, i) =>
        `[Excerpt ${i + 1} | File: ${c.docName || 'document.pdf'} | Page ${c.pageNumber}]\n${c.content}`
    )
    .join('\n\n---\n\n');

  last.content =
    `Use the following PDF document excerpts to answer the user's question. ` +
    `Cite relevant page numbers inline like (p. 3) when referencing the document. ` +
    `If the excerpts do not contain the answer, state that clearly.\n\n` +
    `${contextBlock}\n\n` +
    `User question: ${last.content || 'Summarize the document.'}`;
  return cloned;
}

export function createApp({
  dataDir = path.join(__dirname, 'data'),
  publicDir = path.join(__dirname, 'public'),
  fetchImpl,
  streamFn,
  modelsFn,
  verifyAuthFn,
  extractPdfFn = extractPdfViaPython,
  retrievePdfFn = retrievePdfChunksViaPython
} = {}) {
  const configStore = new ConfigStore(dataDir);
  const sqliteDb = new ChatDatabase(path.join(dataDir, 'chatbot.db'));

  function getDb(idToken = '') {
    const raw = configStore.getRaw();
    if (raw.supabaseUrl && raw.supabaseKey) {
      return new SupabaseDatabase({
        url: raw.supabaseUrl,
        key: raw.supabaseKey,
        fetchImpl: fetchImpl || fetch
      });
    }
    if (raw.useFirestore && raw.firebaseConfig?.projectId && idToken) {
      return new FirestoreDatabase({
        projectId: raw.firebaseConfig.projectId,
        idToken,
        fetchImpl: fetchImpl || fetch
      });
    }
    return sqliteDb;
  }

  async function authenticateRequest(req, res) {
    const authHeader = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const token = match ? match[1].trim() : '';
    if (!token) {
      sendJson(res, 401, { error: 'Authentication required. Please sign in.' });
      return null;
    }

    try {
      const projectId = configStore.getRaw().firebaseConfig?.projectId;
      const user = verifyAuthFn
        ? await verifyAuthFn(token)
        : await verifyFirebaseIdToken(token, { projectId, fetchImpl: fetchImpl || fetch });
      if (!user || !user.uid) {
        sendJson(res, 401, { error: 'Invalid authentication session.' });
        return null;
      }
      return { user, idToken: token };
    } catch (err) {
      sendJson(res, 401, { error: err?.message || 'Invalid or expired session.' });
      return null;
    }
  }

  const activeStream =
    streamFn ||
    (fetchImpl
      ? (opts) => streamAssistantResponse({ ...opts, fetchImpl })
      : streamViaPython);
  const activeFetchModels =
    modelsFn ||
    (fetchImpl
      ? (cfg) => fetchAvailableModels(cfg, fetchImpl)
      : fetchModelsViaPython);

  function serveStatic(reqPath, res) {
    const cleanPath = reqPath === '/' ? '/index.html' : reqPath;
    const resolved = path.resolve(publicDir, '.' + cleanPath);
    if (!resolved.startsWith(path.resolve(publicDir))) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      sendJson(res, 404, { error: 'Not found' });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(resolved);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length
    });
    res.end(content);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = req.method || 'GET';

      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/auth/config' && method === 'GET') {
        sendJson(res, 200, { firebaseConfig: configStore.getRaw().firebaseConfig });
        return;
      }

      if (pathname === '/api/settings' && method === 'GET') {
        sendJson(res, 200, configStore.getPublic());
        return;
      }

      if (pathname === '/api/settings' && method === 'POST') {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const body = await readJsonBody(req);
        const updated = configStore.update(body);
        sendJson(res, 200, updated);
        return;
      }

      if (pathname === '/api/models' && (method === 'GET' || method === 'POST')) {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const body = method === 'POST' ? await readJsonBody(req) : {};
        const saved = configStore.getRaw();
        const provider = body.provider || saved.provider;
        const apiKey =
          typeof body.apiKey === 'string' && body.apiKey.trim()
            ? body.apiKey.trim()
            : provider === 'gemini'
              ? configStore.config.apiKeys.gemini
              : provider === 'openai'
                ? configStore.config.apiKeys.openai
                : '';
        const result = await activeFetchModels({
          provider,
          baseUrl: (body.baseUrl || saved.baseUrl || '').replace(/\/+$/, ''),
          apiKey
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/chats' && method === 'GET') {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        sendJson(res, 200, { chats: await getDb(auth.idToken).listChats(auth.user.uid) });
        return;
      }

      if (pathname === '/api/chats' && method === 'POST') {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const body = await readJsonBody(req);
        const chat = await getDb(auth.idToken).createChat(
          auth.user.uid,
          typeof body.title === 'string' ? body.title : 'New chat'
        );
        sendJson(res, 201, { chat });
        return;
      }

      const chatMatch = /^\/api\/chats\/([^/]+)$/.exec(pathname);
      if (chatMatch) {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const chatId = chatMatch[1];
        const db = getDb(auth.idToken);
        if (method === 'GET') {
          const chat = await db.getChat(auth.user.uid, chatId);
          if (!chat) {
            sendJson(res, 404, { error: 'Chat not found' });
            return;
          }
          sendJson(res, 200, { chat });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req);
          const chat = await db.updateChatTitle(auth.user.uid, chatId, body.title);
          if (!chat) {
            sendJson(res, 404, { error: 'Chat not found or invalid title' });
            return;
          }
          sendJson(res, 200, { chat });
          return;
        }
        if (method === 'DELETE') {
          const deleted = await db.deleteChat(auth.user.uid, chatId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Chat not found' });
            return;
          }
          sendJson(res, 200, { deleted: true });
          return;
        }
      }

      const pdfListMatch = /^\/api\/chats\/([^/]+)\/pdfs$/.exec(pathname);
      if (pdfListMatch) {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const chatId = pdfListMatch[1];
        const db = getDb(auth.idToken);
        const chat = await db.getChat(auth.user.uid, chatId);
        if (!chat) {
          sendJson(res, 404, { error: 'Chat not found' });
          return;
        }
        if (method === 'GET') {
          const pdfs = await db.listPdfs(auth.user.uid, chatId);
          sendJson(res, 200, { pdfs });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const name = String(body.name || 'document.pdf').slice(0, 160);
          let dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : '';
          if (dataBase64.includes(',')) {
            dataBase64 = dataBase64.split(',').pop();
          }
          if (!dataBase64) {
            sendJson(res, 400, { error: 'PDF data is required.' });
            return;
          }
          const extracted = await extractPdfFn(dataBase64);
          if (!extracted.chunks || extracted.chunks.length === 0) {
            sendJson(res, 400, {
              error: 'No selectable text found in this PDF. If it is a scanned document, upload page screenshots as images.'
            });
            return;
          }
          const pdf = await db.addPdfDocument(auth.user.uid, chatId, {
            name,
            pageCount: extracted.pageCount,
            chunks: extracted.chunks
          });
          if (chat.messages.length === 0 && chat.title === 'New chat') {
            await db.updateChatTitle(auth.user.uid, chatId, name.replace(/\.pdf$/i, '').slice(0, 48) || name);
          }
          sendJson(res, 201, { pdf });
          return;
        }
      }

      const pdfDeleteMatch = /^\/api\/chats\/([^/]+)\/pdfs\/([^/]+)$/.exec(pathname);
      if (pdfDeleteMatch && method === 'DELETE') {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const [, chatId, docId] = pdfDeleteMatch;
        const deleted = await getDb(auth.idToken).deletePdfDocument(auth.user.uid, chatId, docId);
        if (!deleted) {
          sendJson(res, 404, { error: 'PDF document not found' });
          return;
        }
        sendJson(res, 200, { deleted: true });
        return;
      }

      const messageMatch = /^\/api\/chats\/([^/]+)\/messages$/.exec(pathname);
      if (messageMatch && method === 'POST') {
        const auth = await authenticateRequest(req, res);
        if (!auth) return;
        const chatId = messageMatch[1];
        const db = getDb(auth.idToken);
        const chat = await db.getChat(auth.user.uid, chatId);
        if (!chat) {
          sendJson(res, 404, { error: 'Chat not found' });
          return;
        }

        const body = await readJsonBody(req);
        const regenerate = body.regenerate === true;

        if (regenerate) {
          await db.deleteLastAssistantMessage(auth.user.uid, chatId);
        } else {
          const content = typeof body.content === 'string' ? body.content.trim() : '';
          const attachments = sanitizeAttachments(body.attachments);
          if (!content && attachments.length === 0) {
            sendJson(res, 400, { error: 'Message content or attachment is required.' });
            return;
          }
          await db.addMessage(auth.user.uid, chatId, 'user', content, attachments);
          if (chat.messages.length === 0 && chat.title === 'New chat') {
            await db.updateChatTitle(auth.user.uid, chatId, deriveTitleFromPrompt(content, attachments));
          }
        }

        const refreshedChat = await db.getChat(auth.user.uid, chatId);
        if (!refreshedChat || refreshedChat.messages.length === 0) {
          sendJson(res, 400, { error: 'No messages to respond to.' });
          return;
        }

        let sources = [];
        let modelMessages = refreshedChat.messages;
        const pdfChunks = await db.getPdfChunksForChat(auth.user.uid, chatId);
        if (pdfChunks.length > 0) {
          const lastUserMsg = [...refreshedChat.messages].reverse().find((m) => m.role === 'user');
          const queryText = lastUserMsg?.content || 'Summarize this document';
          const retrieved = await retrievePdfFn(queryText, pdfChunks, 6);
          sources = formatSourcesSummary(retrieved);
          modelMessages = buildMessagesWithRag(refreshedChat.messages, retrieved);
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });

        const abortController = new AbortController();
        res.on('close', () => {
          if (!res.writableEnded) {
            abortController.abort();
          }
        });

        let fullText = '';
        try {
          sendSseEvent(res, 'start', {
            chatId,
            title: refreshedChat.title,
            sources
          });

          for await (const delta of activeStream({
            config: configStore.getRaw(),
            messages: modelMessages,
            signal: abortController.signal
          })) {
            fullText += delta;
            sendSseEvent(res, 'chunk', { text: delta });
          }

          if (fullText.trim()) {
            const assistantMsg = await db.addMessage(auth.user.uid, chatId, 'assistant', fullText, [], sources);
            sendSseEvent(res, 'done', {
              message: assistantMsg,
              title: refreshedChat.title,
              sources
            });
          } else {
            sendSseEvent(res, 'error', {
              error: 'The AI returned an empty response.'
            });
          }
        } catch (err) {
          if (abortController.signal.aborted) {
            if (fullText.trim()) {
              await db.addMessage(auth.user.uid, chatId, 'assistant', fullText, [], sources);
            }
          } else {
            sendSseEvent(res, 'error', {
              error: err?.message || 'Failed to generate AI response.'
            });
          }
        } finally {
          if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }

      if (!pathname.startsWith('/api/') && method === 'GET') {
        serveStatic(pathname, res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || 'Internal server error' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  server.on('close', () => {
    sqliteDb.close();
  });

  return { server, db: sqliteDb, getDb, configStore };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  loadDotEnv(path.join(__dirname, '.env'));
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST;
  const { server } = createApp();
  const onListen = () => {
    const displayHost = host || 'localhost';
    console.log(`Chatbot running at http://${displayHost}:${port}`);
  };
  if (host) {
    server.listen(port, host, onListen);
  } else {
    server.listen(port, onListen);
  }
}
