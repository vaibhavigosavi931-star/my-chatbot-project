import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, clear, and thoughtful general AI assistant. ' +
  'Answer accurately and concisely, use Markdown when formatting code or structured explanations, ' +
  'and be honest when you are unsure or do not know something.';

export const DEFAULT_FIREBASE_CONFIG = {
  apiKey: process.env.FIREBASE_API_KEY || 'AIzaSyCvfSm32stL_-fOPsqBwgK3Uly1q6wPk6E',
  authDomain: process.env.FIREBASE_AUTH_DOMAIN || 'chatboat-99e99.firebaseapp.com',
  projectId: process.env.FIREBASE_PROJECT_ID || 'chatboat-99e99',
  storageBucket: process.env.FIREBASE_STORAGE_BUCKET || 'chatboat-99e99.firebasestorage.app',
  messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '169600810648',
  appId: process.env.FIREBASE_APP_ID || '1:169600810648:web:35fb29cd3b680350bd5aed',
  measurementId: process.env.FIREBASE_MEASUREMENT_ID || 'G-TV9EX16RL3'
};

export const PROVIDER_DEFAULTS = {
  gemini: {
    model: 'gemini-3.1-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: [
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-flash-latest',
      'gemini-pro-latest'
    ]
  },
  openai: {
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1']
  },
  ollama: {
    model: 'llama3.2',
    baseUrl: 'http://localhost:11434',
    models: ['llama3.2', 'qwen2.5', 'mistral', 'gemma3']
  }
};

/**
 * Parse simple KEY=VALUE lines from a .env file without overwriting existing env vars.
 */
export function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env) || !process.env[key]) {
      process.env[key] = value;
    }
  }
}

