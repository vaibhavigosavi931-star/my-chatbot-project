import crypto from 'node:crypto';

export class SupabaseDatabase {
  constructor({ url, key, fetchImpl = fetch }) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.key = String(key || '').trim();
    this.fetchImpl = fetchImpl;
  }

  async #rest(pathAndQuery, { method = 'GET', body, prefer } = {}) {
    const headers = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      'Content-Type': 'application/json'
    };
    if (prefer) {
      headers.Prefer = prefer;
    }

    const res = await this.fetchImpl(`${this.url}/rest/v1/${pathAndQuery}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Supabase error (${res.status}): ${text.slice(0, 240)}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async listChats(userId) {
    return (
      (await this.#rest(
        `chats?user_id=eq.${encodeURIComponent(userId)}&select=id,user_id,title,created_at,updated_at&order=updated_at.desc,created_at.desc`
      )) || []
    );
  }

  async createChat(userId, title = 'New chat') {
    const now = Date.now();
    const row = {
      id: crypto.randomUUID(),
      user_id: userId,
      title: (title || '').trim() || 'New chat',
      created_at: now,
      updated_at: now
    };
    const rows = await this.#rest('chats', {
      method: 'POST',
      body: row,
      prefer: 'return=representation'
    });
    return rows?.[0] || row;
  }

  async getChat(userId, chatId) {
    const chats = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id,user_id,title,created_at,updated_at`
    );
    const chat = chats?.[0];
    if (!chat) return null;

    const [msgRows, pdfRows] = await Promise.all([
      this.#rest(
        `messages?chat_id=eq.${encodeURIComponent(chatId)}&select=id,chat_id,role,content,attachments_json,sources_json,created_at&order=created_at.asc`
      ),
      this.listPdfs(userId, chatId)
    ]);

    const messages = (msgRows || []).map((row) => ({
      id: row.id,
      chat_id: row.chat_id,
      role: row.role,
      content: row.content,
      attachments: Array.isArray(row.attachments_json) ? row.attachments_json : [],
      sources: Array.isArray(row.sources_json) ? row.sources_json : [],
      created_at: row.created_at
    }));

    return { ...chat, messages, pdfs: pdfRows };
  }

  async updateChatTitle(userId, chatId, title) {
    const clean = (title || '').trim();
    if (!clean) return null;
    const rows = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        body: { title: clean, updated_at: Date.now() },
        prefer: 'return=representation'
      }
    );
    return rows?.[0] || null;
  }

  async deleteChat(userId, chatId) {
    const rows = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}`,
      {
        method: 'DELETE',
        prefer: 'return=representation'
      }
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  async addMessage(userId, chatId, role, content, attachments = [], sources = []) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return null;

    const now = Date.now();
    const row = {
      id: crypto.randomUUID(),
      chat_id: chatId,
      role,
      content,
      attachments_json: Array.isArray(attachments) ? attachments : [],
      sources_json: Array.isArray(sources) ? sources : [],
      created_at: now
    };
    const [inserted] = await Promise.all([
      this.#rest('messages', { method: 'POST', body: row, prefer: 'return=representation' }),
      this.#rest(`chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        body: { updated_at: now }
      })
    ]);
    const saved = inserted?.[0] || row;
    return {
      id: saved.id,
      chat_id: saved.chat_id,
      role: saved.role,
      content: saved.content,
      attachments: saved.attachments_json || [],
      sources: saved.sources_json || [],
      created_at: saved.created_at
    };
  }

  async deleteLastAssistantMessage(userId, chatId) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return false;

    const rows = await this.#rest(
      `messages?chat_id=eq.${encodeURIComponent(chatId)}&select=id,role&order=created_at.desc&limit=1`
    );
    const last = rows?.[0];
    if (!last || last.role !== 'assistant') return false;
    await this.#rest(`messages?id=eq.${encodeURIComponent(last.id)}`, { method: 'DELETE' });
    return true;
  }

  async listPdfs(userId, chatId) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return [];
    return (
      (await this.#rest(
        `pdf_documents?chat_id=eq.${encodeURIComponent(chatId)}&select=id,chat_id,name,page_count,chunk_count,created_at&order=created_at.asc`
      )) || []
    );
  }

  async addPdfDocument(userId, chatId, { name, pageCount, chunks }) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return null;

    const now = Date.now();
    const docId = crypto.randomUUID();
    const docRow = {
      id: docId,
      chat_id: chatId,
      name: String(name || 'document.pdf').slice(0, 160),
      page_count: Number(pageCount) || 0,
      chunk_count: Array.isArray(chunks) ? chunks.length : 0,
      created_at: now
    };
    await this.#rest('pdf_documents', { method: 'POST', body: docRow });

    if (Array.isArray(chunks) && chunks.length > 0) {
      const chunkRows = chunks.map((c) => ({
        id: crypto.randomUUID(),
        document_id: docId,
        chat_id: chatId,
        page_number: Number(c.pageNumber) || 1,
        chunk_index: Number(c.chunkIndex) || 0,
        content: String(c.content || '')
      }));
      for (let i = 0; i < chunkRows.length; i += 100) {
        await this.#rest('pdf_chunks', { method: 'POST', body: chunkRows.slice(i, i + 100) });
      }
    }

    await this.#rest(`chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      body: { updated_at: now }
    });
    return docRow;
  }

  async deletePdfDocument(userId, chatId, docId) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return false;

    const rows = await this.#rest(
      `pdf_documents?id=eq.${encodeURIComponent(docId)}&chat_id=eq.${encodeURIComponent(chatId)}`,
      { method: 'DELETE', prefer: 'return=representation' }
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  async getPdfChunksForChat(userId, chatId) {
    const owned = await this.#rest(
      `chats?id=eq.${encodeURIComponent(chatId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`
    );
    if (!owned?.[0]) return [];

    const [docs, chunks] = await Promise.all([
      this.listPdfs(userId, chatId),
      this.#rest(
        `pdf_chunks?chat_id=eq.${encodeURIComponent(chatId)}&select=document_id,page_number,chunk_index,content&order=page_number.asc,chunk_index.asc`
      )
    ]);
    const docNames = new Map((docs || []).map((d) => [d.id, d.name]));
    return (chunks || []).map((c) => ({
      documentId: c.document_id,
      docName: docNames.get(c.document_id) || 'document.pdf',
      pageNumber: c.page_number,
      chunkIndex: c.chunk_index,
      content: c.content
    }));
  }

  close() {}
}
