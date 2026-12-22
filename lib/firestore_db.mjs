import crypto from 'node:crypto';

const MAX_FIRESTORE_ATTACHMENT_BYTES = 550 * 1024;

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function fromFirestoreValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return v.stringValue;
  if ('arrayValue' in v) {
    return (v.arrayValue?.values || []).map(fromFirestoreValue);
  }
  if ('mapValue' in v) {
    const obj = {};
    for (const [k, inner] of Object.entries(v.mapValue?.fields || {})) {
      obj[k] = fromFirestoreValue(inner);
    }
    return obj;
  }
  return null;
}

function docToObject(doc) {
  const obj = {};
  for (const [k, v] of Object.entries(doc?.fields || {})) {
    obj[k] = fromFirestoreValue(v);
  }
  if (doc?.name && !obj.id) {
    obj.id = doc.name.split('/').pop();
  }
  return obj;
}

function objectToFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) fields[k] = toFirestoreValue(v);
  }
  return fields;
}

function fitAttachmentsForFirestore(attachments) {
  if (!Array.isArray(attachments)) return [];
  let totalBytes = 0;
  return attachments.map((att) => {
    const copy = { ...att };
    const size =
      (copy.dataUrl ? Buffer.byteLength(copy.dataUrl, 'utf8') : 0) +
      (copy.textContent ? Buffer.byteLength(copy.textContent, 'utf8') : 0);

    if (totalBytes + size > MAX_FIRESTORE_ATTACHMENT_BYTES) {
      if (copy.dataUrl) {
        delete copy.dataUrl;
        copy.omitted = true;
      }
      if (copy.textContent && copy.textContent.length > 40_000) {
        copy.textContent = `${copy.textContent.slice(0, 40_000)}\n... [truncated]`;
      }
    } else {
      totalBytes += size;
    }
    return copy;
  });
}

function formatFirestoreError(status, rawText) {
  let msg = rawText;
  try {
    const parsed = JSON.parse(rawText);
    msg = parsed?.error?.message || rawText;
  } catch {
    // keep rawText
  }
  if (status === 403 && /permission|insufficient/i.test(msg)) {
    return 'Firestore permission denied. Publish the rules from firestore.rules in Firebase Console → Firestore Database → Rules.';
  }
  if ((status === 404 || status === 403) && /database.*does not exist|not been used|disabled/i.test(msg)) {
    return 'Cloud Firestore is not enabled yet. Create a Firestore database in Firebase Console → Firestore Database.';
  }
  return `Firestore error (${status}): ${String(msg).slice(0, 260)}`;
}

/**
 * Cloud Firestore REST database backend scoped per Firebase user (users/{uid}/...).
 */
export class FirestoreDatabase {
  constructor({ projectId, idToken, fetchImpl = fetch }) {
    this.projectId = projectId;
    this.idToken = idToken;
    this.fetchImpl = fetchImpl;
    this.docRoot = `projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
    this.base = `https://firestore.googleapis.com/v1/${this.docRoot}`;
  }

  async #req(relPath, { method = 'GET', body, fullUrl } = {}) {
    const targetUrl = fullUrl || `${this.base}/${relPath}`;
    const res = await this.fetchImpl(targetUrl, {
      method,
      headers: {
        Authorization: `Bearer ${this.idToken}`,
        'Content-Type': 'application/json'
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.status === 404 && method === 'GET') {
      const text = await res.text().catch(() => '');
      if (/database.*does not exist|not been used/i.test(text)) {
        throw new Error(formatFirestoreError(res.status, text));
      }
      return null;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(formatFirestoreError(res.status, text));
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async #commitWrites(writes) {
    for (let i = 0; i < writes.length; i += 400) {
      await this.#req('', {
        method: 'POST',
        fullUrl: `${this.base}:commit`,
        body: { writes: writes.slice(i, i + 400) }
      });
    }
  }

