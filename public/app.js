import { renderMarkdown } from './markdown.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  sendPasswordResetEmail,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';

const PREFS_KEY = 'chatbot-ui-prefs';

const state = {
  user: null,
  auth: null,
  authMode: 'login',
  chats: [],
  activeChatId: null,
  messages: [],
  pdfs: [],
  settings: null,
  attachments: [],
  isStreaming: false,
  isUploadingPdf: false,
  abortController: null,
  prefs: {
    theme: 'system',
    accent: 'mono',
    fontSize: '15',
    width: '720'
  }
};

const el = {
  authScreen: document.getElementById('authScreen'),
  authThemeBtn: document.getElementById('authThemeBtn'),
  authHeading: document.getElementById('authHeading'),
  authSubtitle: document.getElementById('authSubtitle'),
  authTabLogin: document.getElementById('authTabLogin'),
  authTabSignup: document.getElementById('authTabSignup'),
  authForm: document.getElementById('authForm'),
  authNameField: document.getElementById('authNameField'),
  authNameInput: document.getElementById('authNameInput'),
  authEmailInput: document.getElementById('authEmailInput'),
  authPasswordInput: document.getElementById('authPasswordInput'),
  forgotPasswordBtn: document.getElementById('forgotPasswordBtn'),
  authFeedback: document.getElementById('authFeedback'),
  authSubmitBtn: document.getElementById('authSubmitBtn'),
  googleAuthBtn: document.getElementById('googleAuthBtn'),
  userAvatar: document.getElementById('userAvatar'),
  userNameLabel: document.getElementById('userNameLabel'),
  userEmailLabel: document.getElementById('userEmailLabel'),
  logoutBtn: document.getElementById('logoutBtn'),
  app: document.getElementById('app'),
  mainArea: document.getElementById('mainArea'),
  dropOverlay: document.getElementById('dropOverlay'),
  sidebar: document.getElementById('sidebar'),
  sidebarBackdrop: document.getElementById('sidebarBackdrop'),
  toggleSidebarBtn: document.getElementById('toggleSidebarBtn'),
  newChatSidebarBtn: document.getElementById('newChatSidebarBtn'),
  newChatTopBtn: document.getElementById('newChatTopBtn'),
  chatList: document.getElementById('chatList'),
  modelBadgeBtn: document.getElementById('modelBadgeBtn'),
  statusDot: document.getElementById('statusDot'),
  modelLabel: document.getElementById('modelLabel'),
  themeToggleBtn: document.getElementById('themeToggleBtn'),
  themeIconSun: document.getElementById('themeIconSun'),
  themeIconMoon: document.getElementById('themeIconMoon'),
  settingsBtn: document.getElementById('settingsBtn'),
  messagesViewport: document.getElementById('messagesViewport'),
  emptyState: document.getElementById('emptyState'),
  setupNotice: document.getElementById('setupNotice'),
  openSetupBtn: document.getElementById('openSetupBtn'),
  messagesList: document.getElementById('messagesList'),
  pdfBar: document.getElementById('pdfBar'),
  composerForm: document.getElementById('composerForm'),
  attachmentPreview: document.getElementById('attachmentPreview'),
  imageQuickActions: document.getElementById('imageQuickActions'),
  fileInput: document.getElementById('fileInput'),
  attachBtn: document.getElementById('attachBtn'),
  promptInput: document.getElementById('promptInput'),
  sendBtn: document.getElementById('sendBtn'),
  sendIcon: document.getElementById('sendIcon'),
  stopIcon: document.getElementById('stopIcon'),
  settingsModal: document.getElementById('settingsModal'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
  cancelSettingsBtn: document.getElementById('cancelSettingsBtn'),
  settingsForm: document.getElementById('settingsForm'),
  providerSelect: document.getElementById('providerSelect'),
  apiKeyField: document.getElementById('apiKeyField'),
  apiKeyInput: document.getElementById('apiKeyInput'),
  keyStatusHint: document.getElementById('keyStatusHint'),
  clearKeyBtn: document.getElementById('clearKeyBtn'),
  baseUrlField: document.getElementById('baseUrlField'),
  baseUrlInput: document.getElementById('baseUrlInput'),
  modelInput: document.getElementById('modelInput'),
  modelSuggestions: document.getElementById('modelSuggestions'),
  refreshModelsBtn: document.getElementById('refreshModelsBtn'),
  systemPromptInput: document.getElementById('systemPromptInput'),
  storageModeLabel: document.getElementById('storageModeLabel'),
  useFirestoreToggle: document.getElementById('useFirestoreToggle'),
  supabaseUrlInput: document.getElementById('supabaseUrlInput'),
  supabaseKeyInput: document.getElementById('supabaseKeyInput'),
  supabaseKeyHint: document.getElementById('supabaseKeyHint'),
  clearSupabaseBtn: document.getElementById('clearSupabaseBtn'),
  settingsError: document.getElementById('settingsError'),
  sourceModal: document.getElementById('sourceModal'),
  sourceModalTitle: document.getElementById('sourceModalTitle'),
  sourceModalBody: document.getElementById('sourceModalBody'),
  closeSourceBtn: document.getElementById('closeSourceBtn'),
  imageModal: document.getElementById('imageModal'),
  imageModalPreview: document.getElementById('imageModalPreview')
};

async function getAuthHeaders() {
  if (!state.user) return {};
  const token = await state.user.getIdToken();
  return { Authorization: `Bearer ${token}` };
}

async function api(url, options = {}) {
  const authHeaders = await getAuthHeaders();
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/* Appearance & Theme */
function resolveEffectiveTheme(choice) {
  if (choice === 'light' || choice === 'dark') return choice;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyAppearance(prefs) {
  state.prefs = { ...state.prefs, ...prefs };
  const effectiveTheme = resolveEffectiveTheme(state.prefs.theme);
  document.documentElement.dataset.theme = effectiveTheme;
  document.documentElement.dataset.accent = state.prefs.accent || 'mono';
  document.documentElement.style.setProperty('--base-font-size', `${state.prefs.fontSize || '15'}px`);
  document.documentElement.style.setProperty('--chat-width', `${state.prefs.width || '720'}px`);

  const isDark = effectiveTheme === 'dark';
  el.themeIconSun.hidden = !isDark;
  el.themeIconMoon.hidden = isDark;
  localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs));
  syncAppearanceControls();
}

function initAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    applyAppearance(saved);
  } catch {
    applyAppearance({});
  }
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.prefs.theme === 'system') applyAppearance(state.prefs);
  });
}

