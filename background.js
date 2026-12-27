/**
 * Background Script for Local LLM Translator
 * Handles LLM API calls, settings storage, and message routing
 */

// Use browser API with chrome fallback
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

// Import languages (for Service Worker context)
if (typeof importScripts === 'function') {
    importScripts('languages.js', 'cache.js');
}

// ============================================================================
// Settings & Constants
// ============================================================================

const DEFAULT_SETTINGS = {
    provider: 'auto', // 'auto', 'ollama', 'lmstudio'
    ollamaUrl: 'http://localhost:11434',
    lmstudioUrl: 'http://localhost:1234',
    // Optional bearer tokens, sent as "Authorization: Bearer <key>" on every
    // request to the respective server. One key per provider, so a token for
    // one server is never sent to another. Leave blank for servers that need
    // no auth (most Ollama / LM Studio setups); required by authenticated
    // servers like Unsloth's OpenAI-compatible endpoint.
    ollamaApiKey: '',
    lmstudioApiKey: '',
    selectedModel: '',
    targetLanguage: 'en',
    sourceLanguage: 'auto', // 'auto' = detect from page, or specific code
    maxTokensPerBatch: 2000,
    maxItemsPerBatch: 8,
    maxConcurrentRequests: 4, // 1-32 parallel requests (LMStudio 0.4.0+ supports parallelism)
    // Per-format prompt overrides: { [format]: { system, user } }. A format with
    // no entry here falls back to its built-in PROMPT_TEMPLATES text. There's no
    // 'auto' entry — auto resolves to a concrete format first, and that format's
    // (possibly overridden) prompt is what's actually used.
    customPrompts: {},
    requestFormat: 'auto', // 'auto' (detect from model), 'default', 'translategemma', 'hunyuan', 'simple', 'custom'
    // Reasoning effort for thinking models: 'none' | 'low' | 'medium' | 'high'.
    // 'none' by default — reasoning models otherwise burn thousands of hidden
    // reasoning tokens before every translation, at massive speed cost.
    reasoningEffort: 'none',
    temperature: 0.3,
    useStructuredOutput: true,
    maxOutputRetries: 2,    // Extra attempts when the model returns malformed/missing translations
    plainTextFallback: true, // After JSON retries fail, translate the failed items one-by-one as plain text
    showGlow: false,
    numCtx: 0,          // Ollama context window size (0 = model default)
    // Translation cache: 'persistent' (kept across browser sessions), 'session'
    // (kept until the browser is closed, then wiped), or 'off'. Off by default.
    cacheMode: 'off',
    debug: false,       // Enable verbose logging
    floatingButton: false, // Show floating translate button on text selection (requires <all_urls> permission)
    useGlossary: false,  // Off by default; when on, injects matching glossary terms into the prompt for consistent proper-noun translation
    // Translate a page as soon as it loads when it declares a language other
    // than the target one (requires <all_urls> permission). Off by default:
    // every page load costs real inference time on the user's own machine.
    autoTranslatePages: false,
    autoTranslateNeverLanguages: [], // language codes to leave alone
    autoTranslateNeverSites: []      // hostnames to leave alone (subdomains included)
};

let debugEnabled = false;
function debugLog(...args) { if (debugEnabled) console.log(...args); }
function debugWarn(...args) { if (debugEnabled) console.warn(...args); }

const PROMPT_TEMPLATES = {
    default: {
        system: `You are a professional translator. Translate the given texts to {{targetLanguage}}. 
Respond ONLY with a JSON object in this exact format:
{"translations": [{"id": 0, "text": "translated text"}, {"id": 1, "text": "another translation"}]}
Maintain the original meaning, tone, and formatting. Do not add explanations.`,
        user: `Translate the following texts to {{targetLanguage}}:\n{{texts}}`
    },
    translategemma: {
        // TranslateGemma EXACT format - do not modify
        system: '',
        user: `You are a professional {{sourceLang}} ({{sourceCode}}) to {{targetLang}} ({{targetCode}}) translator. Your goal is to accurately convey the meaning and nuances of the original {{sourceLang}} text while adhering to {{targetLang}} grammar, vocabulary, and cultural sensitivities.
Produce only the {{targetLang}} translation, without any additional explanations or commentary. Please translate the following {{sourceLang}} text into {{targetLang}}:


{{texts}}`
    },
    simple: {
        system: `You are a translator. Translate to {{targetLanguage}}. Output JSON only:
{"translations": [{"id": N, "text": "translation"}]}`,
        user: `Translate to {{targetLanguage}}:\n{{texts}}`
    },
    hunyuan: {
        system: '',
        user: `Translate the following segment into {{targetLanguage}}, without additional explanation.\n{{texts}}`
    }
};

// Cache for models to avoid repeated API calls during translation
let cachedModels = null;
let modelsCacheTime = 0;
let modelsCacheKey = null;
const modelRequests = new Map();
const MODEL_CACHE_TTL = 60000; // 60 seconds

// Timeouts for server reachability probes and model listing. Local servers
// either answer in milliseconds or refuse the connection instantly, so a short
// timeout fails fast. Remote servers (e.g. Unsloth's OpenAI-compatible
// endpoint) can cold-start in well over the old 2s/5s limits, which made the
// popup time out and warn on first open — those get a generous budget instead.
const PROBE_TIMEOUT_LOCAL = 2000;
const PROBE_TIMEOUT_REMOTE = 8000;
const MODEL_LIST_TIMEOUT_LOCAL = 5000;
const MODEL_LIST_TIMEOUT_REMOTE = 30000;

// Last-known-good model list, persisted across worker restarts and browser
// sessions. On first open the popup can render this immediately instead of
// staring at "Loading models..." while a cold remote endpoint warms up.
const LAST_KNOWN_MODELS_KEY = 'lastKnownModels';

let cachedSettings = null;
let settingsLoadPromise = null;

// ============================================================================
// Settings Management
// ============================================================================

function loadSettings() {
    if (!settingsLoadPromise) {
        settingsLoadPromise = readSettings().finally(() => { settingsLoadPromise = null; });
    }
    return settingsLoadPromise;
}

async function readSettings() {
    try {
        const result = await browserAPI.storage.local.get('settings');
        cachedSettings = { ...DEFAULT_SETTINGS, ...result.settings };
        debugEnabled = !!cachedSettings.debug;
        return cachedSettings;
    } catch (e) {
        console.error('Failed to load settings:', e);
        cachedSettings = { ...DEFAULT_SETTINGS };
        return cachedSettings;
    }
}

async function saveSettings(settings, expectedSettings = null) {
    await getSettings();
    if (expectedSettings && cachedSettings !== expectedSettings) return cachedSettings;
    // Merge defaults < cached < new so fields unknown to the caller are preserved
    cachedSettings = { ...DEFAULT_SETTINGS, ...cachedSettings, ...settings };
    debugEnabled = !!cachedSettings.debug;
    await browserAPI.storage.local.set({ settings: cachedSettings });
    return cachedSettings;
}

async function getSettings() {
    if (settingsLoadPromise) return settingsLoadPromise;
    if (!cachedSettings) {
        return loadSettings();
    }
    return cachedSettings;
}

// ============================================================================
// Content script auto-injection
//
// Most of the extension works by injecting content.js on demand when the user
// asks for a translation. Two features instead need it present on every page
// before the user does anything: the floating selection button, and
// auto-translate. Registration is therefore keyed off the union of the two --
// turning one off must not pull the script out from under the other.
// ============================================================================

const CONTENT_SCRIPT_ID = 'llm-translator-content';

function needsContentScript(settings) {
    return !!(settings && (settings.floatingButton || settings.autoTranslatePages));
}

async function syncContentScriptRegistration() {
    const settings = await getSettings();
    if (needsContentScript(settings)) {
        try {
            await browserAPI.scripting.registerContentScripts([{
                id: CONTENT_SCRIPT_ID,
                matches: ['http://*/*', 'https://*/*'],
                js: ['content.js'],
                runAt: 'document_idle'
            }]);
        } catch (e) {
            // Already registered — not an error
        }
        return true;
    }

    try {
        await browserAPI.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    } catch (e) {
        // Not registered — not an error
    }
    return false;
}

// ============================================================================
// Glossary
// User-supplied proper-noun dictionary. Only terms that actually appear in the
// batch being translated are injected into the prompt, so the dictionary itself
// can be large (tens of thousands of entries) without bloating requests.
//
// Stored in storage.local under 'glossary' as an array of [source, target]
// pairs. An empty/identical target means "keep as-is" (do not translate).
// Matching is case-sensitive and Latin word-boundary aware (proper nouns); an
// Aho-Corasick automaton is built lazily so a batch is scanned in one pass.
// ============================================================================

const GLOSSARY_KEY = 'glossary';
const GLOSSARY_META_KEY = 'glossaryMeta';  // { name, loadedAt } of the loaded TSV, for the options UI
const GLOSSARY_MAX_HITS = 40;   // cap terms injected per batch to keep prompts small
const GLOSSARY_PREVIEW_MAX = 200; // rows sent to the options page for the preview list

let glossaryEntries = null;     // Array<[source, target]>, lazily loaded
let glossaryAutomaton = null;   // built Aho-Corasick root, or null
let glossaryExactIndex = null;  // Map<source, target> for whole-segment lookups
let glossaryTargetLang = '';    // '#target: xx' TSV directive; '' = apply to any target
let glossarySig = null;         // content hash folded into the cache key (see promptSig)