export function maskKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export class ConfigStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.config = this.#load();
  }

  #defaultConfig() {
    const envGemini = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    const envOpenAI = process.env.OPENAI_API_KEY || '';
    const initialProvider = envGemini ? 'gemini' : envOpenAI ? 'openai' : 'gemini';

    return {
      provider: initialProvider,
      model: PROVIDER_DEFAULTS[initialProvider].model,
      baseUrl: PROVIDER_DEFAULTS[initialProvider].baseUrl,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      apiKeys: {
        gemini: envGemini,
        openai: envOpenAI
      },
      supabase: {
        url: (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
        key: (
          process.env.SUPABASE_SERVICE_ROLE_KEY ||
          process.env.SUPABASE_KEY ||
          process.env.SUPABASE_ANON_KEY ||
          ''
        ).trim()
      },
      useFirestore: process.env.FIREBASE_USE_FIRESTORE !== 'false'
    };
  }

  #load() {
    const defaults = this.#defaultConfig();
    if (!fs.existsSync(this.configPath)) {
      return defaults;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      const provider = PROVIDER_DEFAULTS[parsed.provider] ? parsed.provider : defaults.provider;
      return {
        provider,
        model: typeof parsed.model === 'string' && parsed.model.trim()
          ? parsed.model.trim()
          : PROVIDER_DEFAULTS[provider].model,
        baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
          ? parsed.baseUrl.trim().replace(/\/+$/, '')
          : PROVIDER_DEFAULTS[provider].baseUrl,
        systemPrompt: typeof parsed.systemPrompt === 'string'
          ? parsed.systemPrompt
          : defaults.systemPrompt,
        apiKeys: {
          gemini: parsed.apiKeys?.gemini || defaults.apiKeys.gemini,
          openai: parsed.apiKeys?.openai || defaults.apiKeys.openai
        },
        supabase: {
          url: (parsed.supabase?.url || defaults.supabase.url || '').trim().replace(/\/+$/, ''),
          key: (parsed.supabase?.key || defaults.supabase.key || '').trim()
        },
        useFirestore: typeof parsed.useFirestore === 'boolean' ? parsed.useFirestore : defaults.useFirestore
      };
    } catch {
      return defaults;
    }
  }

  #save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), 'utf8');
  }

  getRaw() {
    const provider = this.config.provider;
    const apiKey =
      provider === 'gemini'
        ? this.config.apiKeys.gemini
        : provider === 'openai'
          ? this.config.apiKeys.openai
          : '';
    return {
      provider,
      model: this.config.model,
      baseUrl: this.config.baseUrl,
      systemPrompt: this.config.systemPrompt,
      apiKey,
      supabaseUrl: this.config.supabase?.url || '',
      supabaseKey: this.config.supabase?.key || '',
      useFirestore: Boolean(this.config.useFirestore),
      firebaseConfig: DEFAULT_FIREBASE_CONFIG
    };
  }

  getPublic() {
    const raw = this.getRaw();
    const requiresKey = raw.provider !== 'ollama';
    const hasApiKey = requiresKey ? Boolean(raw.apiKey) : true;
    const supabaseActive = Boolean(raw.supabaseUrl && raw.supabaseKey);
    const storageMode = supabaseActive
      ? 'supabase'
      : raw.useFirestore
        ? 'firestore'
        : 'sqlite';
    return {
      provider: raw.provider,
      model: raw.model,
      baseUrl: raw.baseUrl,
      systemPrompt: raw.systemPrompt,
      requiresKey,
      hasApiKey,
      maskedKey: raw.apiKey ? maskKey(raw.apiKey) : '',
      keyMasks: {
        gemini: this.config.apiKeys.gemini ? maskKey(this.config.apiKeys.gemini) : '',
        openai: this.config.apiKeys.openai ? maskKey(this.config.apiKeys.openai) : ''
      },
      storageMode,
      useFirestore: raw.useFirestore,
      supabaseUrl: raw.supabaseUrl,
      hasSupabaseKey: Boolean(raw.supabaseKey),
      maskedSupabaseKey: raw.supabaseKey ? maskKey(raw.supabaseKey) : '',
      defaults: PROVIDER_DEFAULTS
    };
  }

  update(patch = {}) {
    const nextProvider = PROVIDER_DEFAULTS[patch.provider] ? patch.provider : this.config.provider;
    const providerChanged = nextProvider !== this.config.provider;
    this.config.provider = nextProvider;

    if (typeof patch.model === 'string' && patch.model.trim()) {
      this.config.model = patch.model.trim();
    } else if (providerChanged) {
      this.config.model = PROVIDER_DEFAULTS[nextProvider].model;
    }

    if (typeof patch.baseUrl === 'string' && patch.baseUrl.trim()) {
      this.config.baseUrl = patch.baseUrl.trim().replace(/\/+$/, '');
    } else if (providerChanged) {
      this.config.baseUrl = PROVIDER_DEFAULTS[nextProvider].baseUrl;
    }

    if (typeof patch.systemPrompt === 'string') {
      this.config.systemPrompt = patch.systemPrompt;
    }

    if (nextProvider === 'gemini' || nextProvider === 'openai') {
      if (patch.clearApiKey === true) {
        this.config.apiKeys[nextProvider] = '';
      } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
        this.config.apiKeys[nextProvider] = patch.apiKey.trim();
      }
    }

    if (!this.config.supabase) {
      this.config.supabase = { url: '', key: '' };
    }
    if (typeof patch.supabaseUrl === 'string') {
      this.config.supabase.url = patch.supabaseUrl.trim().replace(/\/+$/, '');
    }
    if (patch.clearSupabase === true) {
      this.config.supabase = { url: '', key: '' };
    } else if (typeof patch.supabaseKey === 'string' && patch.supabaseKey.trim()) {
      this.config.supabase.key = patch.supabaseKey.trim();
    }

    if (typeof patch.useFirestore === 'boolean') {
      this.config.useFirestore = patch.useFirestore;
    }

    this.#save();
    return this.getPublic();
  }
}