function syncAppearanceControls() {
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeChoice === state.prefs.theme);
  });
  document.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accent === state.prefs.accent);
  });
  document.querySelectorAll('[data-fontsize]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.fontsize === String(state.prefs.fontSize));
  });
  document.querySelectorAll('[data-width]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.width === String(state.prefs.width));
  });
}

/* Sidebar & Multiple Chat Sessions */
function setSidebarCollapsed(collapsed) {
  el.app.classList.toggle('sidebar-collapsed', collapsed);
  const isMobile = window.innerWidth <= 720;
  el.sidebarBackdrop.hidden = collapsed || !isMobile;
}

function startInlineRename(itemEl, titleEl, chat) {
  const input = document.createElement('input');
  input.className = 'chat-rename-input';
  input.value = chat.title;
  titleEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const nextTitle = input.value.trim();
    if (save && nextTitle && nextTitle !== chat.title) {
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ title: nextTitle })
        });
        chat.title = res.chat.title;
      } catch {
        // restore previous title on error
      }
    }
    renderChatList();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      finish(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
}

function renderChatList() {
  el.chatList.innerHTML = '';
  if (state.chats.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sidebar-empty';
    empty.textContent = 'No conversations yet';
    el.chatList.appendChild(empty);
    return;
  }

  for (const chat of state.chats) {
    const item = document.createElement('div');
    item.className = `chat-item${chat.id === state.activeChatId ? ' active' : ''}`;
    item.setAttribute('role', 'listitem');

    const title = document.createElement('span');
    title.className = 'chat-item-title';
    title.textContent = chat.title;
    title.title = `${chat.title} (double-click to rename)`;
    title.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startInlineRename(item, title, chat);
    });

    const actions = document.createElement('span');
    actions.className = 'chat-item-actions';

    const renameBtn = document.createElement('button');
    renameBtn.className = 'chat-item-btn';
    renameBtn.type = 'button';
    renameBtn.title = 'Rename chat';
    renameBtn.setAttribute('aria-label', `Rename ${chat.title}`);
    renameBtn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>';
    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startInlineRename(item, title, chat);
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'chat-item-btn danger';
    delBtn.type = 'button';
    delBtn.title = 'Delete chat';
    delBtn.setAttribute('aria-label', `Delete ${chat.title}`);
    delBtn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await deleteChat(chat.id);
    });

    actions.append(renameBtn, delBtn);

    item.addEventListener('click', (e) => {
      if (e.target.closest('.chat-item-actions') || e.target.closest('.chat-rename-input')) return;
      selectChat(chat.id);
      if (window.innerWidth <= 720) setSidebarCollapsed(true);
    });

    item.append(title, actions);
    el.chatList.appendChild(item);
  }
}

/* PDF Bar */
function renderPdfBar() {
  el.pdfBar.innerHTML = '';
  const showBar = state.pdfs.length > 0 || state.isUploadingPdf;
  el.pdfBar.hidden = !showBar;
  if (!showBar) return;

  if (state.isUploadingPdf) {
    const loading = document.createElement('div');
    loading.className = 'pdf-pill';
    loading.innerHTML = '<span>Indexing PDF...</span>';
    el.pdfBar.appendChild(loading);
  }

  for (const pdf of state.pdfs) {
    const pill = document.createElement('div');
    pill.className = 'pdf-pill';

    const label = document.createElement('span');
    label.textContent = `PDF: ${pdf.name}`;

    const meta = document.createElement('span');
    meta.className = 'pdf-pill-meta';
    meta.textContent = `${pdf.page_count}p`;

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = `Remove ${pdf.name}`;
    rm.addEventListener('click', async () => {
      await api(`/api/chats/${encodeURIComponent(state.activeChatId)}/pdfs/${encodeURIComponent(pdf.id)}`, {
        method: 'DELETE'
      });
      state.pdfs = state.pdfs.filter((p) => p.id !== pdf.id);
      renderPdfBar();
    });

    pill.append(label, meta, rm);
    el.pdfBar.appendChild(pill);
  }
}

