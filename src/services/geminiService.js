// Schlanker Serverless-Proxy-Client für den Schüler-Übersetzer (/api/translate)

const CENTRAL_GEMINI_CONFIG_URL = 'https://appportalhbs.vercel.app/gemini-config.json';
const MODEL_CONFIG_CACHE_KEY = 'hbs_gemini_model_config_v1';
const CONFIG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const CONFIG_RETRY_COOLDOWN_MS = 60 * 1000;
const CONFIG_FETCH_TIMEOUT_MS = 2500;
const VALID_MODEL_ID_RE = /^gemini-[a-z0-9._-]+$/i;

const DEFAULT_TRUSTED_MODELS = [
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-flash-latest',
];

const DEFAULT_THINKING_NATIVE_PREFIXES = ['gemini-helium', 'gemini-4-'];

const DEFAULT_EXCLUDED_MODELS = [
  'gemini-1.0-pro',
  'gemini-1.5-flash',
  'gemini-1.5-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-2.0-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-3.5-flash',
  'gemini-3.7-flash',
  'gemini-3-flash-preview',
  'gemini-3-pro-preview',
  'gemini-3.1-flash-lite-preview',
  'gemini-3.1-pro-preview',
  'gemini-pro-latest',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-neon',
];

const DEFAULT_MODEL_CONFIG = {
  cascade: DEFAULT_TRUSTED_MODELS,
  thinkingNativePrefixes: DEFAULT_THINKING_NATIVE_PREFIXES,
  excluded: DEFAULT_EXCLUDED_MODELS,
};

let inMemoryConfig = null;
let inMemoryConfigFetchedAt = 0;
let lastConfigRefreshFailedAt = 0;
let inFlightConfigRefresh = null;

function sanitizeModelConfig(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cascade)) return null;

  const excludedSet = new Set(DEFAULT_EXCLUDED_MODELS.map((m) => m.toLowerCase()));
  if (Array.isArray(raw.excluded)) {
    for (const item of raw.excluded) {
      if (typeof item === 'string') {
        const clean = item.trim().toLowerCase();
        if (clean) excludedSet.add(clean);
      }
    }
  }

  const cascade = [];
  for (const item of raw.cascade) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!VALID_MODEL_ID_RE.test(clean) || excludedSet.has(clean.toLowerCase())) continue;
    if (!cascade.includes(clean)) cascade.push(clean);
  }
  if (cascade.length === 0) return null;

  const thinkingNativePrefixes = Array.isArray(raw.thinkingNativePrefixes)
    ? raw.thinkingNativePrefixes
        .filter((p) => typeof p === 'string' && VALID_MODEL_ID_RE.test(p.trim()))
        .map((p) => p.trim())
    : [];

  return {
    cascade,
    thinkingNativePrefixes:
      thinkingNativePrefixes.length > 0
        ? thinkingNativePrefixes
        : DEFAULT_THINKING_NATIVE_PREFIXES,
    excluded: Array.from(excludedSet),
  };
}

function readPersistedConfig() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(MODEL_CONFIG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const config = sanitizeModelConfig(parsed?.config);
    const fetchedAt = Number(parsed?.fetchedAt || 0);
    if (!config || !Number.isFinite(fetchedAt)) return null;
    return { config, fetchedAt };
  } catch {
    return null;
  }
}

async function refreshModelConfig(force = false) {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return inMemoryConfig || DEFAULT_MODEL_CONFIG;
  }

  const now = Date.now();
  if (!force && inMemoryConfig && now - inMemoryConfigFetchedAt < CONFIG_CACHE_TTL_MS) {
    return inMemoryConfig;
  }
  if (!force && now - lastConfigRefreshFailedAt < CONFIG_RETRY_COOLDOWN_MS) {
    return inMemoryConfig || readPersistedConfig()?.config || DEFAULT_MODEL_CONFIG;
  }
  if (inFlightConfigRefresh) {
    return inFlightConfigRefresh;
  }

  inFlightConfigRefresh = (async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(CENTRAL_GEMINI_CONFIG_URL, {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-cache',
        headers: { Accept: 'application/json' },
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        const json = await res.json().catch(() => null);
        const sanitized = sanitizeModelConfig(json);
        if (sanitized) {
          const fetchedAt = Date.now();
          inMemoryConfig = sanitized;
          inMemoryConfigFetchedAt = fetchedAt;
          lastConfigRefreshFailedAt = 0;
          try {
            localStorage.setItem(
              MODEL_CONFIG_CACHE_KEY,
              JSON.stringify({ config: sanitized, fetchedAt })
            );
          } catch {
            // ignore quota/storage errors
          }
          return sanitized;
        }
      }
    } catch {
      clearTimeout(timeoutId);
    } finally {
      inFlightConfigRefresh = null;
    }

    lastConfigRefreshFailedAt = Date.now();
    return inMemoryConfig || readPersistedConfig()?.config || DEFAULT_MODEL_CONFIG;
  })();

  return inFlightConfigRefresh;
}

function getModelConfig() {
  const now = Date.now();
  if (inMemoryConfig) {
    if (now - inMemoryConfigFetchedAt >= CONFIG_CACHE_TTL_MS) {
      void refreshModelConfig();
    }
    return inMemoryConfig;
  }

  const persisted = readPersistedConfig();
  if (persisted) {
    inMemoryConfig = persisted.config;
    inMemoryConfigFetchedAt = persisted.fetchedAt;
    if (now - persisted.fetchedAt >= CONFIG_CACHE_TTL_MS) {
      void refreshModelConfig();
    }
    return persisted.config;
  }

  void refreshModelConfig();
  return DEFAULT_MODEL_CONFIG;
}

export async function discoverBestModel() {
  const config = getModelConfig();
  return { model: config.cascade[0] || DEFAULT_TRUSTED_MODELS[0], version: 'v1beta' };
}

export const geminiService = {
  async translate({ text, sourceLang, targetLang, simplified = false }) {
    const config = getModelConfig();
    const res = await fetch('/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: String(text || '').trim(),
        sourceLang,
        targetLang,
        simplified,
      }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData?.error || `Serverfehler (${res.status})`);
    }

    const data = await res.json();
    return {
      translation: data.translation || '',
      phonetic: data.phonetic || '',
      pedagogicalTip: data.learningTip || '',
      modelUsed: data.model || config.cascade[0] || DEFAULT_TRUSTED_MODELS[0],
    };
  },
};
