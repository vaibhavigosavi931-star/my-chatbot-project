import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConfigStore } from '../lib/config.mjs';
import { ChatDatabase } from '../lib/db.mjs';
import { SupabaseDatabase } from '../lib/supabase_db.mjs';
import { FirestoreDatabase } from '../lib/firestore_db.mjs';
import { verifyFirebaseIdToken } from '../lib/firebase_auth.mjs';
import { streamAssistantResponse } from '../lib/ai.mjs';
import { createApp } from '../server.mjs';
import { renderMarkdown } from '../public/markdown.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-test-'));
}

function makeSseResponse(lines) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

function makeTestVerifyAuth() {
  return async (token) => {
    if (token === 'token-alice') return { uid: 'uid-alice', email: 'alice@example.com' };
    if (token === 'token-bob') return { uid: 'uid-bob', email: 'bob@example.com' };
    throw new Error('Invalid token');
  };
}

test('ConfigStore masks secrets and persists updates', () => {
  const dir = makeTempDir();
  try {
    const store = new ConfigStore(dir);
    const updated = store.update({
      provider: 'gemini',
      apiKey: 'AIzaSyTestSecretKey123456',
      model: 'gemini-3.1-flash-lite'
    });

    assert.equal(updated.hasApiKey, true);
    assert.equal(updated.maskedKey, 'AIza••••3456');
    assert.equal('apiKey' in updated, false);
    assert.equal('apiKeys' in updated, false);

    const reloaded = new ConfigStore(dir);
    assert.equal(reloaded.getRaw().apiKey, 'AIzaSyTestSecretKey123456');

    const cleared = reloaded.update({ provider: 'gemini', clearApiKey: true });
    assert.equal(cleared.hasApiKey, false);
    assert.equal(cleared.maskedKey, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ChatDatabase isolates chats, attachments, and PDFs per user', () => {
  const dir = makeTempDir();
  const db = new ChatDatabase(path.join(dir, 'test.db'));
  try {
    const chatA = db.createChat('uid-alice', 'New chat');
    const chatB = db.createChat('uid-bob', 'Bob chat');
    assert.equal(db.listChats('uid-alice').length, 1);
    assert.equal(db.listChats('uid-bob').length, 1);
    assert.equal(db.getChat('uid-bob', chatA.id), null);

    db.addMessage('uid-alice', chatA.id, 'user', 'Hello', [
      { kind: 'text', name: 'note.txt', textContent: 'hi' }
    ]);
    db.addMessage('uid-alice', chatA.id, 'assistant', 'First reply');

    const loaded = db.getChat('uid-alice', chatA.id);
    assert.equal(loaded.messages.length, 2);
    assert.equal(loaded.messages[0].attachments[0].name, 'note.txt');

    assert.equal(db.deleteLastAssistantMessage('uid-bob', chatA.id), false);
    assert.equal(db.deleteLastAssistantMessage('uid-alice', chatA.id), true);
    assert.equal(db.getChat('uid-alice', chatA.id).messages.length, 1);

    assert.equal(db.deleteChat('uid-bob', chatA.id), false);
    assert.equal(db.deleteChat('uid-alice', chatA.id), true);
    assert.equal(db.getChat('uid-alice', chatA.id), null);
    assert.equal(db.getChat('uid-bob', chatB.id).title, 'Bob chat');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyFirebaseIdToken validates RS256 signature, issuer, audience, and expiry', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const now = Math.floor(Date.now() / 1000);

  const signJwt = (payloadObj) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'kid-1' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    const sig = signer.sign(privateKey).toString('base64url');
    return `${header}.${payload}.${sig}`;
  };

  const validToken = signJwt({
    aud: 'chatboat-99e99',
    iss: 'https://securetoken.google.com/chatboat-99e99',
    sub: 'firebase-uid-123',
    email: 'user@example.com',
    iat: now - 10,
    exp: now + 3600
  });

  const user = await verifyFirebaseIdToken(validToken, {
    projectId: 'chatboat-99e99',
    certsOverride: { 'kid-1': publicKey }
  });
  assert.equal(user.uid, 'firebase-uid-123');
  assert.equal(user.email, 'user@example.com');

  const expiredToken = signJwt({
    aud: 'chatboat-99e99',
    iss: 'https://securetoken.google.com/chatboat-99e99',
    sub: 'firebase-uid-123',
    iat: now - 4000,
    exp: now - 10
  });
  await assert.rejects(
    verifyFirebaseIdToken(expiredToken, {
      projectId: 'chatboat-99e99',
      certsOverride: { 'kid-1': publicKey }
    }),
    /expired/i
  );
});

test('renderMarkdown escapes HTML and blocks unsafe links', () => {
  const output = renderMarkdown(
    '# Hello\n\n<script>alert(1)</script>\n\n[bad](javascript:alert(1)) [ok](https://example.com)\n\n```js\nconst x = 1;\n```'
  );
  assert.match(output, /<h1>Hello<\/h1>/);
  assert.ok(!output.includes('<script>'));
  assert.ok(output.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!output.includes('href="javascript:'));
  assert.ok(output.includes('href="https://example.com"'));
  assert.ok(output.includes('data-copy-code="true"'));
});

test('HTTP API requires auth, isolates users, streams responses, and regenerates', async () => {
  const dir = makeTempDir();
  let callCount = 0;

  const mockFetch = async (url) => {
    assert.match(String(url), /streamGenerateContent\?alt=sse/);
    callCount += 1;
    if (callCount === 1) {
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hello "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"world!"}]}}]}\n\n'
      ]);
    }
    return makeSseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Regenerated answer."}]}}]}\n\n'
    ]);
  };

  const { server } = createApp({
    dataDir: dir,
    fetchImpl: mockFetch,
    verifyAuthFn: makeTestVerifyAuth()
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const aliceHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer token-alice'
  };
  const bobHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer token-bob'
  };

  try {
    const unauth = await fetch(`${baseUrl}/api/chats`);
    assert.equal(unauth.status, 401);

    const authCfg = await fetch(`${baseUrl}/api/auth/config`).then((r) => r.json());
    assert.equal(authCfg.firebaseConfig.projectId, 'chatboat-99e99');

    const traversal = await fetch(`${baseUrl}/../package.json`);
    assert.ok(traversal.status === 403 || traversal.status === 404);

    await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        provider: 'gemini',
        apiKey: 'test-key-1234',
        model: 'gemini-3.1-flash-lite',
        useFirestore: false
      })
    });

    const created = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({})
    }).then((r) => r.json());

    const chatId = created.chat.id;

    // Bob cannot see or read Alice's chat
    const bobList = await fetch(`${baseUrl}/api/chats`, { headers: bobHeaders }).then((r) => r.json());
    assert.equal(bobList.chats.length, 0);
    const bobRead = await fetch(`${baseUrl}/api/chats/${chatId}`, { headers: bobHeaders });
    assert.equal(bobRead.status, 404);

    const sseText = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ content: 'Say hello to the user' })
    }).then((r) => r.text());

    assert.match(sseText, /event: start/);
    assert.match(sseText, /"text":"Hello "/);
    assert.match(sseText, /"text":"world!"/);
    assert.match(sseText, /event: done/);

    const chatData = await fetch(`${baseUrl}/api/chats/${chatId}`, { headers: aliceHeaders }).then((r) => r.json());
    assert.equal(chatData.chat.title, 'Say hello to the user');
    assert.equal(chatData.chat.messages.length, 2);
    assert.equal(chatData.chat.messages[1].content, 'Hello world!');

    const regenText = await fetch(`${baseUrl}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ regenerate: true })
    }).then((r) => r.text());

    assert.match(regenText, /Regenerated answer\./);

    const afterRegen = await fetch(`${baseUrl}/api/chats/${chatId}`, { headers: aliceHeaders }).then((r) => r.json());
    assert.equal(afterRegen.chat.messages.length, 2);
    assert.equal(afterRegen.chat.messages[1].content, 'Regenerated answer.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('streamAssistantResponse supports OpenAI-compatible and Ollama streams', async () => {
  const openaiFetch = async () =>
    makeSseResponse([
      'data: {"choices":[{"delta":{"content":"Hi "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"there"}}]}\n\n',
      'data: [DONE]\n\n'
    ]);

  let openaiText = '';
  for await (const chunk of streamAssistantResponse({
    config: {
      provider: 'openai',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      systemPrompt: 'Be concise.'
    },
    messages: [{ role: 'user', content: 'Hello', attachments: [] }],
    fetchImpl: openaiFetch
  })) {
    openaiText += chunk;
  }
  assert.equal(openaiText, 'Hi there');

  const ollamaFetch = async () =>
    makeSseResponse([
      '{"message":{"content":"Local "},"done":false}\n',
      '{"message":{"content":"AI"},"done":true}\n'
    ]);

  let ollamaText = '';
  for await (const chunk of streamAssistantResponse({
    config: {
      provider: 'ollama',
      model: 'llama3.2',
      baseUrl: 'http://localhost:11434',
      apiKey: '',
      systemPrompt: ''
    },
    messages: [{ role: 'user', content: 'Hello', attachments: [] }],
    fetchImpl: ollamaFetch
  })) {
    ollamaText += chunk;
  }
  assert.equal(ollamaText, 'Local AI');
});

test('HTTP API supports PDF upload, RAG page sources, rename, and deletion', async () => {
  const dir = makeTempDir();
  let lastModelPrompt = '';

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const lastPart = body.contents.at(-1)?.parts?.[0]?.text || '';
    lastModelPrompt = lastPart;
    return makeSseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Gradient descent minimizes loss (p. 3)."}]}}]}\n\n'
    ]);
  };

  const { server } = createApp({
    dataDir: dir,
    fetchImpl: mockFetch,
    verifyAuthFn: makeTestVerifyAuth(),
    extractPdfFn: async () => ({
      pageCount: 5,
      pagesWithText: 5,
      chunks: [
        { pageNumber: 1, chunkIndex: 0, content: 'Table of contents.' },
        { pageNumber: 3, chunkIndex: 0, content: 'Gradient descent updates weights to minimize the loss function.' }
      ]
    }),
    retrievePdfFn: async (_query, chunks) => [{ ...chunks[1], score: 0.91 }]
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const aliceHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer token-alice'
  };

  try {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        provider: 'gemini',
        apiKey: 'test-key-1234',
        model: 'gemini-3.1-flash-lite',
        useFirestore: false
      })
    });

    const { chat } = await fetch(`${baseUrl}/api/chats`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({})
    }).then((r) => r.json());

    const pdfRes = await fetch(`${baseUrl}/api/chats/${chat.id}/pdfs`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ name: 'ml_notes.pdf', dataBase64: 'JVBERi0xLjQ=' })
    }).then((r) => r.json());

    assert.equal(pdfRes.pdf.name, 'ml_notes.pdf');
    assert.equal(pdfRes.pdf.page_count, 5);

    const sseText = await fetch(`${baseUrl}/api/chats/${chat.id}/messages`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ content: 'What does gradient descent do?' })
    }).then((r) => r.text());

    assert.match(lastModelPrompt, /Page 3/);
    assert.match(lastModelPrompt, /Gradient descent updates weights/);
    assert.match(sseText, /"docName":"ml_notes\.pdf"/);
    assert.match(sseText, /"page":3/);

    const renamed = await fetch(`${baseUrl}/api/chats/${chat.id}`, {
      method: 'PATCH',
      headers: aliceHeaders,
      body: JSON.stringify({ title: 'ML Study Notes' })
    }).then((r) => r.json());
    assert.equal(renamed.chat.title, 'ML Study Notes');

    const loaded = await fetch(`${baseUrl}/api/chats/${chat.id}`, { headers: aliceHeaders }).then((r) => r.json());
    assert.equal(loaded.chat.pdfs.length, 1);
    assert.equal(loaded.chat.messages[1].sources[0].page, 3);

    const delPdf = await fetch(`${baseUrl}/api/chats/${chat.id}/pdfs/${pdfRes.pdf.id}`, {
      method: 'DELETE',
      headers: aliceHeaders
    }).then((r) => r.json());
    assert.equal(delPdf.deleted, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SupabaseDatabase and FirestoreDatabase format user-scoped REST calls', async () => {
  const sbCalls = [];
  const sb = new SupabaseDatabase({
    url: 'https://demo.supabase.co',
    key: 'sb-secret',
    fetchImpl: async (url, init) => {
      sbCalls.push({ url: String(url), headers: init.headers });
      return new Response(JSON.stringify([{ id: 'c1', user_id: 'u1', title: 'Cloud Chat' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  });

  const sbChats = await sb.listChats('u1');
  assert.equal(sbChats[0].title, 'Cloud Chat');
  assert.equal(sbCalls[0].headers.apikey, 'sb-secret');
  assert.match(sbCalls[0].url, /user_id=eq\.u1/);

  const fsCalls = [];
  const fsDb = new FirestoreDatabase({
    projectId: 'chatboat-99e99',
    idToken: 'fb-jwt-token',
    fetchImpl: async (url, init) => {
      fsCalls.push({ url: String(url), headers: init.headers });
      return new Response(
        JSON.stringify({
          documents: [
            {
              name: 'projects/chatboat-99e99/databases/(default)/documents/users/u1/chats/c1',
              fields: {
                id: { stringValue: 'c1' },
                title: { stringValue: 'Firestore Chat' },
                updated_at: { integerValue: '100' }
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
  });

  const fsChats = await fsDb.listChats('u1');
  assert.equal(fsChats[0].title, 'Firestore Chat');
  assert.equal(fsCalls[0].headers.Authorization, 'Bearer fb-jwt-token');
  assert.match(fsCalls[0].url, /\/users\/u1\/chats/);

  // Batch PDF write & oversized attachment stripping
  const writeCalls = [];
  const fsWriter = new FirestoreDatabase({
    projectId: 'chatboat-99e99',
    idToken: 'fb-jwt-token',
    fetchImpl: async (url, init) => {
      writeCalls.push({ url: String(url), method: init.method, body: JSON.parse(init.body || '{}') });
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });

  await fsWriter.addPdfDocument('u1', 'c1', {
    name: 'notes.pdf',
    pageCount: 2,
    chunks: [
      { pageNumber: 1, chunkIndex: 0, content: 'Page one' },
      { pageNumber: 2, chunkIndex: 0, content: 'Page two' }
    ]
  });
  assert.match(writeCalls[0].url, /:commit$/);
  assert.equal(writeCalls[0].body.writes.length, 3);

  const hugeDataUrl = 'data:image/png;base64,' + 'A'.repeat(700 * 1024);
  const savedMsg = await fsWriter.addMessage('u1', 'c1', 'user', 'Check image', [
    { name: 'big.png', kind: 'image', mimeType: 'image/png', dataUrl: hugeDataUrl }
  ]);
  assert.equal(savedMsg.attachments[0].omitted, true);
  assert.equal(savedMsg.attachments[0].dataUrl, undefined);
});