async function loadGlossary() {
    if (glossaryEntries) return glossaryEntries;
    try {
        const result = await browserAPI.storage.local.get([GLOSSARY_KEY, GLOSSARY_META_KEY]);
        const entries = result[GLOSSARY_KEY];
        glossaryEntries = Array.isArray(entries) ? entries : [];
        glossaryTargetLang = (result[GLOSSARY_META_KEY] && result[GLOSSARY_META_KEY].target) || '';
    } catch (e) {
        console.error('Failed to load glossary:', e);
        glossaryEntries = [];
        glossaryTargetLang = '';
    }
    glossaryAutomaton = null;
    glossaryExactIndex = null;
    glossarySig = null;
    return glossaryEntries;
}

// Reset in-memory glossary so the next translate reloads it. Called after the
// user replaces or clears the dictionary.
function invalidateGlossary() {
    glossaryEntries = null;
    glossaryAutomaton = null;
    glossaryExactIndex = null;
    glossaryTargetLang = '';
    glossarySig = null;
}

// A glossary maps source terms to ONE target language. When the TSV declares it
// (via a `#target: xx` line), only apply the glossary when translating into that
// language — otherwise a Japanese dictionary would inject Japanese into a
// Spanish translation. Undeclared glossaries apply to every target (legacy).
function glossaryAppliesTo(targetLanguage) {
    if (!glossaryTargetLang) return true;
    const base = (targetLanguage || '').split('-')[0].toLowerCase();
    return glossaryTargetLang === base;
}

// Compact token identifying the active glossary for the translation cache key:
// '' when the glossary is off/empty/inapplicable (so keys match the no-glossary
// ones), else a hash of its entries. This keeps cached output honest when the
// user toggles "Use glossary" or switches target language — without it, text
// translated with glossary hints would be served from cache after disabling it.
async function getGlossarySignature(settings, targetLanguage) {
    if (settings.useGlossary === false) return '';
    const entries = await loadGlossary();
    if (!entries.length || !glossaryAppliesTo(targetLanguage)) return '';
    if (glossarySig === null) glossarySig = hashString(JSON.stringify(entries));
    return glossarySig;
}

// Map of source => target for whole-segment lookups. A segment that consists
// entirely of a glossary term (e.g. the nav heading "About") is translated
// deterministically from this map instead of being sent to the model — prompt
// hints only nudge the model, and short context-free labels are exactly where
// small models produce broken output. An empty target means "keep as-is", same
// as the prompt-hint path. Returns null when the glossary is off or empty.
async function getGlossaryExactIndex(settings, targetLanguage) {
    if (settings.useGlossary === false) return null;
    const entries = await loadGlossary();
    if (!entries.length || !glossaryAppliesTo(targetLanguage)) return null;
    if (!glossaryExactIndex) {
        glossaryExactIndex = new Map();
        for (const entry of entries) {
            const src = entry && entry[0];
            if (!src) continue;
            const tgt = entry[1];
            glossaryExactIndex.set(src, (tgt === undefined || tgt === '') ? src : tgt);
        }
    }
    return glossaryExactIndex;
}

function isWordChar(c) {
    return c !== '' && c !== undefined && /[\p{L}\p{N}_]/u.test(c);
}

// Build an Aho-Corasick automaton over the source strings (case-sensitive,
// UTF-16 unit granularity — fine for Latin proper nouns).
function buildGlossaryAutomaton(entries) {
    const root = { next: new Map(), fail: null, out: [] };
    for (let i = 0; i < entries.length; i++) {
        const pat = entries[i] && entries[i][0];
        if (!pat) continue;
        let node = root;
        for (let j = 0; j < pat.length; j++) {
            const ch = pat[j];
            let child = node.next.get(ch);
            if (!child) { child = { next: new Map(), fail: null, out: [] }; node.next.set(ch, child); }
            node = child;
        }
        node.out.push(i);
    }
    const queue = [];
    for (const child of root.next.values()) { child.fail = root; queue.push(child); }
    while (queue.length) {
        const node = queue.shift();
        for (const [ch, child] of node.next) {
            let f = node.fail;
            while (f && !f.next.has(ch)) f = f.fail;
            child.fail = (f && f.next.get(ch)) || root;
            if (child.fail.out.length) child.out = child.out.concat(child.fail.out);
            queue.push(child);
        }
    }
    return root;
}

// Find glossary entries that occur in `text`. Returns an array of entry indices,
// deduped, in first-seen order, capped at GLOSSARY_MAX_HITS. A Latin match is
// rejected when it sits inside a larger word (e.g. "Container" in "Containers").
function scanGlossary(root, entries, text) {
    const seen = new Set();
    const order = [];
    let node = root;
    for (let i = 0; i < text.length && order.length < GLOSSARY_MAX_HITS; i++) {
        const ch = text[i];
        while (node !== root && !node.next.has(ch)) node = node.fail;
        node = node.next.get(ch) || root;
        if (!node.out.length) continue;
        for (const idx of node.out) {
            if (seen.has(idx)) continue;
            const pat = entries[idx][0];
            const end = i + 1;
            const start = end - pat.length;
            const before = start > 0 ? text[start - 1] : '';
            const after = end < text.length ? text[end] : '';
            const cutStart = isWordChar(before) && isWordChar(pat[0]);
            const cutEnd = isWordChar(after) && isWordChar(pat[pat.length - 1]);
            if (cutStart || cutEnd) continue;
            seen.add(idx);
            order.push(idx);
            if (order.length >= GLOSSARY_MAX_HITS) break;
        }
    }
    return order;
}

// Build the glossary instruction block for the terms found in `text`. Returns ''
// when the glossary is empty or nothing matches, so prompts are unchanged.
async function buildGlossaryBlock(settings, text, targetLanguage) {
    if (settings.useGlossary === false) return '';
    const entries = await loadGlossary();
    if (!entries.length || !glossaryAppliesTo(targetLanguage)) return '';
    if (!glossaryAutomaton) glossaryAutomaton = buildGlossaryAutomaton(entries);
    const hits = scanGlossary(glossaryAutomaton, entries, text);
    if (!hits.length) return '';
    const lines = hits.map(idx => {
        const [src, tgt] = entries[idx];
        const target = (tgt === undefined || tgt === '') ? src : tgt;
        return `- "${src}" => "${target}"`;
    });
    return `[Glossary] Use these exact translations for the listed terms. Keep them consistent and do not alter them:\n${lines.join('\n')}`;
}

// ============================================================================
// Provider Detection & Model Listing
// ============================================================================

// Normalize a user-entered server URL into a bare base (scheme://host:port):
// trims whitespace and drops trailing slashes and a trailing /v1. Users of
// OpenAI-compatible servers (llama.cpp, vLLM) habitually paste the base URL as
// ".../v1" because that's what OpenAI clients expect, but we append the full
// /v1/... path ourselves. LM Studio's router tolerates the resulting
// /v1/v1/... and //v1/... paths; llama.cpp and vLLM route strictly and 404,
// which made those servers look unsupported (issue #4).
//
// Also rewrites a bare "localhost" host to 127.0.0.1. Ollama's default bind
// is IPv4-only, but on systems where /etc/hosts lists "::1 localhost",
// Firefox resolves "localhost" via IPv6 first and gets a hard connection
// refusal instead of falling back to IPv4 - CORS logic never even runs.
function normalizeServerUrl(rawUrl) {
    let url = (rawUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
    try {
        const parsed = new URL(url);
        if (parsed.hostname === 'localhost') {
            parsed.hostname = '127.0.0.1';
            url = parsed.toString().replace(/\/+$/, '');
        }
    } catch (_) {
        // Malformed input; leave as-is so the caller's fetch surfaces the real error.
    }
    return url;
}

// True for loopback URLs (local Ollama / LM Studio). Everything else is
// treated as remote and gets longer network timeouts — see the PROBE_/
// MODEL_LIST_TIMEOUT_ constants above.
function isLocalServerUrl(rawUrl) {
    try {
        const hostname = new URL(normalizeServerUrl(rawUrl)).hostname;
        return hostname === 'localhost' || hostname === '127.0.0.1'
            || hostname === '::1' || hostname === '[::1]';
    } catch (_) {
        return false;
    }
}

// Bearer auth for servers that require an API key (e.g. Unsloth's
// OpenAI-compatible endpoint, which 401s every request without one). Each
// provider keeps its own key so a token for one server is never sent to
// another. Returns {} when no key is configured, leaving requests unchanged.
function authHeaders(settings, provider) {
    const key = provider === 'ollama' ? (settings.ollamaApiKey || '') : (settings.lmstudioApiKey || '');
    return key ? { 'Authorization': `Bearer ${key}` } : {};
}

async function probeProvider(url, originProbeUrl, headers = {}) {
    // Remote endpoints (Unsloth & friends) may take seconds to cold-start;
    // probing them with the 2s local budget reported "No providers found"
    // while the server was merely slow.
    const probeTimeout = isLocalServerUrl(url) ? PROBE_TIMEOUT_LOCAL : PROBE_TIMEOUT_REMOTE;
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), probeTimeout);
        const response = await fetch(url, {
            method: 'GET',
            signal: controller.signal,
            headers
        });
        clearTimeout(timeout);
        // A 401 means the server is running but wants a (different) API key —
        // not "unreachable" and not CORS-blocked. Surface it as needsAuth so
        // the UI can point at the API key setting instead of the CORS banner.
        if (response.status === 401) {
            return { ok: false, blocked: false, needsAuth: true };
        }
        if (response.ok && originProbeUrl) {
            // A GET sent by an extension carries no Origin header, so a server-side
            // origin check (e.g. Ollama without OLLAMA_ORIGINS) lets the probe
            // through even though it will reject the POST translation requests.
            // Send a cheap POST, which always carries an Origin header, and treat
            // a 403 as "running but blocking the extension".
            try {
                const controller3 = new AbortController();
                const timeout3 = setTimeout(() => controller3.abort(), probeTimeout);
                const originResponse = await fetch(originProbeUrl, {
                    method: 'POST',
                    body: '{}',
                    signal: controller3.signal,
                    headers
                });
                clearTimeout(timeout3);
                if (originResponse.status === 403) {
                    return { ok: false, blocked: true };
                }
            } catch (_) {
                // Origin probe failed for another reason; keep the GET verdict.
            }
        }
        return { ok: response.ok, blocked: false };
    } catch (e) {
        // Normal fetch failed — could be server not running, or CORS blocking the response.
        // Try a no-cors fetch: it gives an opaque response (can't read status/body) but
        // will not throw if the server is reachable, only if it is truly unreachable.
        try {
            const controller2 = new AbortController();
            const timeout2 = setTimeout(() => controller2.abort(), probeTimeout);
            await fetch(url, {
                method: 'GET',
                mode: 'no-cors',
                signal: controller2.signal
            });
            clearTimeout(timeout2);
            return { ok: false, blocked: true };
        } catch (_) {
            return { ok: false, blocked: false };
        }
    }
}