async function ensureActiveChat() {
  if (state.activeChatId) return state.activeChatId;
  const created = await api('/api/chats', { method: 'POST', body: JSON.stringify({}) });
  state.activeChatId = created.chat.id;
  state.chats.unshift(created.chat);
  renderChatList();
  return state.activeChatId;
}

async function uploadPdfFile(file) {
  if (file.size > 24 * 1024 * 1024) {
    alert(`${file.name} exceeds the 24 MB PDF limit.`);
    return;
  }
  const chatId = await ensureActiveChat();
  state.isUploadingPdf = true;
  renderPdfBar();
  try {
    const dataBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to read PDF file.'));
      reader.readAsDataURL(file);
    });

    const data = await api(`/api/chats/${encodeURIComponent(chatId)}/pdfs`, {
      method: 'POST',
      body: JSON.stringify({ name: file.name, dataBase64 })
    });
    state.pdfs.push(data.pdf);
    await loadChats();
    el.promptInput.focus();
  } catch (err) {
    alert(err.message || 'Failed to process PDF.');
  } finally {
    state.isUploadingPdf = false;
    renderPdfBar();
  }
}

/* Composer & Attachments */
function updateComposerState() {
  const hasContent = el.promptInput.value.trim().length > 0 || state.attachments.length > 0;
  el.sendIcon.hidden = state.isStreaming;
  el.stopIcon.hidden = !state.isStreaming;
  el.sendBtn.disabled = state.isStreaming ? false : !hasContent;
  el.sendBtn.title = state.isStreaming ? 'Stop generating' : 'Send';
  el.sendBtn.setAttribute('aria-label', state.isStreaming ? 'Stop generating' : 'Send message');

  const hasImage = state.attachments.some((a) => a.kind === 'image');
  el.imageQuickActions.hidden = !hasImage || state.isStreaming;
}

function autoResizeTextarea() {
  el.promptInput.style.height = 'auto';
  el.promptInput.style.height = `${Math.min(el.promptInput.scrollHeight, 180)}px`;
}

function renderAttachments() {
  el.attachmentPreview.innerHTML = '';
  el.attachmentPreview.hidden = state.attachments.length === 0;
  state.attachments.forEach((att, idx) => {
    const chip = document.createElement('div');
    chip.className = 'att-chip';
    if (att.kind === 'image' && att.dataUrl) {
      const img = document.createElement('img');
      img.src = att.dataUrl;
      img.alt = att.name;
      chip.appendChild(img);
    }
    const name = document.createElement('span');
    name.textContent = att.name;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.setAttribute('aria-label', `Remove ${att.name}`);
    rm.addEventListener('click', () => {
      state.attachments.splice(idx, 1);
      renderAttachments();
      updateComposerState();
    });
    chip.append(name, rm);
    el.attachmentPreview.appendChild(chip);
  });
}

async function compressImageDataUrl(file) {
  const rawDataUrl = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
  if (typeof rawDataUrl !== 'string' || rawDataUrl.length <= 450_000) {
    return { dataUrl: rawDataUrl, mimeType: file.type };
  }
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = rawDataUrl;
    });
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return {
      dataUrl: canvas.toDataURL('image/jpeg', 0.82),
      mimeType: 'image/jpeg'
    };
  } catch {
    return { dataUrl: rawDataUrl, mimeType: file.type };
  }
}

async function handleFiles(files) {
  for (const file of files) {
    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (isPdf) {
      await uploadPdfFile(file);
      continue;
    }

    if (state.attachments.length >= 5) break;
    if (file.type.startsWith('image/')) {
      if (file.size > 8 * 1024 * 1024) continue;
      const { dataUrl, mimeType } = await compressImageDataUrl(file);
      state.attachments.push({
        name: file.name || 'pasted-image.png',
        mimeType,
        kind: 'image',
        dataUrl
      });
    } else {
      if (file.size > 512 * 1024) continue;
      const textContent = await file.text();
      state.attachments.push({
        name: file.name,
        mimeType: file.type || 'text/plain',
        kind: 'text',
        textContent
      });
    }
  }
  renderAttachments();
  updateComposerState();
}

/* Messages */
function scrollToBottom() {
  el.messagesViewport.scrollTop = el.messagesViewport.scrollHeight;
}

function renderMessageAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const wrap = document.createElement('div');
  wrap.className = 'message-attachments';
  for (const att of attachments) {
    if (att.kind === 'image' && att.dataUrl) {
      const img = document.createElement('img');
      img.className = 'msg-img-thumb';
      img.src = att.dataUrl;
      img.alt = att.name || 'Attachment';
      img.addEventListener('click', () => {
        el.imageModalPreview.src = att.dataUrl;
        el.imageModal.hidden = false;
      });
      wrap.appendChild(img);
    } else {
      const tag = document.createElement('span');
      tag.className = 'msg-file-tag';
      tag.textContent = att.name || 'file';
      wrap.appendChild(tag);
    }
  }
  return wrap;
}

function renderSourcesRow(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  const row = document.createElement('div');
  row.className = 'sources-row';

  const label = document.createElement('span');
  label.className = 'sources-label';
  label.textContent = 'Sources:';
  row.appendChild(label);

  for (const src of sources) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'source-pill';
    pill.textContent = `${src.docName} · p. ${src.page}`;
    pill.title = 'Click to view PDF excerpt';
    pill.addEventListener('click', () => {
      el.sourceModalTitle.textContent = `${src.docName} — Page ${src.page}`;
      el.sourceModalBody.textContent = src.snippet || 'No excerpt available.';
      el.sourceModal.hidden = false;
    });
    row.appendChild(pill);
  }
  return row;
}

function buildMessageElement(msg, { isLastAssistant = false } = {}) {
  const row = document.createElement('div');
  row.className = `message message-${msg.role}`;

  const attEl = renderMessageAttachments(msg.attachments);
  if (attEl) row.appendChild(attEl);

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';

  if (msg.error) {
    bubble.className = 'message-error';
    bubble.textContent = msg.error;
    row.appendChild(bubble);
    return row;
  }

  if (msg.role === 'user') {
    bubble.textContent = msg.content || '';
    row.appendChild(bubble);
    return row;
  }

  bubble.classList.add('markdown');
  bubble.innerHTML = renderMarkdown(msg.content || '');
  row.appendChild(bubble);

  if (!msg.streaming) {
    const sourcesEl = renderSourcesRow(msg.sources);
    if (sourcesEl) row.appendChild(sourcesEl);

    const actions = document.createElement('div');
    actions.className = 'message-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'msg-action-btn';
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(msg.content || '');
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1400);
    });
    actions.appendChild(copyBtn);

    if (isLastAssistant) {
      const regenBtn = document.createElement('button');
      regenBtn.className = 'msg-action-btn';
      regenBtn.type = 'button';
      regenBtn.textContent = 'Regenerate';
      regenBtn.addEventListener('click', () => regenerateLastResponse());
      actions.appendChild(regenBtn);
    }

    row.appendChild(actions);
  }

  return row;
}

function renderMessages() {
  const hasMessages = state.messages.length > 0;
  el.emptyState.hidden = hasMessages;
  el.messagesList.hidden = !hasMessages;

  if (!hasMessages) {
    el.messagesList.innerHTML = '';
    return;
  }

  const lastAssistantIdx = state.messages.reduce(
    (acc, m, idx) => (m.role === 'assistant' && !m.error ? idx : acc),
    -1
  );

  el.messagesList.innerHTML = '';
  state.messages.forEach((msg, idx) => {
    const node = buildMessageElement(msg, { isLastAssistant: idx === lastAssistantIdx });
    el.messagesList.appendChild(node);
  });
}

/* Chats */
async function loadChats() {
  try {
    const data = await api('/api/chats');
    state.chats = data.chats || [];
    renderChatList();
  } catch (err) {
    state.chats = [];
    el.chatList.innerHTML = '';
    const notice = document.createElement('div');
    notice.className = 'sidebar-empty';
    notice.textContent = err.message || 'Could not load chats.';
    el.chatList.appendChild(notice);
  }
}

async function selectChat(chatId) {
  if (state.isStreaming) return;
  const data = await api(`/api/chats/${encodeURIComponent(chatId)}`);
  state.activeChatId = data.chat.id;
  state.messages = data.chat.messages || [];
  state.pdfs = data.chat.pdfs || [];
  renderChatList();
  renderPdfBar();
  renderMessages();
  scrollToBottom();
  el.promptInput.focus();
}

function startNewChatView() {
  if (state.isStreaming) {
    state.abortController?.abort();
  }
  state.activeChatId = null;
  state.messages = [];
  state.pdfs = [];
  renderChatList();
  renderPdfBar();
  renderMessages();
  el.promptInput.focus();
}

