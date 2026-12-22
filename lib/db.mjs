import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class ChatDatabase {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        sources_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_chat_created
        ON messages(chat_id, created_at);

      CREATE TABLE IF NOT EXISTS pdf_documents (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        name TEXT NOT NULL,
        page_count INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pdf_chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        page_number INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        FOREIGN KEY (document_id) REFERENCES pdf_documents(id) ON DELETE CASCADE,
        FOREIGN KEY (chat_id) REFERENCES chats(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_pdf_chunks_chat
        ON pdf_chunks(chat_id, page_number);
    `);

    const chatCols = this.db.prepare('PRAGMA table_info(chats)').all();
    if (!chatCols.some((c) => c.name === 'user_id')) {
      this.db.exec("ALTER TABLE chats ADD COLUMN user_id TEXT NOT NULL DEFAULT '';");
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_chats_user_updated ON chats(user_id, updated_at);');

    const msgCols = this.db.prepare('PRAGMA table_info(messages)').all();
    if (!msgCols.some((c) => c.name === 'sources_json')) {
      this.db.exec("ALTER TABLE messages ADD COLUMN sources_json TEXT NOT NULL DEFAULT '[]';");
    }
  }

  listChats(userId) {
    return this.db
      .prepare(`
        SELECT id, user_id, title, created_at, updated_at
        FROM chats
        WHERE user_id = ?
        ORDER BY updated_at DESC, created_at DESC
      `)
      .all(userId);
  }

  createChat(userId, title = 'New chat') {
    const now = Date.now();
    const id = crypto.randomUUID();
    const cleanTitle = (title || '').trim() || 'New chat';
    this.db
      .prepare('INSERT INTO chats (id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, userId, cleanTitle, now, now);
    return { id, user_id: userId, title: cleanTitle, created_at: now, updated_at: now };
  }

  getChat(userId, chatId) {
    const chat = this.db
      .prepare('SELECT id, user_id, title, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!chat) return null;

    const rows = this.db
      .prepare(`
        SELECT id, chat_id, role, content, attachments_json, sources_json, created_at
        FROM messages
        WHERE chat_id = ?
        ORDER BY created_at ASC, rowid ASC
      `)
      .all(chatId);

    const messages = rows.map((row) => {
      let attachments = [];
      let sources = [];
      try {
        attachments = JSON.parse(row.attachments_json || '[]');
      } catch {
        attachments = [];
      }
      try {
        sources = JSON.parse(row.sources_json || '[]');
      } catch {
        sources = [];
      }
      return {
        id: row.id,
        chat_id: row.chat_id,
        role: row.role,
        content: row.content,
        attachments,
        sources,
        created_at: row.created_at
      };
    });

    const pdfs = this.listPdfs(userId, chatId);
    return { ...chat, messages, pdfs };
  }

  updateChatTitle(userId, chatId, title) {
    const clean = (title || '').trim();
    if (!clean) return null;
    const now = Date.now();
    const info = this.db
      .prepare('UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(clean, now, chatId, userId);
    if (info.changes === 0) return null;
    return this.db
      .prepare('SELECT id, user_id, title, created_at, updated_at FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
  }

  deleteChat(userId, chatId) {
    const info = this.db
      .prepare('DELETE FROM chats WHERE id = ? AND user_id = ?')
      .run(chatId, userId);
    return info.changes > 0;
  }

  addMessage(userId, chatId, role, content, attachments = [], sources = []) {
    const owned = this.db
      .prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!owned) return null;

    const now = Date.now();
    const id = crypto.randomUUID();
    const attachmentsJson = JSON.stringify(Array.isArray(attachments) ? attachments : []);
    const sourcesJson = JSON.stringify(Array.isArray(sources) ? sources : []);
    this.db
      .prepare(
        'INSERT INTO messages (id, chat_id, role, content, attachments_json, sources_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, chatId, role, content, attachmentsJson, sourcesJson, now);
    this.db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(now, chatId, userId);
    return {
      id,
      chat_id: chatId,
      role,
      content,
      attachments: Array.isArray(attachments) ? attachments : [],
      sources: Array.isArray(sources) ? sources : [],
      created_at: now
    };
  }

  listPdfs(userId, chatId) {
    return this.db
      .prepare(`
        SELECT p.id, p.chat_id, p.name, p.page_count, p.chunk_count, p.created_at
        FROM pdf_documents p
        JOIN chats c ON c.id = p.chat_id
        WHERE p.chat_id = ? AND c.user_id = ?
        ORDER BY p.created_at ASC, p.rowid ASC
      `)
      .all(chatId, userId);
  }

  addPdfDocument(userId, chatId, { name, pageCount, chunks }) {
    const owned = this.db
      .prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!owned) return null;

    const now = Date.now();
    const docId = crypto.randomUUID();
    const cleanName = String(name || 'document.pdf').slice(0, 160);
    const chunkList = Array.isArray(chunks) ? chunks : [];

    this.db
      .prepare(
        'INSERT INTO pdf_documents (id, chat_id, name, page_count, chunk_count, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(docId, chatId, cleanName, Number(pageCount) || 0, chunkList.length, now);

    const insertChunk = this.db.prepare(
      'INSERT INTO pdf_chunks (id, document_id, chat_id, page_number, chunk_index, content) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const chunk of chunkList) {
      insertChunk.run(
        crypto.randomUUID(),
        docId,
        chatId,
        Number(chunk.pageNumber) || 1,
        Number(chunk.chunkIndex) || 0,
        String(chunk.content || '')
      );
    }

    this.db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND user_id = ?').run(now, chatId, userId);
    return {
      id: docId,
      chat_id: chatId,
      name: cleanName,
      page_count: Number(pageCount) || 0,
      chunk_count: chunkList.length,
      created_at: now
    };
  }

  deletePdfDocument(userId, chatId, docId) {
    const owned = this.db
      .prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!owned) return false;
    const info = this.db
      .prepare('DELETE FROM pdf_documents WHERE id = ? AND chat_id = ?')
      .run(docId, chatId);
    return info.changes > 0;
  }

  getPdfChunksForChat(userId, chatId) {
    return this.db
      .prepare(`
        SELECT c.document_id AS documentId, d.name AS docName, c.page_number AS pageNumber,
               c.chunk_index AS chunkIndex, c.content AS content
        FROM pdf_chunks c
        JOIN pdf_documents d ON d.id = c.document_id
        JOIN chats ch ON ch.id = c.chat_id
        WHERE c.chat_id = ? AND ch.user_id = ?
        ORDER BY c.page_number ASC, c.chunk_index ASC
      `)
      .all(chatId, userId);
  }

  deleteLastAssistantMessage(userId, chatId) {
    const owned = this.db
      .prepare('SELECT id FROM chats WHERE id = ? AND user_id = ?')
      .get(chatId, userId);
    if (!owned) return false;

    const last = this.db
      .prepare(`
        SELECT id, role FROM messages
        WHERE chat_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `)
      .get(chatId);
    if (!last || last.role !== 'assistant') return false;
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(last.id);
    return true;
  }

  close() {
    this.db.close();
  }
}