async function detectProviders(settings) {
    const ollamaUrl = normalizeServerUrl(settings.ollamaUrl);
    const lmstudioUrl = normalizeServerUrl(settings.lmstudioUrl);
    const provider = settings.provider || 'auto';
    // Probe both providers in parallel, skipping any provider the user has
    // explicitly not selected, so one slow/absent server doesn't delay the other.
    const skipped = { ok: false, blocked: false };
    const [ollama, lmstudio] = await Promise.all([
        (provider === 'ollama' || provider === 'auto') ? probeProvider(`${ollamaUrl}/api/tags`, `${ollamaUrl}/api/show`, authHeaders(settings, 'ollama')) : skipped,
        (provider === 'lmstudio' || provider === 'auto') ? probeProvider(`${lmstudioUrl}/v1/models`, null, authHeaders(settings, 'lmstudio')) : skipped
    ]);

    return {
        ollama: ollama.ok,
        ollama_blocked: ollama.blocked,
        ollama_needs_auth: !!ollama.needsAuth,
        lmstudio: lmstudio.ok,
        lmstudio_blocked: lmstudio.blocked,
        lmstudio_needs_auth: !!lmstudio.needsAuth
    };
}

async function listOllamaModels(url, headers = {}) {
    url = normalizeServerUrl(url);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(),
        isLocalServerUrl(url) ? MODEL_LIST_TIMEOUT_LOCAL : MODEL_LIST_TIMEOUT_REMOTE);
    try {
        const response = await fetch(`${url}/api/tags`, { signal: controller.signal, headers });
        if (!response.ok) throw new Error('Failed to fetch Ollama models');
        const data = await response.json();
        return (data.models || []).map(m => ({ id: m.name, name: m.name, provider: 'ollama' }));
    } catch (e) {
        if (e.name === 'AbortError') throw new Error('Ollama model listing timed out');
        throw e;
    } finally {
        clearTimeout(timeoutId);
    }
}

async function listLMStudioModels(url, headers = {}) {
    url = normalizeServerUrl(url);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(),
        isLocalServerUrl(url) ? MODEL_LIST_TIMEOUT_LOCAL : MODEL_LIST_TIMEOUT_REMOTE);
    try {
        const response = await fetch(`${url}/v1/models`, { signal: controller.signal, headers });
        if (response.status === 401) {
            throw new Error('Server returned 401 Unauthorized. Set this server\'s API key under its URL in the extension settings.');
        }
        if (!response.ok) throw new Error('Failed to fetch LMStudio models');
        const data = await response.json();
        return (data.data || []).map(m => ({ id: m.id, name: m.id, provider: 'lmstudio' }));
    } catch (e) {
        if (e.name === 'AbortError') throw new Error('LMStudio model listing timed out');
        throw e;
    } finally {
        clearTimeout(timeoutId);
    }
}

// Last-known-good model list, remembered per provider + server so a list from
// one server is never shown for another.
async function persistModels(key, models) {
    try {
        await browserAPI.storage.local.set({
            [LAST_KNOWN_MODELS_KEY]: { key, models, time: Date.now() }
        });
    } catch (e) {
        // Persistence is a nice-to-have; never fail the listing over it.
    }
}

async function getPersistedModels(key) {
    try {
        const result = await browserAPI.storage.local.get(LAST_KNOWN_MODELS_KEY);
        const entry = result[LAST_KNOWN_MODELS_KEY];
        if (entry && entry.key === key && Array.isArray(entry.models) && entry.models.length > 0) return entry.models;
    } catch (e) { /* no persisted list available */ }
    return null;
}

// Returns { models, stale?, degraded? }:
//  - stale: the models came from the persisted last-known-good list; a fresh
//    fetch is already in flight and a follow-up LIST_MODELS (useCache=true,
//    no staleOk) will join it and return the up-to-date list.
//  - degraded: the fetch completed but every provider errored (auto mode), so
//    an empty model list here means "unreachable", not "no models".
// Lists are cached and coalesced per provider + server URLs.
async function listModels(settings, useCache = true, opts = {}) {
    const key = JSON.stringify([settings.provider, normalizeServerUrl(settings.ollamaUrl), normalizeServerUrl(settings.lmstudioUrl)]);
    // Return cached models if available and not expired
    if (useCache && key === modelsCacheKey && cachedModels && (Date.now() - modelsCacheTime < MODEL_CACHE_TTL)) {
        return { models: cachedModels, degraded: false };
    }

    // Kick off (or join) a single in-flight refresh for this server so
    // concurrent callers don't stack network round trips.
    let request = modelRequests.get(key);
    if (!request) {
        request = fetchModels(settings).then(async result => {
            // Don't cache "nothing answered", so fixing the server or its API
            // key takes effect on the next open instead of after the TTL.
            if (!result.allFailed) {
                cachedModels = result.models;
                modelsCacheKey = key;
                modelsCacheTime = Date.now();
            }
            // Only persist non-empty results: an all-providers-down failure
            // must not wipe the last-known-good fallback.
            if (result.models.length > 0) await persistModels(key, result.models);
            return result;
        }).finally(() => modelRequests.delete(key));
        request.catch(() => { /* surfaced to whoever awaits it */ });
        modelRequests.set(key, request);
    }

    // Instant first paint: hand back the last-known-good list while the fresh
    // fetch is still warming up.
    if (opts.staleOk) {
        const persisted = await getPersistedModels(key);
        if (persisted) return { models: persisted, stale: true, degraded: false };
    }

    const result = await request;
    return { models: result.models, degraded: result.allFailed };
}

// Query both providers in parallel. Returns { models, allFailed }: allFailed
// is true only in 'auto' mode when every queried provider errored, which lets
// callers tell "server answered: zero models" apart from "nothing answered".
async function fetchModels(settings) {
    const models = [];
    const provider = settings.provider;

    const [lmstudioResult, ollamaResult] = await Promise.allSettled([
        (provider === 'lmstudio' || provider === 'auto')
            ? listLMStudioModels(settings.lmstudioUrl, authHeaders(settings, 'lmstudio')) : Promise.resolve([]),
        (provider === 'ollama' || provider === 'auto')
            ? listOllamaModels(settings.ollamaUrl, authHeaders(settings, 'ollama')) : Promise.resolve([])
    ]);
    if (lmstudioResult.status === 'fulfilled') models.push(...lmstudioResult.value);
    else if (provider === 'lmstudio') throw lmstudioResult.reason;
    if (ollamaResult.status === 'fulfilled') models.push(...ollamaResult.value);
    else if (provider === 'ollama') throw ollamaResult.reason;

    const allFailed = provider === 'auto'
        && lmstudioResult.status === 'rejected'
        && ollamaResult.status === 'rejected';
    return { models, allFailed };
}

// ============================================================================
// Translation Logic
// ============================================================================

function formatTextsForPrompt(textItems) {
    return textItems.map(item => `[${item.id}]: ${item.text}`).join('\n');
}

function buildPrompt(template, vars) {
    let result = template;
    for (const [key, value] of Object.entries(vars)) {
        result = result.replace(new RegExp(`{{${key}}}`, 'g'), value);
    }
    return result;
}

// A small allowlist of inline HTML tags that occasionally leak from models.
// We only strip these — arbitrary "<...>" is left alone so legitimate text like
// "a < b" or "<3" is never mangled.
const LEAKED_HTML_TAG = /<\/?(?:div|span|p|br|b|i|em|strong|ul|ol|li|a|h[1-6])\b[^>]*>/gi;

// Clean translation text - remove ID prefixes and HTML garbage that LLM might include
function cleanTranslationText(text) {
    if (!text) return text;
    // Remove patterns like "[99]: ", "[99]:", "99: ", "99:" at start of text
    let cleaned = text.replace(/^\[?\d+\]?:\s*/g, '');
    // Remove only known HTML tags that occasionally leak through
    cleaned = cleaned.replace(LEAKED_HTML_TAG, '');
    // Normalize multiple spaces to single space (but preserve leading/trailing)
    cleaned = cleaned.replace(/  +/g, ' ');
    // Don't trim - let content.js handle whitespace preservation from original
    return cleaned;
}