async function deleteChat(chatId) {
  await api(`/api/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
  state.chats = state.chats.filter((c) => c.id !== chatId);
  if (state.activeChatId === chatId) {
    state.activeChatId = null;
    state.messages = [];
    state.pdfs = [];
    renderPdfBar();
    renderMessages();
  }
  renderChatList();
}

/* Streaming */
async function streamTurn({ content = '', attachments = [], regenerate = false }) {
  if (state.isStreaming) return;

  await ensureActiveChat();

  if (regenerate) {
    const last = state.messages[state.messages.length - 1];
    if (last && last.role === 'assistant') {
      state.messages.pop();
    }
  } else {
    state.messages.push({
      id: `temp-user-${Date.now()}`,
      role: 'user',
      content,
      attachments
    });
  }

  const assistantDraft = {
    id: `temp-ai-${Date.now()}`,
    role: 'assistant',
    content: '',
    sources: [],
    streaming: true
  };
  state.messages.push(assistantDraft);
  renderMessages();

  const lastBubble = el.messagesList.lastElementChild?.querySelector('.message-bubble');
  if (lastBubble) lastBubble.classList.add('typing-cursor');
  scrollToBottom();

  state.isStreaming = true;
  state.abortController = new AbortController();
  updateComposerState();

  try {
    const authHeaders = await getAuthHeaders();
    const res = await fetch(`/api/chats/${encodeURIComponent(state.activeChatId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(regenerate ? { regenerate: true } : { content, attachments }),
      signal: state.abortController.signal
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Request failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = 'message';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith('data:')) continue;
        const rawData = line.slice(5).trim();
        if (!rawData) continue;

        let payload;
        try {
          payload = JSON.parse(rawData);
        } catch {
          continue;
        }

        if (currentEvent === 'start') {
          if (payload.title) {
            const target = state.chats.find((c) => c.id === state.activeChatId);
            if (target) {
              target.title = payload.title;
              renderChatList();
            }
          }
          if (Array.isArray(payload.sources)) {
            assistantDraft.sources = payload.sources;
          }
        } else if (currentEvent === 'chunk' && typeof payload.text === 'string') {
          assistantDraft.content += payload.text;
          if (lastBubble) {
            lastBubble.innerHTML = renderMarkdown(assistantDraft.content);
            scrollToBottom();
          }
        } else if (currentEvent === 'done' && payload.message) {
          assistantDraft.id = payload.message.id;
          assistantDraft.content = payload.message.content;
          assistantDraft.sources = payload.sources || payload.message.sources || [];
        } else if (currentEvent === 'error') {
          throw new Error(payload.error || 'Generation failed.');
        }
      }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      if (!assistantDraft.content.trim()) {
        state.messages.pop();
      }
    } else {
      assistantDraft.error = err.message || 'Something went wrong.';
    }
  } finally {
    assistantDraft.streaming = false;
    state.isStreaming = false;
    state.abortController = null;
    updateComposerState();
    renderMessages();
    scrollToBottom();
    await loadChats().catch(() => {});
  }
}

async function sendCurrentPrompt() {
  const content = el.promptInput.value.trim();
  const attachments = [...state.attachments];
  if (!content && attachments.length === 0) return;

  el.promptInput.value = '';
  autoResizeTextarea();
  state.attachments = [];
  renderAttachments();
  updateComposerState();

  await streamTurn({ content, attachments });
}

async function regenerateLastResponse() {
  if (state.isStreaming || !state.activeChatId) return;
  await streamTurn({ regenerate: true });
}

/* Settings */
function updateTopbarSettingsUI() {
  if (!state.settings) return;
  el.modelLabel.textContent = state.settings.model || 'Assistant';
  el.statusDot.classList.toggle('ready', Boolean(state.settings.hasApiKey));
  el.setupNotice.hidden = Boolean(state.settings.hasApiKey);
  const modeMap = {
    supabase: 'Supabase (cloud PostgreSQL)',
    firestore: 'Firebase Firestore (cloud)',
    sqlite: 'SQLite (local, per-user)'
  };
  el.storageModeLabel.textContent = modeMap[state.settings.storageMode] || 'SQLite (local)';
}

function syncSettingsModalFields(provider) {
  const defaults = state.settings?.defaults?.[provider];
  const isOllama = provider === 'ollama';
  el.apiKeyField.hidden = isOllama;
  el.baseUrlField.hidden = provider === 'gemini';

  const mask = state.settings?.keyMasks?.[provider] || '';
  el.keyStatusHint.textContent = mask ? `Saved: ${mask}` : 'Not set';
  el.clearKeyBtn.hidden = !mask;
  el.apiKeyInput.value = '';

  if (defaults) {
    if (!el.baseUrlInput.value || Object.values(state.settings.defaults).some((d) => d.baseUrl === el.baseUrlInput.value)) {
      el.baseUrlInput.value = defaults.baseUrl;
    }
    populateModelSuggestions(defaults.models || []);
  }
}

function populateModelSuggestions(models) {
  el.modelSuggestions.innerHTML = '';
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m;
    el.modelSuggestions.appendChild(opt);
  }
}

function switchModalTab(tabName) {
  document.querySelectorAll('.modal-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.hidden = panel.dataset.panel !== tabName;
  });
}