  async #listAll(collectionPath) {
    const docs = [];
    let pageToken = '';
    do {
      const qs = pageToken ? `?pageSize=100&pageToken=${encodeURIComponent(pageToken)}` : '?pageSize=100';
      const data = await this.#req(`${collectionPath}${qs}`);
      if (!data) break;
      for (const doc of data.documents || []) {
        docs.push(docToObject(doc));
      }
      pageToken = data.nextPageToken || '';
    } while (pageToken);
    return docs;
  }

  async listChats(userId) {
    const chats = await this.#listAll(`users/${encodeURIComponent(userId)}/chats`);
    return chats.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }

  async createChat(userId, title = 'New chat') {
    const now = Date.now();
    const id = crypto.randomUUID();
    const chat = {
      id,
      user_id: userId,
      title: (title || '').trim() || 'New chat',
      created_at: now,
      updated_at: now
    };
    await this.#req(`users/${encodeURIComponent(userId)}/chats?documentId=${encodeURIComponent(id)}`, {
      method: 'POST',
      body: { fields: objectToFields(chat) }
    });
    return chat;
  }

  async getChat(userId, chatId) {
    const doc = await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}`
    );
    if (!doc) return null;
    const chat = docToObject(doc);
    const [messages, pdfs] = await Promise.all([
      this.#listAll(`users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/messages`),
      this.listPdfs(userId, chatId)
    ]);
    messages.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    return { ...chat, messages, pdfs };
  }

  async updateChatTitle(userId, chatId, title) {
    const clean = (title || '').trim();
    if (!clean) return null;
    const existing = await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}`
    );
    if (!existing) return null;
    const updated_at = Date.now();
    const patched = await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}?updateMask.fieldPaths=title&updateMask.fieldPaths=updated_at`,
      {
        method: 'PATCH',
        body: { fields: objectToFields({ title: clean, updated_at }) }
      }
    );
    return docToObject(patched);
  }

  async deleteChat(userId, chatId) {
    const existing = await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}`
    );
    if (!existing) return false;
    const [messages, pdfs, chunks] = await Promise.all([
      this.#listAll(`users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/messages`),
      this.#listAll(`users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/pdfs`),
      this.#listAll(`users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/chunks`)
    ]);
    const uid = encodeURIComponent(userId);
    const cid = encodeURIComponent(chatId);
    const writes = [
      ...messages.map((m) => ({
        delete: `${this.docRoot}/users/${uid}/chats/${cid}/messages/${encodeURIComponent(m.id)}`
      })),
      ...pdfs.map((p) => ({
        delete: `${this.docRoot}/users/${uid}/chats/${cid}/pdfs/${encodeURIComponent(p.id)}`
      })),
      ...chunks.map((c) => ({
        delete: `${this.docRoot}/users/${uid}/chats/${cid}/chunks/${encodeURIComponent(c.id)}`
      })),
      { delete: `${this.docRoot}/users/${uid}/chats/${cid}` }
    ];
    await this.#commitWrites(writes);
    return true;
  }

  async addMessage(userId, chatId, role, content, attachments = [], sources = []) {
    const now = Date.now();
    const id = crypto.randomUUID();
    const safeAttachments = fitAttachmentsForFirestore(attachments);
    const msg = {
      id,
      chat_id: chatId,
      role,
      content,
      attachments: safeAttachments,
      sources: Array.isArray(sources) ? sources : [],
      created_at: now
    };
    await Promise.all([
      this.#req(
        `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/messages?documentId=${encodeURIComponent(id)}`,
        { method: 'POST', body: { fields: objectToFields(msg) } }
      ),
      this.#req(
        `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}?updateMask.fieldPaths=updated_at`,
        { method: 'PATCH', body: { fields: objectToFields({ updated_at: now }) } }
      )
    ]);
    return msg;
  }

  async deleteLastAssistantMessage(userId, chatId) {
    const messages = await this.#listAll(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/messages`
    );
    messages.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') return false;
    await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(last.id)}`,
      { method: 'DELETE' }
    );
    return true;
  }

  async listPdfs(userId, chatId) {
    const pdfs = await this.#listAll(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/pdfs`
    );
    return pdfs.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  }

  async addPdfDocument(userId, chatId, { name, pageCount, chunks }) {
    const now = Date.now();
    const docId = crypto.randomUUID();
    const pdf = {
      id: docId,
      chat_id: chatId,
      name: String(name || 'document.pdf').slice(0, 160),
      page_count: Number(pageCount) || 0,
      chunk_count: Array.isArray(chunks) ? chunks.length : 0,
      created_at: now
    };
    const uid = encodeURIComponent(userId);
    const cid = encodeURIComponent(chatId);
    const writes = [
      {
        update: {
          name: `${this.docRoot}/users/${uid}/chats/${cid}/pdfs/${encodeURIComponent(docId)}`,
          fields: objectToFields(pdf)
        }
      },
      ...(chunks || []).map((c) => {
        const chunkId = crypto.randomUUID();
        return {
          update: {
            name: `${this.docRoot}/users/${uid}/chats/${cid}/chunks/${encodeURIComponent(chunkId)}`,
            fields: objectToFields({
              id: chunkId,
              document_id: docId,
              doc_name: pdf.name,
              page_number: Number(c.pageNumber) || 1,
              chunk_index: Number(c.chunkIndex) || 0,
              content: String(c.content || '')
            })
          }
        };
      })
    ];
    await this.#commitWrites(writes);
    return pdf;
  }

  async deletePdfDocument(userId, chatId, docId) {
    const existing = await this.#req(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/pdfs/${encodeURIComponent(docId)}`
    );
    if (!existing) return false;
    const chunks = await this.#listAll(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/chunks`
    );
    const uid = encodeURIComponent(userId);
    const cid = encodeURIComponent(chatId);
    const writes = [
      {
        delete: `${this.docRoot}/users/${uid}/chats/${cid}/pdfs/${encodeURIComponent(docId)}`
      },
      ...chunks
        .filter((c) => c.document_id === docId)
        .map((c) => ({
          delete: `${this.docRoot}/users/${uid}/chats/${cid}/chunks/${encodeURIComponent(c.id)}`
        }))
    ];
    await this.#commitWrites(writes);
    return true;
  }

  async getPdfChunksForChat(userId, chatId) {
    const chunks = await this.#listAll(
      `users/${encodeURIComponent(userId)}/chats/${encodeURIComponent(chatId)}/chunks`
    );
    return chunks
      .map((c) => ({
        documentId: c.document_id,
        docName: c.doc_name || 'document.pdf',
        pageNumber: c.page_number,
        chunkIndex: c.chunk_index,
        content: c.content
      }))
      .sort((a, b) => a.pageNumber - b.pageNumber || a.chunkIndex - b.chunkIndex);
  }

  close() {}
}