// Heuristic: does this string look like leaked structure (JSON/markup) rather
// than an actual translation? Used to reject garbage so the page keeps its
// original text instead of being broken. Be conservative to avoid false positives.
function isSuspiciousTranslation(text) {
    if (text === null || text === undefined) return true;
    const t = String(text).trim();
    if (!t) return true;
    // Must contain at least one letter — pure punctuation/braces is garbage.
    if (!/\p{L}/u.test(t)) return true;
    // Leaked JSON keys from our own schema.
    if (/["']?(?:translations|id|text)["']?\s*:/.test(t)) return true;
    // Wrapped in a JSON object/array container with a quote or colon inside.
    if (/^[\[{][\s\S]*[\]}]$/.test(t) && /["':]/.test(t)) return true;
    // Markdown code fence.
    if (t.includes('```')) return true;
    return false;
}

// Extract the first balanced {...} object from a string, respecting strings and
// escapes. More reliable than a greedy regex when the model adds prose around it.
function extractJsonObject(text) {
    const start = text.indexOf('{');
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
        } else if (ch === '"') {
            inString = true;
        } else if (ch === '{') {
            depth++;
        } else if (ch === '}') {
            depth--;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    return null; // Unbalanced (e.g. truncated) — let the caller fall back.
}

function parseTranslationResponse(response, originalItems, finishReason) {
    const expectedCount = originalItems.length;
    let translations = [];

    try {
        // Clean up markdown code blocks if present
        let cleanResponse = response
            .replace(/^```json\s*/m, '')
            .replace(/^```\s*/m, '')
            .replace(/\s*```$/m, '')
            .trim();

        // Try to parse as JSON first
        const parsed = JSON.parse(cleanResponse);
        if (parsed.translations && Array.isArray(parsed.translations)) {
            translations = parsed.translations;
        } else if (Array.isArray(parsed)) {
            translations = parsed;
        }
    } catch (e) {
        // Try to extract a balanced JSON object embedded in surrounding prose
        const jsonStr = extractJsonObject(response);
        if (jsonStr) {
            try {
                const parsed = JSON.parse(jsonStr);
                if (parsed.translations && Array.isArray(parsed.translations)) {
                    translations = parsed.translations;
                } else if (Array.isArray(parsed)) {
                    translations = parsed;
                }
            } catch (e2) {
                // Fall through to line-by-line parsing
            }
        }
    }

    // If JSON parsing worked, check if we need to remap IDs
    if (translations.length > 0) {
        // Clean up translations - remove any ID prefixes from the text
        translations = translations.map(t => ({
            ...t,
            text: cleanTranslationText(t.text)
        }));

        // Check if LLM returned sequential IDs (0, 1, 2...) instead of our IDs
        const llmIds = translations.map(t => t.id);
        const ourIds = originalItems.map(t => t.id);
        const llmUsedSequential = llmIds.every((id, i) => id === i);
        const idsMismatch = !llmIds.some(id => ourIds.includes(id));

        if (llmUsedSequential || idsMismatch) {
            // console.log('[Background] LLM used sequential IDs, remapping to original IDs');
            // Map sequential LLM IDs to our original IDs
            translations = translations.map((t, index) => ({
                id: originalItems[index]?.id ?? t.id,
                text: t.text,
                error: t.error
            }));
        }

        return translations;
    }

    // Single item: the entire response is one translation (preserve newlines)
    if (expectedCount === 1) {
        let text = response.trim().replace(/^\[?\d+\]?:\s*/, '');
        return [{ id: originalItems[0].id, text: cleanTranslationText(text) }];
    }

    // Fallback: parse by [id]: markers, grouping continuation lines per segment
    const idMarkerRegex = /^\[?(\d+)\]?:\s*(.*)$/;
    const segments = [];
    let current = null;

    for (const line of response.split('\n')) {
        const match = line.match(idMarkerRegex);
        if (match) {
            if (current) segments.push(current);
            current = { id: parseInt(match[1]), text: match[2] };
        } else if (current) {
            current.text += '\n' + line;
        }
    }
    if (current) segments.push(current);

    // When the server tells us it cut generation off mid-output, the last segment
    // in the response was being written the instant that happened — it may be a
    // half-formed sentence ("Los precios pue"), not a usable translation. Drop it
    // so it's treated as missing and cleanly retried, instead of risking a mangled
    // translation landing on the page. Every earlier segment finished before the
    // cutoff and is unaffected.
    if (finishReason === 'length' && segments.length > 0) {
        const cut = segments.pop();
        debugWarn(`[Background] response was cut off by the output length limit — `
            + `discarding the in-progress last segment (id ${cut.id}) instead of trusting a possibly-truncated translation`);
        if (segments.length === 0) {
            // The one segment we had was the one being cut — nothing usable left.
            // Bail out here rather than falling through to the last-resort parser
            // below, which would re-read the same truncated raw response.
            return [];
        }
    }

    if (segments.length > 0) {
        // Every batch sends the model 0-indexed sequential labels (see requestBatch),
        // so a clean truncation (model stops after item k of N) and a
        // dropped-and-renumbered middle item both produce the same shape: an
        // unbroken run 0..k-1 shorter than expected. finishReason (from the API's
        // finish_reason/done_reason) resolves the ambiguity when it's available:
        // 'length' means the model was cut off mid-output and whatever it emitted
        // up to that point is exactly what it intended — safe to trust. Anything
        // else (usually 'stop', or unknown on servers that don't report it) means
        // the model believed it was done despite the shortfall, which is the more
        // suspicious shape. Either way we trust the prefix and retry only the
        // missing tail — rejecting the whole batch here previously forced every
        // truncated response through the slow per-item fallback, which in practice
        // was most responses. Only reject outright on unambiguous corruption: a
        // label outside our range, or a repeated label.
        const ids = segments.map(s => s.id);
        const ourIds = new Set(originalItems.map(item => item.id));
        const allOurs = ids.every(id => ourIds.has(id));
        const unique = new Set(ids).size === ids.length;
        if (!allOurs || !unique) {
            debugWarn(`[Background] expected ${expectedCount} items, got labels [${ids.join(',')}]`
                + ` - numbering unreliable, rejecting batch`);
            return [];
        }
        if (ids.length < expectedCount) {
            const reason = finishReason === 'length'
                ? 'model hit its output length limit'
                : `model stopped on its own (finish_reason=${finishReason || 'unknown'}) — possible mid-batch skip`;
            debugWarn(`[Background] batch returned ${ids.length}/${expectedCount} items - ${reason}. Trusting the ${ids.length} received, retrying the rest.`);
        }

        for (const seg of segments) {
            const text = seg.text.trim();
            if (!text) continue;
            translations.push({ id: seg.id, text: cleanTranslationText(text) });
        }
        return translations;
    }

    // Last resort: no markers found, one line = one translation
    for (let i = 0; i < Math.min(response.split('\n').filter(l => l.trim()).length, expectedCount); i++) {
        const line = response.split('\n').filter(l => l.trim())[i];
        const originalId = originalItems[i]?.id;
        if (originalId !== undefined) translations.push({ id: originalId, text: cleanTranslationText(line.trim()) });
    }
    return translations;
}

async function autoDetectAndSelectModel() {
    try {
        const settings = await getSettings();
        if (settings.selectedModel) return null; // already configured

        const { models } = await listModels(settings, false); // force fresh fetch
        // Discovery can take seconds. Do not overwrite a choice saved while it
        // was running (including a provider/server change during first setup).
        const current = await getSettings();
        if (current.selectedModel || current.provider !== settings.provider
            || current.ollamaUrl !== settings.ollamaUrl || current.lmstudioUrl !== settings.lmstudioUrl) return null;
        if (models.length === 0) return null;

        // Prefer a translation-specialized model if one is loaded, else first available.
        // The request format is derived from the model automatically (requestFormat: 'auto'),
        // so we only need to pick the model and provider here.
        const preferred = models.find(m => detectRequestFormat(m.id) !== 'default') || models[0];

        await saveSettings({
            selectedModel: preferred.id,
            provider: preferred.provider
        }, current);
        console.log(`[Background] Auto-selected model: ${preferred.id} (${preferred.provider})`);
        return preferred;
    } catch (e) {
        console.warn('[Background] Auto model detection failed:', e.message);
        return null;
    }
}

async function detectModelProvider(modelId, settings) {
    // Use cached models to avoid extra API calls
    const { models } = await listModels(settings, true);
    const model = models.find(m => m.id === modelId);
    return model ? model.provider : null;
}

// LM Studio's native (non-OpenAI-compatible) REST API exposes per-model load
// state ('not-loaded' | 'loading' | 'loaded'), which the OpenAI-compatible
// /v1/models endpoint doesn't. Used to show "Loading model..." instead of a
// progress bar that looks frozen while LM Studio JIT-loads the model on the
// first request. Returns null if unavailable (older LM Studio, or not LM
// Studio at all) so callers can just skip the check.
async function getLMStudioModelState(url, modelId, headers = {}) {
    const path = modelId.split('/').map(encodeURIComponent).join('/');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    try {
        const response = await fetch(`${normalizeServerUrl(url)}/api/v0/models/${path}`, { signal: controller.signal, headers });
        if (!response.ok) return null;
        const data = await response.json();
        return data.state || null;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timeoutId);
    }
}

// PLAIN_TEXT_FORMATS comes from languages.js (shared with the UIs).

// Keep the deadline active through body consumption, not just response headers.
// Never follow a redirect carrying translation text (or an API key) to a
// different destination.
// Aborting `signal` drops the connection, which is what makes the server stop
// generating.
async function fetchTranslation(url, body, providerName, headers = {}, signal = null) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 300000);
    try {
        const response = await fetch(url, {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
            signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
            credentials: 'omit', redirect: 'error', cache: 'no-store'
        });
        const data = response.ok ? await response.json() : null;
        const error = response.ok ? '' : await response.text();
        return { response, data, error };
    } catch (e) {
        if (signal?.aborted) throw new Error('Translation cancelled');
        if (e.name === 'AbortError') throw new Error(`${providerName} request timed out after 5 minutes`);
        throw e;
    } finally {
        clearTimeout(timeoutId);
    }
}

// ----------------------------------------------------------------------------
// Token budgeting
//
// Rough char->token estimate (~3.5 chars/token for mixed European text).
// Only used for budgeting batch sizes and runaway caps, never billing.
function estimateTokens(text) {
    return Math.ceil((text || '').length / 3.5);
}

// Output tokens one translated item is expected to cost: the source text with
// expansion headroom plus the JSON envelope ({"id": N, "text": "..."}).
function estimateOutputTokens(text) {
    return Math.ceil(estimateTokens(text) * 1.4) + 25;
}

// Split items into sub-batches whose combined estimated OUTPUT tokens stay
// within budgetTokens, so each HTTP request's generation fits its share of the
// server's context window. Item order is preserved.
function splitByTokenBudget(items, budgetTokens) {
    const batches = [];
    let current = [];
    let currentEst = 0;
    for (const item of items) {
        const est = estimateOutputTokens(item.text);
        if (current.length > 0 && currentEst + est > budgetTokens) {
            batches.push(current);
            current = [];
            currentEst = 0;
        }
        current.push(item);
        currentEst += est;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

// Runaway cap for calls with no better estimate (per-item fallback etc.):
// prompt size with expansion slack. Normal completions stop naturally long
// before this — it only bounds pathological repetition.
function defaultMaxOutputTokens(userPrompt) {
    return Math.max(256, Math.ceil(estimateTokens(userPrompt) * 1.75));
}

async function callOllama(settings, modelId, systemPrompt, userPrompt, jsonOutput, maxTokensHint, signal) {
    const body = {
        model: modelId,
        stream: false
    };

    // Mirror the LM Studio reasoning-effort control: Ollama maps 'none' to
    // think=false for thinking models; other levels are passed through as-is.
    if (settings.reasoningEffort) {
        body.think = settings.reasoningEffort !== 'none';
    }

    // Request a schema-constrained JSON object when the caller wants structure.
    // Passing the full schema (not just 'json') makes Ollama enforce the shape,
    // not just valid-JSON-ness.
    if (jsonOutput) {
        body.format = TRANSLATION_JSON_SCHEMA;
    }

    body.prompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
    body.keep_alive = '30m';
    body.options = {};
    if (settings.temperature !== undefined) body.options.temperature = settings.temperature;
    if (settings.numCtx) body.options.num_ctx = settings.numCtx;
    // Bound generation so a runaway request can't eat the shared context or
    // spin for minutes. Hint comes from the batch's estimated output size.
    body.options.num_predict = maxTokensHint || defaultMaxOutputTokens(userPrompt);

    const { response, data, error } = await fetchTranslation(
        `${normalizeServerUrl(settings.ollamaUrl)}/api/generate`, body, 'Ollama', authHeaders(settings, 'ollama'), signal);

    if (!response.ok) {
        if (response.status === 403) {
            throw new Error('Ollama returned 403 Forbidden. The extension is being blocked by Ollama\'s CORS policy. You need to enable CORS in Ollama.');
        }
        throw new Error(`Ollama error (${response.status}): ${error || '(empty response)'}`);
    }

    // done_reason tells us WHY generation stopped ('stop' = the model chose to end,
    // 'length' = it hit num_predict/context and was cut off mid-output). Only
    // present on newer Ollama versions; undefined on older ones.
    debugLog(`[Background] callOllama: response length=${data.response?.length || 0} done_reason=${data.done_reason || 'unknown'}`);
    return { content: data.response, finishReason: data.done_reason || null };
}



// JSON schema for the batched translation response. The inner shape is shared:
// Ollama wants the bare schema in `format`, LMStudio/OpenAI want it wrapped.
const TRANSLATION_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "translations": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": { "type": "integer" },
                    "text": { "type": "string" }
                },
                "required": ["id", "text"],
                "additionalProperties": false
            }
        }
    },
    "required": ["translations"],
    "additionalProperties": false
};
async function callLMStudio(settings, modelId, systemPrompt, userPrompt, jsonOutput, maxTokensHint, signal) {
    const messages = [];

    if (systemPrompt) {
        messages.push({ role: 'system', content: systemPrompt });
    }
    messages.push({ role: 'user', content: userPrompt });

    const body = {
        model: modelId,
        messages,
        temperature: settings.temperature ?? 0.3,
        stream: false
    };

    // Reasoning-effort control for thinking models. 'none' skips the hidden
    // reasoning pass entirely (LM Studio supports this on OpenAI-compatible
    // endpoints); higher values trade speed for quality on hard sentences.
    if (settings.reasoningEffort) {
        body.reasoning_effort = settings.reasoningEffort;
    }

    if (jsonOutput) {
        body.response_format = {
            "type": "json_schema",
            "json_schema": {
                "name": "translation_response",
                "strict": true,
                "schema": TRANSLATION_JSON_SCHEMA
            }
        };
    }

    // Bound generation so a runaway request can't eat the shared context or
    // spin for minutes. Hint comes from the batch's estimated output size.
    body.max_tokens = maxTokensHint || defaultMaxOutputTokens(userPrompt);

    let result;
    try {
        result = await fetchTranslation(
            `${normalizeServerUrl(settings.lmstudioUrl)}/v1/chat/completions`, body, 'LMStudio', authHeaders(settings, 'lmstudio'), signal);
    } catch (e) {
        if (e instanceof TypeError) {
            throw new Error('Failed to connect to LMStudio. The extension is being blocked by LMStudio\'s CORS policy or the server is offline. You need to enable CORS in LMStudio.');
        }
        throw e;
    }
    const { response, data, error } = result;

    if (!response.ok) {
        if (response.status === 401) {
            throw new Error('LMStudio error: 401 Unauthorized. The server rejected the API key — check it under the server URL in the extension settings.');
        }
        // Older OpenAI-compatible servers (llama.cpp before mid-2024, older vLLM)
        // reject response_format json_schema with a 400. Retry once without it —
        // the prompt already asks for JSON and the parser tolerates loose output.
        if (jsonOutput && response.status === 400 && /response_format|json_schema|guided/i.test(error)) {
            debugWarn('[Background] Server rejected structured output; retrying without response_format');
            return callLMStudio(settings, modelId, systemPrompt, userPrompt, false, maxTokensHint, signal);
        }
        throw new Error(`LMStudio error: ${error}`);
    }

    let content = data.choices?.[0]?.message?.content || '';

    // Clean up markdown code blocks if present
    content = content.replace(/^```json\s*/, '').replace(/^```\s*/, '').replace(/\s*```$/, '');

    // finish_reason: 'stop' = the model chose to end on its own, 'length' = it hit
    // max_tokens/context and was cut off mid-output. Tells us definitively whether
    // a short batch was a token-budget truncation instead of having to guess from
    // the label pattern alone.
    const finishReason = data.choices?.[0]?.finish_reason || null;
    debugLog(`[Background] callLMStudio: finish_reason=${finishReason || 'unknown'}`);
    return { content, finishReason };
}

// Low-level call to whichever provider, returning { content, finishReason }.
async function callProvider(provider, settings, modelId, systemPrompt, userPrompt, jsonOutput, maxTokensHint, signal) {
    if (provider === 'ollama') {
        return callOllama(settings, modelId, systemPrompt, userPrompt, jsonOutput, maxTokensHint, signal);
    }
    return callLMStudio(settings, modelId, systemPrompt, userPrompt, jsonOutput, maxTokensHint, signal);
}

// Translate a single text as plain text (no JSON), used as the last-resort
// fallback when structured output keeps failing. The whole response IS the
// translation — nothing to parse, nothing to break the page.
async function translatePlainItem(provider, settings, modelId, text, vars, signal) {
    const systemPrompt = `You are a professional translator. Translate the user's text into ${vars.targetLang}. Output ONLY the translation, with no quotes, labels, JSON, or commentary.`;
    const userPrompt = text;
    const { content } = await callProvider(provider, settings, modelId, systemPrompt, userPrompt, false, undefined, signal);
    return cleanTranslationText((content || '').trim());
}

// Small fast non-cryptographic string hash (cyrb53). Folds the prompt shape
// (templates + sampling params) into a compact token for the cache key without
// bloating it with the full template text.
function hashString(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36);
}

async function translate(textItems, targetLanguage, settings, options = {}) {
    const cacheEpoch = typeof cacheGeneration === 'function' ? cacheGeneration() : undefined;
    const { signal } = options; // aborted when the user stops this run or closes the tab
    const modelId = settings.selectedModel;
    if (!modelId) throw new Error('No model selected');

    // Detect provider if auto
    let provider = settings.provider;
    if (provider === 'auto') {
        provider = await detectModelProvider(modelId, settings);
        if (!provider) throw new Error('Could not detect model provider');
    }

    // Resolve the effective request format ('auto' -> derived from the model).
    const format = resolveRequestFormat(settings, modelId);
    const isPlainText = PLAIN_TEXT_FORMATS.has(format);
    const template = PROMPT_TEMPLATES[format] || PROMPT_TEMPLATES.default;

    // A per-format override (edited and saved on the options page) wins over the
    // built-in template for that format. This applies whether the format was
    // picked explicitly or reached via 'auto' detection — the override is keyed
    // by the resolved format either way.
    const override = settings.customPrompts && settings.customPrompts[format];
    // An override wins even when it's an empty string. Clearing the system prompt
    // is a deliberate, supported choice: it's exactly how the built-in
    // TranslateGemma and Hunyuan formats are defined. With `||` here, an emptied
    // prompt would silently resurrect the built-in text (issue #26).
    const systemTemplate = override && typeof override.system === 'string'
        ? override.system
        : template.system;
    // The user prompt is the only place {{texts}} can appear, so a blank one
    // would send the model nothing at all. Fall back rather than break.
    const userTemplate = (override && override.user) || template.user;
    if (/\{\{source(?:Lang|Code)\}\}/.test(systemTemplate + userTemplate)
        && (!settings.sourceLanguage || settings.sourceLanguage === 'auto')) {
        throw new Error('Choose a source language for this model or custom prompt.');
    }

    // Template variables shared across attempts
    const targetLangName = getLanguageName(targetLanguage);
    const sourceLangCode = (settings.sourceLanguage && settings.sourceLanguage !== 'auto')
        ? settings.sourceLanguage
        : 'auto';
    const baseVars = {
        targetLanguage: targetLangName,
        sourceLang: getLanguageName(sourceLangCode),
        sourceCode: sourceLangCode.toUpperCase(),
        targetLang: targetLangName,
        targetCode: targetLanguage.toUpperCase()
    };

    // Whether to request schema-constrained JSON for this (structured) format.
    const wantJson = !!settings.useStructuredOutput && !isPlainText;

    // Run one batched request for the given subset of items, returning a Map of
    // id -> good translation text (suspicious/empty results are dropped).
    const requestBatch = async (items) => {
        // Map items to 0-indexed sequential IDs for the prompt to avoid confusing the LLM
        const mappedItems = items.map((item, index) => ({ id: index, text: item.text, originalId: item.id }));
        
        const vars = { ...baseVars, texts: formatTextsForPrompt(mappedItems) };
        let userPrompt = buildPrompt(userTemplate, vars);
        const systemPrompt = buildPrompt(systemTemplate, vars);

        // Prepend matching glossary terms so the model keeps proper nouns
        // consistent. Empty when the glossary is off/unmatched (prompt unchanged).
        // Skipped for plain-text formats (TranslateGemma, Hunyuan-MT): those
        // models expect a fixed prompt shape and would treat an extra instruction
        // block as text to translate. Whole-segment mappings still apply to them.
        if (!isPlainText) {
            const glossaryBlock = await buildGlossaryBlock(settings, mappedItems.map(m => m.text).join('\n'), targetLanguage);
            if (glossaryBlock) userPrompt = `${glossaryBlock}\n\n${userPrompt}`;
        }
        // Estimated output tokens for this exact batch (expansion + JSON
        // envelope per item), with slack, passed down as the generation cap —
        // tight enough that truncation only happens on genuine runaway.
        const estimatedOutputTokens = items.reduce(
            (sum, item) => sum + estimateOutputTokens(item.text), 0);
        const maxTokensHint = Math.max(512, Math.ceil(estimatedOutputTokens * 1.25));

        const { content: raw, finishReason } = await callProvider(provider, settings, modelId, systemPrompt, userPrompt, wantJson, maxTokensHint, signal);
        debugLog(`[Background] Raw LLM response (first 300 chars):`, (raw || '').substring(0, 300));

        // Parse using the mapped items so it expects 0, 1, 2...
        const parsed = parseTranslationResponse(raw, mappedItems, finishReason);
        const good = new Map();
        for (const t of parsed) {
            if (t && t.text && !t.error && !isSuspiciousTranslation(t.text)) {
                // Find the original item to get its real ID
                const originalItem = mappedItems.find(m => m.id === t.id);
                if (originalItem) {
                    good.set(originalItem.originalId, t.text);
                }
            }
        }
        return good;
    };

    // Translate one item on its own, using the format's own template with a single
    // unmarked segment — the shape these models were trained on. There is no batch
    // structure to parse, so the result cannot land on the wrong item.
    const requestOne = async (text) => {
        const vars = { ...baseVars, texts: text };
        const { content } = await callProvider(provider, settings, modelId,
            buildPrompt(systemTemplate, vars), buildPrompt(userTemplate, vars), false, undefined, signal);
        return cleanTranslationText((content || '').trim());
    };

    const results = new Map();          // originalId -> final translated text

    // ---- Cache + de-duplication --------------------------------------------
    // Group items by a key capturing everything that determines the model output
    // (model, languages, prompt shape/params) plus the source text, so each unique
    // string is translated once and identical strings reuse the result across
    // batches, pages, and sessions. promptSig folds in the resolved prompt
    // templates + structured-output mode + temperature so changing any of them
    // doesn't serve stale output. When the cache is off/unavailable we key by raw
    // text, which still de-dups within the request. cacheKey/cache* come from cache.js.
    const cacheEnabled = settings.cacheMode !== 'off'
        && typeof cacheGetMany === 'function' && typeof cacheKey === 'function';
    const promptSig = hashString([
        provider, normalizeServerUrl(provider === 'ollama' ? settings.ollamaUrl : settings.lmstudioUrl),
        format, wantJson ? 'json' : 'plain', String(settings.temperature), String(settings.numCtx || 0),
        String(settings.reasoningEffort || ''),
        systemTemplate, userTemplate,
        await getGlossarySignature(settings, targetLanguage)
    ].join('\u0000'));
    const keyFor = cacheEnabled
        ? (text) => cacheKey(modelId, sourceLangCode, targetLanguage, promptSig, text)
        : (text) => text;

    // key -> { key, item: representative, ids: [every originalId sharing this text] }
    const groups = new Map();
    for (const item of textItems) {
        const k = keyFor(item.text);
        const g = groups.get(k);
        if (g) g.ids.push(item.id);
        else groups.set(k, { key: k, item, ids: [item.id] });
    }

    // Whole-segment glossary matches resolve deterministically, before the cache
    // and the model — the user's explicit mapping beats both a cached LLM answer
    // and a fresh one. Not written to the cache (the lookup is cheaper than it).
    let glossaryExactCount = 0;
    const exactIndex = await getGlossaryExactIndex(settings, targetLanguage);
    if (exactIndex) {
        for (const g of groups.values()) {
            const direct = exactIndex.get(g.item.text.trim());
            if (direct !== undefined) {
                results.set(g.item.id, direct);
                glossaryExactCount++;
            }
        }
        if (glossaryExactCount) {
            debugLog(`[Background] glossary: ${glossaryExactCount} whole-segment match(es) resolved without the model`);
        }
    }
    const unresolvedGroups = glossaryExactCount
        ? [...groups.values()].filter(g => !results.has(g.item.id))
        : [...groups.values()];

    // Serve cache hits up front; only unresolved groups go to the model.
    let cacheHitCount = 0;      // unique source strings served from cache
    let fromCacheItems = 0;     // text elements served from cache (incl. duplicates)
    let missGroups;
    if (cacheEnabled) {
        try {
            const found = await cacheGetMany(unresolvedGroups.map(g => g.key), settings.cacheMode);
            missGroups = [];
            for (const g of unresolvedGroups) {
                const cached = found.get(g.key);
                if (cached !== undefined) {
                    results.set(g.item.id, cached);
                    cacheHitCount++;
                    fromCacheItems += g.ids.length;
                } else {
                    missGroups.push(g);
                }
            }
        } catch (e) {
            debugWarn('[Background] cache read failed, translating all:', e && e.message);
            missGroups = unresolvedGroups;
        }
    } else {
        missGroups = unresolvedGroups;
    }
    debugLog(`[Background] cache: ${cacheHitCount} hit / ${missGroups.length} miss (${groups.size} unique of ${textItems.length} total)`);

    let pending = missGroups.map(g => g.item);   // representative item per unresolved group

    // Attempt the batched requests, retrying only the items that came back
    // missing or malformed. maxOutputRetries extra attempts after the first.
    const maxRetries = Number.isInteger(settings.maxOutputRetries) ? settings.maxOutputRetries : 2;

    // Token-budgeted sub-batching: each HTTP request's output is capped so it
    // fits its share of the server's context window. Items are grouped by
    // estimated output tokens (expansion + JSON envelope) up to the
    // maxTokensPerBatch budget, so a batch is bounded by tokens, not just
    // item count. Sub-batches run sequentially; cross-request parallelism
    // comes from the content script's in-flight batches.
    const tokenBudget = Math.min(Math.max(settings.maxTokensPerBatch || 2000, 256), 8192);
    const subBatches = splitByTokenBudget(pending, tokenBudget);
    debugLog(`[Background] translate: provider=${provider} model=${modelId} format=${format} items=${textItems.length} json=${wantJson} requests=${subBatches.length} (token budget ${tokenBudget})`);

    // Sub-batches run through a small worker pool so a single large batch still
    // uses all Max Concurrent Requests slots. When the content script has
    // several batches in flight itself it reports a sibling count, and the
    // slots are divided between them to avoid oversubscribing the server.
    const siblings = Math.max(1, options.siblingRequests || 1);
    const totalConcurrency = Math.max(1, settings.maxConcurrentRequests || 4);
    const poolSize = Math.max(1, Math.min(subBatches.length, Math.floor(totalConcurrency / siblings)));
    if (subBatches.length > 1) {
        debugLog(`[Background] running ${subBatches.length} request(s) with pool size ${poolSize} (${siblings} sibling batch(es))`);
    }

    // Items that survived every retry in their sub-batch, for the per-item
    // fallback below.
    const unresolvedItems = [];

    // First fatal transport error (server down etc.) - rethrown after the pool
    // drains so already-successful sub-batches keep their results.
    let fatalError = null;

    const runSubBatch = async (subBatch) => {
        for (let attempt = 0; attempt <= maxRetries && subBatch.length > 0; attempt++) {
            let good;
            try {
                good = await requestBatch(subBatch);
            } catch (e) {
                if (signal?.aborted) return;
                if (attempt === maxRetries) throw e; // transport errors bubble to the worker
                debugWarn(`[Background] batch attempt ${attempt + 1} threw:`, e.message);
                continue;
            }
            // Resolve newly-good items and stream them to the page right away —
            // the full batch response still drives bookkeeping (progress, failures).
            const newlyResolved = [];
            for (const item of subBatch) {
                const text = good.get(item.id);
                if (text !== undefined) {
                    results.set(item.id, text);
                    newlyResolved.push({ id: item.id, text });
                }
            }
            if (newlyResolved.length > 0 && options.onPartial) {
                try { await options.onPartial(newlyResolved); }
                catch (e) { debugWarn('[Background] partial-apply push failed:', e.message); }
            }
            subBatch = subBatch.filter(item => !results.has(item.id));
            if (subBatch.length) {
                debugWarn(`[Background] ${subBatch.length} item(s) malformed/missing after attempt ${attempt + 1}`);
            }
            // Nothing usable at all from a multi-item batch means the response could not
            // be aligned. Re-sending identical input to a near-deterministic model just
            // reproduces the same failure, so skip the remaining retries and let the
            // per-item fallback below resolve it.
            if (good.size === 0 && subBatch.length > 1) {
                debugWarn(`[Background] batch unusable - skipping remaining retries`);
                break;
            }
        }
        unresolvedItems.push(...subBatch);
    };

    const queue = [...subBatches];
    const runWorker = async () => {
        while (queue.length > 0 && !fatalError && !signal?.aborted) {
            const subBatch = queue.shift();
            try {
                await runSubBatch(subBatch);
            } catch (e) {
                if (!fatalError) fatalError = e;
                // Server is likely down - stop pulling more work.
                return;
            }
        }
    };
    await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
    if (fatalError) throw fatalError;

    // Per-item fallback: translate the still-failing items one at a time, with no
    // batch structure to parse. Plain-text formats need this too — they carry the
    // same [id]: markers in a batched prompt, and a dropped segment shifts the rest.
    if (unresolvedItems.length > 0 && settings.plainTextFallback !== false) {
        debugWarn(`[Background] Falling back to per-item translation for ${unresolvedItems.length} item(s)`);
        for (const item of unresolvedItems) {
            if (signal?.aborted) break;
            try {
                const text = isPlainText
                    ? await requestOne(item.text)
                    : await translatePlainItem(provider, settings, modelId, item.text, baseVars, signal);
                if (text && !isSuspiciousTranslation(text)) results.set(item.id, text);
            } catch (e) {
                debugWarn(`[Background] per-item fallback failed for id ${item.id}:`, e.message);
            }
        }
    }

    // Persist freshly produced translations. Awaited so an MV3 service worker
    // isn't torn down before the IndexedDB write commits.
    if (cacheEnabled) {
        const entries = [];
        for (const g of missGroups) {
            if (results.has(g.item.id)) entries.push([g.key, results.get(g.item.id)]);
        }
        if (entries.length) {
            try { await cacheSetMany(entries, settings.cacheMode, cacheEpoch); }
            catch (e) { debugWarn('[Background] cache write failed:', e && e.message); }
        }
    }

    // Fan each group's translation out to every member sharing its source text.
    for (const g of groups.values()) {
        if (!results.has(g.item.id)) continue;
        const text = results.get(g.item.id);
        for (const id of g.ids) results.set(id, text);
    }

    // Build the final array in original order. Items that never succeeded are
    // returned with an error so the content script keeps their original text.
    const translations = textItems.map(item => results.has(item.id)
        ? { id: item.id, text: results.get(item.id) }
        : { id: item.id, error: signal?.aborted ? 'translation cancelled' : 'translation failed' });
    return { translations, fromCache: fromCacheItems, total: textItems.length, cacheActive: cacheEnabled };
}

// ============================================================================
// Cancellation
//
// A page holds a port named "translation:<runId>" open while it translates.
// The port closes when the user presses Stop, and the browser closes it when
// the tab goes away, so a disconnect always means the results are unwanted.
// ============================================================================

const TRANSLATION_PORT_PREFIX = 'translation:';
const translationRuns = new Map(); // runId -> AbortController

browserAPI.runtime.onConnect.addListener((port) => {
    if (!port.name.startsWith(TRANSLATION_PORT_PREFIX)) return;
    const runId = port.name.slice(TRANSLATION_PORT_PREFIX.length);
    const controller = new AbortController();
    translationRuns.set(runId, controller);
    port.onDisconnect.addListener(() => {
        translationRuns.delete(runId);
        controller.abort();
    });
});

// ============================================================================
// Message Handler
// ============================================================================

browserAPI.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // console.log('[Background] Received message:', message.type);

    // Looked up before any await: a Stop that lands during one removes the run.
    const signal = translationRuns.get(message.runId)?.signal;

    (async () => {
        try {
            const settings = await getSettings();

            switch (message.type) {
                case 'GET_SETTINGS':
                    sendResponse({ settings });
                    break;

                case 'SAVE_SETTINGS':
                    const saved = await saveSettings(message.settings);
                    sendResponse({ settings: saved });
                    break;

                case 'DETECT_PROVIDERS':
                    const providers = await detectProviders(settings);
                    sendResponse(providers);
                    break;

                case 'LIST_MODELS':
                    // forceRefresh: user clicked the refresh button — bypass the
                    // cache and wait for the network (no stale shortcut).
                    // waitForRefresh: the popup already rendered the persisted
                    // list; join the in-flight refresh and return the fresh one.
                    if (message.forceRefresh || message.waitForRefresh) {
                        const res = await listModels(settings, !message.forceRefresh);
                        sendResponse(res);
                    } else {
                        const res = await listModels(settings, true, { staleOk: true });
                        sendResponse(res);
                    }
                    break;

                case 'SYNC_CONTENT_SCRIPT': {
                    // Register or unregister based on the *current* settings, so
                    // callers only have to save their setting and ask for a sync.
                    const registered = await syncContentScriptRegistration();
                    sendResponse({ ok: true, registered });
                    break;
                }

                case 'ADD_AUTO_TRANSLATE_NEVER_SITE': {
                    // Sent from the on-page widget's "Ignore site" button.
                    const host = typeof message.hostname === 'string' ? message.hostname.trim().toLowerCase() : '';
                    if (!host) {
                        sendResponse({ ok: false });
                        break;
                    }
                    const current = await getSettings();
                    const sites = Array.isArray(current.autoTranslateNeverSites)
                        ? [...current.autoTranslateNeverSites]
                        : [];
                    if (!sites.includes(host)) sites.push(host);
                    await saveSettings({ autoTranslateNeverSites: sites });
                    sendResponse({ ok: true, sites });
                    break;
                }

                case 'REMOVE_AUTO_TRANSLATE_NEVER_SITE': {
                    // Sent from the popup's "Un-ignore it" link.
                    const host = typeof message.hostname === 'string' ? message.hostname.trim().toLowerCase() : '';
                    if (!host) {
                        sendResponse({ ok: false });
                        break;
                    }
                    const current = await getSettings();
                    const sites = (Array.isArray(current.autoTranslateNeverSites) ? current.autoTranslateNeverSites : [])
                        .filter(s => s !== host);
                    await saveSettings({ autoTranslateNeverSites: sites });
                    sendResponse({ ok: true, sites });
                    break;
                }

                case 'GET_MODEL_STATE': {
                    if (!settings.selectedModel) { sendResponse({ state: null }); break; }
                    const provider = await detectModelProvider(settings.selectedModel, settings);
                    if (provider !== 'lmstudio') { sendResponse({ state: null }); break; }
                    const state = await getLMStudioModelState(settings.lmstudioUrl, settings.selectedModel, authHeaders(settings, 'lmstudio'));
                    sendResponse({ state });
                    break;
                }

                case 'TRANSLATE':
                    // Pass sourceLanguage for TranslateGemma support
                    let settingsWithSource = {
                        ...settings,
                        sourceLanguage: message.sourceLanguage || settings.sourceLanguage || 'auto'
                    };

                    // Auto-detect model if none selected (e.g. fresh install, providers not ready at install time)
                    if (!settingsWithSource.selectedModel) {
                        await autoDetectAndSelectModel();
                        const refreshed = await getSettings();
                        settingsWithSource = {
                            ...settingsWithSource,
                            selectedModel: refreshed.selectedModel,
                            provider: refreshed.provider,
                            requestFormat: refreshed.requestFormat
                        };
                    }

                    // Stream each sub-batch's results to the page as they resolve,
                    // so a big batch paints progressively instead of all at once.
                    // The final response below still carries everything.
                    const onPartial = (sender && sender.tab && typeof sender.tab.id === 'number')
                        ? (translations) => browserAPI.tabs.sendMessage(sender.tab.id, {
                            type: 'APPLY_PARTIAL_TRANSLATIONS',
                            translations
                        })
                        : null;

                    const result = await translate(
                        message.texts,
                        message.targetLanguage,
                        settingsWithSource,
                        {
                            onPartial,
                            signal,
                            siblingRequests: Math.max(1, message.siblingRequests || 1)
                        }
                    );
                    sendResponse({
                        translations: result.translations,
                        fromCache: result.fromCache,
                        total: result.total,
                        cacheActive: result.cacheActive
                    });
                    break;

                case 'CLEAR_CACHE':
                    try {
                        await cacheClear();
                        sendResponse({ ok: true });
                    } catch (e) {
                        sendResponse({ ok: false, error: e && e.message });
                    }
                    break;

                case 'CACHE_COUNT':
                    try {
                        sendResponse({ count: await cacheCount(settings.cacheMode) });
                    } catch (e) {
                        sendResponse({ count: 0, error: e && e.message });
                    }
                    break;

                case 'CACHE_BACKEND':
                    try {
                        sendResponse({ persistent: await cachePersistentAvailable() });
                    } catch (e) {
                        sendResponse({ persistent: false, error: e && e.message });
                    }
                    break;

                case 'SAVE_GLOSSARY': {
                    // entries: Array<[source, target]> already parsed by the options page.
                    const entries = Array.isArray(message.entries) ? message.entries : [];
                    const meta = {
                        name: typeof message.name === 'string' ? message.name : '',
                        // Target language declared by a '#target: xx' line in the
                        // TSV; '' means the glossary applies to any target language.
                        target: typeof message.target === 'string' ? message.target.split('-')[0].toLowerCase() : '',
                        loadedAt: Date.now()
                    };
                    await browserAPI.storage.local.set({ [GLOSSARY_KEY]: entries, [GLOSSARY_META_KEY]: meta });
                    invalidateGlossary();
                    // Glossary changes the output for the same source text — drop stale cache.
                    if (typeof cacheClear === 'function') await cacheClear();
                    sendResponse({ ok: true, count: entries.length });
                    break;
                }

                case 'GET_GLOSSARY_INFO': {
                    const entries = await loadGlossary();
                    let meta = null;
                    try {
                        const result = await browserAPI.storage.local.get(GLOSSARY_META_KEY);
                        meta = result[GLOSSARY_META_KEY] || null;
                    } catch (e) { /* meta is cosmetic — count/preview still work */ }
                    sendResponse({
                        count: entries.length,
                        name: meta && meta.name || '',
                        target: meta && meta.target || '',
                        loadedAt: meta && meta.loadedAt || null,
                        // First rows only: enough to eyeball the dictionary without
                        // shipping tens of thousands of pairs to the options page.
                        preview: entries.slice(0, GLOSSARY_PREVIEW_MAX)
                    });
                    break;
                }

                case 'GET_GLOSSARY_ENTRIES': {
                    // Full dictionary, for the inline editor. GET_GLOSSARY_INFO's
                    // preview is truncated and must never be used as the editor's
                    // working copy — saving it back would drop every term past
                    // GLOSSARY_PREVIEW_MAX.
                    const entries = await loadGlossary();
                    let meta = null;
                    try {
                        const result = await browserAPI.storage.local.get(GLOSSARY_META_KEY);
                        meta = result[GLOSSARY_META_KEY] || null;
                    } catch (e) { /* meta is cosmetic */ }
                    sendResponse({
                        entries,
                        name: meta && meta.name || '',
                        target: meta && meta.target || ''
                    });
                    break;
                }

                case 'CLEAR_GLOSSARY':
                    await browserAPI.storage.local.remove([GLOSSARY_KEY, GLOSSARY_META_KEY]);
                    invalidateGlossary();
                    if (typeof cacheClear === 'function') await cacheClear();
                    sendResponse({ ok: true });
                    break;

                default:
                    sendResponse({ error: 'Unknown message type' });
            }
        } catch (e) {
            console.error('[Background] Error:', e);
            sendResponse({ error: e.message });
        }
    })();

    return true; // Keep the message channel open for async response
});

// Older releases stored session translations on disk. Erase those leftovers on
// browser startup and extension update. New session data uses storage.session.
async function clearLegacySessionCache() {
    try {
        const settings = await getSettings();
        if (settings.cacheMode === 'session' && typeof cacheClear === 'function') {
            await cacheClear();
        }
    } catch (e) {
        console.warn('Could not remove legacy disk cache; use Clear cache in settings.');
    }
}
browserAPI.runtime.onStartup.addListener(clearLegacySessionCache);

// ============================================================================
// Context Menu
// ============================================================================

browserAPI.runtime.onInstalled.addListener(async () => {
    await clearLegacySessionCache();
    browserAPI.contextMenus.create({
        id: "translate-page",
        title: "Translate Page",
        contexts: ["page"]
    }, () => { if (browserAPI.runtime.lastError) {} });

    browserAPI.contextMenus.create({
        id: "translate-selection",
        title: "Translate Selection",
        contexts: ["selection"]
    }, () => { if (browserAPI.runtime.lastError) {} });

    // Auto-detect and select a model on fresh install (when none is configured yet)
    await autoDetectAndSelectModel();

    // Re-register content script auto-injection if a feature still needs it.
    // registerContentScripts() registrations are cleared on extension update/reinstall.
    await syncContentScriptRegistration();
});

browserAPI.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === "translate-page") {
        if (!tab || !tab.id) return;

        try {
            const settings = await getSettings();

            // Resolve source language - if 'auto', try to detect it programmatically
            let sourceLang = settings.sourceLanguage;
            if (!sourceLang || sourceLang === 'auto') {
                try {
                    const result = await browserAPI.scripting.executeScript({
                        target: { tabId: tab.id },
                        func: () => {
                            const htmlLang = document.documentElement.lang || document.querySelector('html')?.getAttribute('lang');
                            if (htmlLang) return htmlLang.split('-')[0].toLowerCase();
                            const metaLang = document.querySelector('meta[http-equiv="content-language"]')?.getAttribute('content');
                            if (metaLang) return metaLang.split('-')[0].toLowerCase();
                            return null;
                        }
                    });
                    if (result && result[0] && result[0].result) {
                        sourceLang = result[0].result;
                        console.log(`[Background] Detected page language for context menu: ${sourceLang}`);
                    }
                } catch (detectErr) {
                    console.log('[Background] Could not detect language from background:', detectErr);
                }
            }

            // Helper to send message
            const sendTranslationMessage = async () => {
                await browserAPI.tabs.sendMessage(tab.id, {
                    type: 'START_TRANSLATION',
                    targetLanguage: settings.targetLanguage,
                    sourceLanguage: sourceLang || 'auto', // Use detected or fall back to auto
                    showGlow: settings.showGlow,
                    maxConcurrentRequests: settings.maxConcurrentRequests || 4,
                    maxItemsPerBatch: settings.maxItemsPerBatch || 8
                });
            };

            try {
                await sendTranslationMessage();
            } catch (e) {
                console.log('[Background] Initial translation connection failed, attempting injection:', e);

                // If message failed, content script might not be loaded. Inject it.
                await browserAPI.scripting.executeScript({
                    target: { tabId: tab.id },
                    files: ['content.js']
                });

                // Wait briefly for script to initialize
                await new Promise(resolve => setTimeout(resolve, 200));

                // Retry message
                await sendTranslationMessage();
            }

        } catch (e) {
            console.error('[Background] Context menu translation failed:', e);
        }
    } else if (info.menuItemId === "translate-selection") {
        if (!tab || !tab.id) return;

        try {
            const settings = await getSettings();

            let sourceLang = settings.sourceLanguage;
            if (!sourceLang || sourceLang === 'auto') {
                try {
                    const result = await browserAPI.scripting.executeScript({
                        target: { tabId: tab.id },
                        func: () => {
                            const htmlLang = document.documentElement.lang || document.querySelector('html')?.getAttribute('lang');
                            if (htmlLang) return htmlLang.split('-')[0].toLowerCase();
                            const metaLang = document.querySelector('meta[http-equiv="content-language"]')?.getAttribute('content');
                            if (metaLang) return metaLang.split('-')[0].toLowerCase();
                            return null;
                        }
                    });
                    if (result?.[0]?.result) sourceLang = result[0].result;
                } catch (detectErr) { /* ignore */ }
            }

            const sendSelectionMessage = async () => {
                await browserAPI.tabs.sendMessage(tab.id, {
                    type: 'TRANSLATE_SELECTION',
                    targetLanguage: settings.targetLanguage,
                    sourceLanguage: sourceLang || 'auto',
                    showGlow: settings.showGlow,
                    maxConcurrentRequests: settings.maxConcurrentRequests || 4,
                    maxItemsPerBatch: settings.maxItemsPerBatch || 8
                });
            };

            try {
                await sendSelectionMessage();
            } catch (e) {
                await browserAPI.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
                await new Promise(resolve => setTimeout(resolve, 200));
                await sendSelectionMessage();
            }

        } catch (e) {
            console.error('[Background] Context menu selection translation failed:', e);
        }
    }
});

// Initialize settings on startup
loadSettings().then(() => {
    console.log('[Background] Local LLM Translator background script loaded');
});