async function openSettingsModal(initialTab = 'ai') {
  if (!state.settings) {
    state.settings = await api('/api/settings');
  }
  const s = state.settings;
  el.providerSelect.value = s.provider;
  el.baseUrlInput.value = s.baseUrl || '';
  el.modelInput.value = s.model || '';
  el.systemPromptInput.value = s.systemPrompt || '';
  el.useFirestoreToggle.checked = Boolean(s.useFirestore);
  el.supabaseUrlInput.value = s.supabaseUrl || '';
  el.supabaseKeyInput.value = '';
  el.supabaseKeyHint.textContent = s.maskedSupabaseKey ? `Saved: ${s.maskedSupabaseKey}` : 'Not set';
  el.clearSupabaseBtn.hidden = !s.hasSupabaseKey;
  el.settingsError.hidden = true;
  syncSettingsModalFields(s.provider);
  syncAppearanceControls();
  switchModalTab(initialTab);
  el.settingsModal.hidden = false;
  refreshModelsList().catch(() => {});
}

function closeSettingsModal() {
  el.settingsModal.hidden = true;
}

async function refreshModelsList() {
  el.refreshModelsBtn.textContent = 'Loading...';
  try {
    const data = await api('/api/models', {
      method: 'POST',
      body: JSON.stringify({
        provider: el.providerSelect.value,
        baseUrl: el.baseUrlInput.value.trim(),
        apiKey: el.apiKeyInput.value.trim()
      })
    });
    if (Array.isArray(data.models) && data.models.length > 0) {
      populateModelSuggestions(data.models);
    }
  } finally {
    el.refreshModelsBtn.textContent = 'Refresh list';
  }
}

async function loadSettings() {
  state.settings = await api('/api/settings');
  updateTopbarSettingsUI();
}

/* Events */
el.toggleSidebarBtn.addEventListener('click', () => {
  setSidebarCollapsed(!el.app.classList.contains('sidebar-collapsed'));
});

el.sidebarBackdrop.addEventListener('click', () => setSidebarCollapsed(true));
el.newChatSidebarBtn.addEventListener('click', () => {
  startNewChatView();
  if (window.innerWidth <= 720) setSidebarCollapsed(true);
});
el.newChatTopBtn.addEventListener('click', startNewChatView);

el.themeToggleBtn.addEventListener('click', () => {
  const current = resolveEffectiveTheme(state.prefs.theme);
  applyAppearance({ theme: current === 'dark' ? 'light' : 'dark' });
});

el.modelBadgeBtn.addEventListener('click', () => openSettingsModal('ai'));
el.settingsBtn.addEventListener('click', () => openSettingsModal('ai'));
el.openSetupBtn.addEventListener('click', () => openSettingsModal('ai'));
el.closeSettingsBtn.addEventListener('click', closeSettingsModal);
el.cancelSettingsBtn.addEventListener('click', closeSettingsModal);

el.settingsModal.addEventListener('click', (e) => {
  if (e.target === el.settingsModal) closeSettingsModal();
});

document.querySelectorAll('.modal-tab').forEach((tab) => {
  tab.addEventListener('click', () => switchModalTab(tab.dataset.tab));
});

document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
  btn.addEventListener('click', () => applyAppearance({ theme: btn.dataset.themeChoice }));
});
document.querySelectorAll('[data-accent]').forEach((btn) => {
  btn.addEventListener('click', () => applyAppearance({ accent: btn.dataset.accent }));
});
document.querySelectorAll('[data-fontsize]').forEach((btn) => {
  btn.addEventListener('click', () => applyAppearance({ fontSize: btn.dataset.fontsize }));
});
document.querySelectorAll('[data-width]').forEach((btn) => {
  btn.addEventListener('click', () => applyAppearance({ width: btn.dataset.width }));
});

el.providerSelect.addEventListener('change', () => {
  const provider = el.providerSelect.value;
  const defaults = state.settings?.defaults?.[provider];
  if (defaults) {
    el.baseUrlInput.value = defaults.baseUrl;
    el.modelInput.value = defaults.model;
  }
  syncSettingsModalFields(provider);
});

el.refreshModelsBtn.addEventListener('click', refreshModelsList);

el.clearKeyBtn.addEventListener('click', async () => {
  state.settings = await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({
      provider: el.providerSelect.value,
      clearApiKey: true
    })
  });
  el.keyStatusHint.textContent = 'Not set';
  el.clearKeyBtn.hidden = true;
  el.apiKeyInput.value = '';
  updateTopbarSettingsUI();
});

el.clearSupabaseBtn.addEventListener('click', async () => {
  state.settings = await api('/api/settings', {
    method: 'POST',
    body: JSON.stringify({ clearSupabase: true })
  });
  el.supabaseUrlInput.value = '';
  el.supabaseKeyInput.value = '';
  el.supabaseKeyHint.textContent = 'Not set';
  el.clearSupabaseBtn.hidden = true;
  updateTopbarSettingsUI();
  await loadChats();
});

el.settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.settingsError.hidden = true;
  try {
    const payload = {
      provider: el.providerSelect.value,
      model: el.modelInput.value.trim(),
      baseUrl: el.baseUrlInput.value.trim(),
      systemPrompt: el.systemPromptInput.value,
      useFirestore: el.useFirestoreToggle.checked,
      supabaseUrl: el.supabaseUrlInput.value.trim()
    };
    const keyVal = el.apiKeyInput.value.trim();
    if (keyVal) payload.apiKey = keyVal;
    const sbKeyVal = el.supabaseKeyInput.value.trim();
    if (sbKeyVal) payload.supabaseKey = sbKeyVal;

    state.settings = await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    updateTopbarSettingsUI();
    closeSettingsModal();
    await loadChats();
  } catch (err) {
    el.settingsError.textContent = err.message;
    el.settingsError.hidden = false;
  }
});

el.promptInput.addEventListener('input', () => {
  autoResizeTextarea();
  updateComposerState();
});

el.promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!state.isStreaming && !el.sendBtn.disabled) {
      sendCurrentPrompt();
    }
  }
});

el.promptInput.addEventListener('paste', async (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const files = items
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (files.length > 0) {
    e.preventDefault();
    await handleFiles(files);
  }
});

el.composerForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (state.isStreaming) {
    state.abortController?.abort();
    return;
  }
  sendCurrentPrompt();
});

el.attachBtn.addEventListener('click', () => el.fileInput.click());
el.fileInput.addEventListener('change', async () => {
  if (el.fileInput.files?.length) {
    await handleFiles(Array.from(el.fileInput.files));
    el.fileInput.value = '';
  }
});

el.imageQuickActions.addEventListener('click', (e) => {
  const chip = e.target.closest('[data-img-prompt]');
  if (!chip) return;
  el.promptInput.value = chip.dataset.imgPrompt || '';
  autoResizeTextarea();
  updateComposerState();
  sendCurrentPrompt();
});

el.emptyState.addEventListener('click', (e) => {
  const chip = e.target.closest('.starter-chip');
  if (!chip) return;
  if (chip.dataset.action === 'upload-pdf' || chip.dataset.action === 'upload-image') {
    el.fileInput.click();
    return;
  }
  el.promptInput.value = chip.dataset.prompt || '';
  autoResizeTextarea();
  updateComposerState();
  sendCurrentPrompt();
});

el.messagesList.addEventListener('click', async (e) => {
  const copyCodeBtn = e.target.closest('[data-copy-code]');
  if (!copyCodeBtn) return;
  const codeEl = copyCodeBtn.closest('.code-block')?.querySelector('pre code');
  if (!codeEl) return;
  await navigator.clipboard.writeText(codeEl.textContent || '');
  copyCodeBtn.textContent = 'Copied';
  setTimeout(() => {
    copyCodeBtn.textContent = 'Copy';
  }, 1400);
});

/* Drag & Drop */
let dragDepth = 0;
el.mainArea.addEventListener('dragenter', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    dragDepth++;
    el.dropOverlay.hidden = false;
  }
});
el.mainArea.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
  }
});
el.mainArea.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.dropOverlay.hidden = true;
});
el.mainArea.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropOverlay.hidden = true;
  if (e.dataTransfer?.files?.length) {
    await handleFiles(Array.from(e.dataTransfer.files));
  }
});

/* Modals & Shortcuts */
el.closeSourceBtn.addEventListener('click', () => {
  el.sourceModal.hidden = true;
});
el.sourceModal.addEventListener('click', (e) => {
  if (e.target === el.sourceModal) el.sourceModal.hidden = true;
});
el.imageModal.addEventListener('click', () => {
  el.imageModal.hidden = true;
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    startNewChatView();
  } else if (e.key === 'Escape') {
    if (!el.sourceModal.hidden) el.sourceModal.hidden = true;
    else if (!el.imageModal.hidden) el.imageModal.hidden = true;
    else if (!el.settingsModal.hidden) closeSettingsModal();
  }
});

/* Auth Helpers */
function setAuthMode(mode) {
  state.authMode = mode;
  const isSignup = mode === 'signup';
  el.authTabLogin.classList.toggle('active', !isSignup);
  el.authTabSignup.classList.toggle('active', isSignup);
  el.authNameField.hidden = !isSignup;
  el.forgotPasswordBtn.hidden = isSignup;
  el.authHeading.textContent = isSignup ? 'Create your account' : 'Welcome back';
  el.authSubtitle.textContent = isSignup
    ? 'Sign up to save your chats and PDFs securely.'
    : 'Sign in to access your saved chats and PDFs.';
  el.authSubmitBtn.textContent = isSignup ? 'Create account' : 'Log in';
  el.authPasswordInput.autocomplete = isSignup ? 'new-password' : 'current-password';
  el.authFeedback.hidden = true;
}

function showAuthFeedback(message, isOk = false) {
  el.authFeedback.textContent = message;
  el.authFeedback.classList.toggle('ok', isOk);
  el.authFeedback.hidden = false;
}

function formatFirebaseAuthError(err) {
  const code = err?.code || '';
  const map = {
    'auth/invalid-credential': 'Incorrect email or password.',
    'auth/user-not-found': 'No account found with this email.',
    'auth/wrong-password': 'Incorrect password.',
    'auth/email-already-in-use': 'An account with this email already exists.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/invalid-email': 'Please enter a valid email address.',
    'auth/popup-closed-by-user': 'Sign-in popup was closed before completing.',
    'auth/cancelled-popup-request': 'Another sign-in popup is already open.',
    'auth/unauthorized-domain':
      'Domain not authorized in Firebase. Open http://localhost:3000 or add this host in Firebase Console → Authentication → Settings → Authorized domains.',
    'auth/account-exists-with-different-credential':
      'An account already exists with this email using another sign-in method.',
    'auth/operation-not-allowed': 'Enable Email/Password or Google sign-in in Firebase Console → Authentication.'
  };
  return map[code] || err?.message || 'Authentication failed.';
}

function renderUserProfile(user) {
  if (!user) return;
  const displayName = user.displayName || user.email?.split('@')[0] || 'User';
  el.userNameLabel.textContent = displayName;
  el.userEmailLabel.textContent = user.email || '';
  el.userAvatar.innerHTML = '';
  if (user.photoURL) {
    const img = document.createElement('img');
    img.src = user.photoURL;
    img.alt = displayName;
    el.userAvatar.appendChild(img);
  } else {
    el.userAvatar.textContent = displayName.slice(0, 1).toUpperCase();
  }
}

function clearSessionWorkspace() {
  if (state.isStreaming) {
    state.abortController?.abort();
  }
  state.chats = [];
  state.activeChatId = null;
  state.messages = [];
  state.pdfs = [];
  state.attachments = [];
  el.chatList.innerHTML = '';
  el.messagesList.innerHTML = '';
  el.pdfBar.innerHTML = '';
  el.pdfBar.hidden = true;
  renderAttachments();
  renderMessages();
}

el.authThemeBtn.addEventListener('click', () => {
  const current = resolveEffectiveTheme(state.prefs.theme);
  applyAppearance({ theme: current === 'dark' ? 'light' : 'dark' });
});

el.authTabLogin.addEventListener('click', () => setAuthMode('login'));
el.authTabSignup.addEventListener('click', () => setAuthMode('signup'));

el.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.auth) return;
  el.authFeedback.hidden = true;
  el.authSubmitBtn.disabled = true;
  const email = el.authEmailInput.value.trim();
  const password = el.authPasswordInput.value;
  const name = el.authNameInput.value.trim();

  try {
    if (state.authMode === 'signup') {
      const cred = await createUserWithEmailAndPassword(state.auth, email, password);
      if (name) {
        await updateProfile(cred.user, { displayName: name });
        renderUserProfile(cred.user);
      }
    } else {
      await signInWithEmailAndPassword(state.auth, email, password);
    }
    el.authPasswordInput.value = '';
  } catch (err) {
    showAuthFeedback(formatFirebaseAuthError(err));
  } finally {
    el.authSubmitBtn.disabled = false;
  }
});

el.googleAuthBtn.addEventListener('click', async () => {
  if (!state.auth) return;
  el.authFeedback.hidden = true;
  el.googleAuthBtn.disabled = true;
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    await signInWithPopup(state.auth, provider);
  } catch (err) {
    if (err?.code === 'auth/popup-blocked') {
      await signInWithRedirect(state.auth, provider);
      return;
    }
    showAuthFeedback(formatFirebaseAuthError(err));
  } finally {
    el.googleAuthBtn.disabled = false;
  }
});

el.forgotPasswordBtn.addEventListener('click', async () => {
  if (!state.auth) return;
  const email = el.authEmailInput.value.trim();
  if (!email) {
    showAuthFeedback('Enter your email first to receive a password reset link.');
    return;
  }
  try {
    await sendPasswordResetEmail(state.auth, email);
    showAuthFeedback('Password reset email sent. Check your inbox.', true);
  } catch (err) {
    showAuthFeedback(formatFirebaseAuthError(err));
  }
});

el.logoutBtn.addEventListener('click', async () => {
  if (!state.auth) return;
  clearSessionWorkspace();
  await signOut(state.auth);
});

/* Init */
initAppearance();
if (window.innerWidth <= 720) {
  setSidebarCollapsed(true);
}

const { firebaseConfig } = await api('/api/auth/config');
const firebaseApp = initializeApp(firebaseConfig);
state.auth = getAuth(firebaseApp);

getRedirectResult(state.auth).catch((err) => {
  if (err) showAuthFeedback(formatFirebaseAuthError(err));
});

onAuthStateChanged(state.auth, async (user) => {
  state.user = user || null;
  if (!user) {
    clearSessionWorkspace();
    el.app.hidden = true;
    el.authScreen.hidden = false;
    return;
  }

  renderUserProfile(user);
  el.authScreen.hidden = true;
  el.app.hidden = false;
  updateComposerState();
  await Promise.all([loadSettings(), loadChats()]);
  el.promptInput.focus();
});
