/**
 * Popup Script for Local LLM Translator
 */

// Use browser API with chrome fallback for Firefox compatibility
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

// Import default settings (kept in sync with background.js DEFAULT_SETTINGS)
const DEFAULT_SETTINGS = {
    provider: 'auto',
    ollamaUrl: 'http://localhost:11434',
    lmstudioUrl: 'http://localhost:1234',
    ollamaApiKey: '',
    lmstudioApiKey: '',
    selectedModel: '',
    targetLanguage: 'en',
    sourceLanguage: 'auto',
    pinnedLanguages: [],
    pinnedModels: [],
    maxTokensPerBatch: 2000,
    maxItemsPerBatch: 8,
    maxConcurrentRequests: 4, // 1-32 parallel requests (LMStudio 0.4.0+ supports parallelism)
    customPrompts: {}, // per-format prompt overrides, edited on the options page
    requestFormat: 'auto',
    temperature: 0.3,
    useStructuredOutput: true,
    maxOutputRetries: 2,
    plainTextFallback: true,
    showGlow: true,
    numCtx: 0,
    cacheMode: 'off',
    debug: false,
    floatingButton: false,
    autoTranslatePages: false,
    autoTranslateNeverLanguages: [],
    autoTranslateNeverSites: []
};

// DOM Elements
const elements = {
    providerStatus: document.getElementById('providerStatus'),
    modelPickerEl: document.getElementById('modelPickerEl'),
    modelTrigger: document.getElementById('modelTrigger'),
    modelTriggerLabel: document.getElementById('modelTriggerLabel'),
    modelMenu: document.getElementById('modelMenu'),
    modelSearch: document.getElementById('modelSearch'),
    modelList: document.getElementById('modelList'),
    refreshModels: document.getElementById('refreshModels'),
    languagePicker: document.getElementById('languagePicker'),
    langTrigger: document.getElementById('langTrigger'),
    langTriggerLabel: document.getElementById('langTriggerLabel'),
    langMenu: document.getElementById('langMenu'),
    langSearch: document.getElementById('langSearch'),
    langList: document.getElementById('langList'),
    sourceLangGroup: document.getElementById('sourceLangGroup'),
    detectedLang: document.getElementById('detectedLang'),
    sourceLangOverride: document.getElementById('sourceLangOverride'),
    translateBtn: document.getElementById('translateBtn'),
    cancelBtn: document.getElementById('cancelBtn'),
    restoreBtn: document.getElementById('restoreBtn'),
    toggleAdvanced: document.getElementById('toggleAdvanced'),
    advancedSection: document.getElementById('advancedSection'),
    providerSelect: document.getElementById('providerSelect'),
    ollamaUrl: document.getElementById('ollamaUrl'),
    lmstudioUrl: document.getElementById('lmstudioUrl'),
    ollamaApiKey: document.getElementById('ollamaApiKey'),
    lmstudioApiKey: document.getElementById('lmstudioApiKey'),
    cacheMode: document.getElementById('cacheMode'),
    cacheBackendWarning: document.getElementById('cacheBackendWarning'),
    clearCache: document.getElementById('clearCache'),
    cacheCount: document.getElementById('cacheCount'),
    floatingButton: document.getElementById('floatingButton'),
    autoTranslatePages: document.getElementById('autoTranslatePages'),
    autoTranslateOptionsLink: document.getElementById('autoTranslateOptionsLink'),
    ignoredSiteNote: document.getElementById('ignoredSiteNote'),
    unignoreSiteBtn: document.getElementById('unignoreSiteBtn'),
    saveSettings: document.getElementById('saveSettings'),
    openOptions: document.getElementById('openOptions'),
    openOptionsHeader: document.getElementById('openOptionsHeader'),
    resetSettings: document.getElementById('resetSettings'),
    toast: document.getElementById('toast')
};

let currentSettings = { ...DEFAULT_SETTINGS };
function debugLog(...args) { if (currentSettings.debug) console.log(...args); }
let isTranslating = false;
let detectedPageLanguage = 'en';

// Detect page language from active tab (using programmatic injection)
async function detectPageLanguage() {
    if (elements.detectedLang) {
        elements.detectedLang.textContent = 'Detecting...';
    }

    try {
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.id) {
            // DIRECT INJECTION: Read language without requiring content script
            const result = await browserAPI.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => {
                    // Try HTML lang attribute
                    const htmlLang = document.documentElement.lang || document.querySelector('html')?.getAttribute('lang');
                    if (htmlLang) return htmlLang.split('-')[0].toLowerCase();

                    // Try meta tag
                    const metaLang = document.querySelector('meta[http-equiv="content-language"]')?.getAttribute('content');
                    if (metaLang) return metaLang.split('-')[0].toLowerCase();

                    return 'en'; // Default
                }
            });

            if (result && result[0] && result[0].result) {
                detectedPageLanguage = result[0].result;
                if (elements.detectedLang) {
                    const langName = LANGUAGES[detectedPageLanguage] || detectedPageLanguage.toUpperCase();
                    elements.detectedLang.textContent = langName;
                }
            } else {
                throw new Error('No result from script');
            }
        }
    } catch (e) {
        console.error('Language detection failed:', e);
        if (elements.detectedLang) {
            elements.detectedLang.textContent = 'unknown';
        }
    }
}

// Populate source language override dropdown
function populateSourceLangOverride() {
    if (!elements.sourceLangOverride) return;

    elements.sourceLangOverride.innerHTML = '<option value="auto">Use detected</option>';
    const sortedLangs = Object.entries(LANGUAGES).sort((a, b) => a[1].localeCompare(b[1]));

    for (const [code, name] of sortedLangs) {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = name;
        elements.sourceLangOverride.appendChild(option);
    }
}

// Show toast notification
function showToast(message, type = 'success', duration = 3000) {
    const toast = elements.toast;
    const icon = toast.querySelector('.toast-icon');
    const msg = toast.querySelector('.toast-message');

    icon.textContent = type === 'success' ? '✅' : '❌';
    msg.textContent = message;

    if (type === 'error') {
        toast.style.borderColor = 'var(--red)';
        toast.style.color = 'var(--red)';
    } else {
        toast.style.borderColor = 'var(--accent)';
        toast.style.color = 'var(--accent)';
    }

    toast.classList.add('show');
    setTimeout(() => {
        toast.classList.remove('show');
    }, duration);
}

// Initialize popup
async function init() {
    populateLanguageDropdown();
    initModelPicker();
    populateSourceLangOverride();
    await loadSettings();
    applySettingsToUI();
    setupEventListeners();
    refreshCacheCount();
    refreshCacheBackend();
    updateIgnoredSiteIndicator();
    await Promise.all([checkProviders(), loadModels()]);
    await checkTranslationStatus();
    await detectPageLanguage();
}

// Show how many translations are currently cached on the Clear-cache button.
async function refreshCacheCount() {
    if (!elements.cacheCount) return;
    try {
        const res = await browserAPI.runtime.sendMessage({ type: 'CACHE_COUNT' });
        elements.cacheCount.textContent = (res && typeof res.count === 'number') ? res.count.toLocaleString() : '0';
    } catch (e) {
        elements.cacheCount.textContent = '0';
    }
}

// Grey out "Keep across sessions" when the browser blocks IndexedDB (e.g. Mullvad),
// since persistence can't work there; the in-memory session cache still does.
async function refreshCacheBackend() {
    if (!elements.cacheMode) return;
    let persistent = true;
    try {
        const res = await browserAPI.runtime.sendMessage({ type: 'CACHE_BACKEND' });
        persistent = !(res && res.persistent === false);
    } catch (e) { /* assume available on error */ }

    const opt = elements.cacheMode.querySelector('option[value="persistent"]');
    if (opt) opt.disabled = !persistent;
    if (elements.cacheBackendWarning) elements.cacheBackendWarning.hidden = persistent;
    if (!persistent && elements.cacheMode.value === 'persistent') {
        elements.cacheMode.value = 'session';
    }
}

// Target-language picker: items are [code, name] entries from LANGUAGES.
const langPicker = createPicker({
    els: {
        picker: elements.languagePicker,
        trigger: elements.langTrigger,
        label: elements.langTriggerLabel,
        menu: elements.langMenu,
        search: elements.langSearch,
        list: elements.langList,
    },
    getItems: () => Object.entries(LANGUAGES),
    getId: (entry) => entry[0],
    getName: (entry) => entry[1],
    restGroupLabel: 'All languages',
    emptyText: () => 'No languages match your search',
    labelFor: (code) => LANGUAGES[code] || code,
    isValidId: (code) => !!LANGUAGES[code],
    initialValue: 'en',
});

// Model picker: items are { id, name, provider } objects loaded from providers.
// allModels lives on the instance and feeds getItems(); model-specific helpers
// (setModels / getSelectedProvider) are attached after creation.
const modelPicker = createPicker({
    els: {
        picker: elements.modelPickerEl,
        trigger: elements.modelTrigger,
        label: elements.modelTriggerLabel,
        menu: elements.modelMenu,
        search: elements.modelSearch,
        list: elements.modelList,
    },
    getItems: () => modelPicker.allModels,
    getId: (m) => m.id,
    getName: (m) => m.name,
    restGroupLabel: 'All models',
    emptyText: () => modelPicker.allModels.length === 0 ? 'No models available' : 'No models match your search',
    labelFor: (id) => {
        const m = modelPicker.allModels.find(x => x.id === id);
        return m ? m.name : (id || 'Select a model');
    },
    decorateOption: (li, m) => {
        const badge = document.createElement('span');
        badge.className = `model-provider-badge model-provider-badge--${m.provider}`;
        badge.textContent = m.provider;
        li.appendChild(badge);
    },
});

modelPicker.allModels = [];

modelPicker.getSelectedProvider = function () {
    const m = this.allModels.find(x => x.id === this.value);
    return m ? m.provider : null;
};

modelPicker.setModels = function (models) {
    this.allModels = models;
    // Drop pinned ids that no longer exist in the model list
    const ids = new Set(models.map(m => m.id));
    this.pinned = this.pinned.filter(id => ids.has(id));
};

// Initialize the model picker and wire it to settings persistence.
function initModelPicker() {
    modelPicker.onChange = (id) => {
        currentSettings.selectedModel = id;
        saveCurrentSettings();
        updateProviderStatusUI();
    };
    modelPicker.onPinnedChange = (pinned) => {
        currentSettings.pinnedModels = pinned;
        saveCurrentSettings();
    };
    modelPicker.init();
}

// Initialize the language picker and wire it to settings persistence.
function populateLanguageDropdown() {
    langPicker.onChange = (code) => {
        currentSettings.targetLanguage = code;
        saveCurrentSettings();
    };
    langPicker.onPinnedChange = (pinned) => {
        currentSettings.pinnedLanguages = pinned;
        saveCurrentSettings();
    };
    langPicker.init();
}

// Check if translation is already running in active tab
async function checkTranslationStatus() {
    try {
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.id) {
            const response = await browserAPI.tabs.sendMessage(tab.id, { type: 'GET_TRANSLATION_STATUS' });
            if (response && response.isTranslating) {
                isTranslating = true;
                elements.translateBtn.disabled = true;
                elements.translateBtn.querySelector('.btn-text').hidden = true;
                elements.translateBtn.querySelector('.btn-loading').hidden = false;
                elements.cancelBtn.hidden = false;
            }
        }
    } catch (e) {
        // Content script might not be injected yet, which is fine
    }
}

// Load settings from storage
async function loadSettings() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: 'GET_SETTINGS' });
        if (response.settings) {
            currentSettings = { ...DEFAULT_SETTINGS, ...response.settings };
        }
    } catch (e) {
        console.error('Failed to load settings:', e);
    }
}

let currentTabHostname = null;
// Set by updateIgnoredSiteIndicator() to the actual never-list entry that
// matched the tab (which may be a parent domain, e.g. "example.com" for a
// tab on "news.example.com") - the un-ignore handler must remove THIS, not
// the tab's own hostname, or removal silently no-ops for subdomain matches.
let matchedNeverSite = null;

// Surfaces a note (and un-ignore shortcut) when the active tab's site is on
// the auto-translate never-list - people forget they clicked "Ignore site"
// on the page widget, then wonder why auto-translate stopped working there.
async function updateIgnoredSiteIndicator() {
    if (!elements.ignoredSiteNote) return;
    currentTabHostname = null;
    matchedNeverSite = null;
    try {
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.url) currentTabHostname = new URL(tab.url).hostname.toLowerCase();
    } catch (e) { /* non-http tab (chrome://, etc.) - leave hostname null */ }

    if (!currentTabHostname) {
        elements.ignoredSiteNote.hidden = true;
        return;
    }

    const neverSites = Array.isArray(currentSettings.autoTranslateNeverSites) ? currentSettings.autoTranslateNeverSites : [];
    matchedNeverSite = neverSites.find(entry => {
        const site = String(entry || '').trim().toLowerCase();
        return site && (currentTabHostname === site || currentTabHostname.endsWith('.' + site));
    }) || null;
    elements.ignoredSiteNote.hidden = !matchedNeverSite;
}

// Apply settings to UI
function applySettingsToUI() {
    langPicker.setPinned(currentSettings.pinnedLanguages || []);
    langPicker.setValue(currentSettings.targetLanguage);
    modelPicker.setPinned(currentSettings.pinnedModels || []);
    elements.providerSelect.value = currentSettings.provider;
    elements.ollamaUrl.value = currentSettings.ollamaUrl;
    elements.lmstudioUrl.value = currentSettings.lmstudioUrl;
    elements.ollamaApiKey.value = currentSettings.ollamaApiKey || '';
    elements.lmstudioApiKey.value = currentSettings.lmstudioApiKey || '';
    if (elements.cacheMode) elements.cacheMode.value = currentSettings.cacheMode || 'off';
    if (elements.floatingButton) elements.floatingButton.checked = !!currentSettings.floatingButton;
    if (elements.autoTranslatePages) elements.autoTranslatePages.checked = !!currentSettings.autoTranslatePages;

    // Restore source language override
    if (elements.sourceLangOverride && currentSettings.sourceLanguage) {
        elements.sourceLangOverride.value = currentSettings.sourceLanguage;
    }
}

// Check which providers are available
let providersAvailable = false;
let providersBlocked = false;
let lastProviderDetect = null;
let modelsLoading = false;
// Providers proven reachable by a successful (live) model listing. A cold
// remote endpoint can outlast the probe timeout, so a successful listing is
// used to override a probe that timed out — otherwise the status dot stays
// red and the Translate button disabled even though models loaded fine.
let modelProviderEvidence = null;

async function checkProviders() {
    const statusWrapper = elements.providerStatus;
    const statusDot = statusWrapper.querySelector('.status-dot');

    try {
        lastProviderDetect = await browserAPI.runtime.sendMessage({ type: 'DETECT_PROVIDERS' });
        updateProviderStatusUI();
    } catch (e) {
        lastProviderDetect = null;
        statusDot.className = 'status-dot error';
        statusWrapper.title = 'Error checking providers';
        document.getElementById('providerStatusText').textContent = 'Connection check failed. Try refreshing.';
        providersAvailable = false;
        providersBlocked = false;
        showSetupBanner();
    }
}

// Resolve the status dot, setup banner, and Translate button from the last
// detection result and the currently selected model's provider. Called again
// on model selection, so picking a model whose provider is unreachable or
// CORS-blocked updates the UI without another probe.
function updateProviderStatusUI() {
    if (!lastProviderDetect) return;
    const response = lastProviderDetect;
    const statusWrapper = elements.providerStatus;
    const statusDot = statusWrapper.querySelector('.status-dot');

    // Resolve active provider using setting or currently selected model's provider
    const providerSetting = currentSettings.provider; // 'auto', 'ollama', 'lmstudio'
    const selectedModelProvider = modelPicker.getSelectedProvider();

    let activeProvider = providerSetting;
    if (activeProvider === 'auto' && selectedModelProvider) {
        activeProvider = selectedModelProvider;
    }

    let connected = false;
    let blocked = false;
    let blockedType = ''; // 'ollama' or 'lmstudio'
    let needsAuth = false; // server answered 401: key missing or rejected
    const connectedProviders = [];

    // A successful model listing proves reachability even if the probe timed
    // out while the server was cold-starting.
    const evidence = modelProviderEvidence || new Set();
    if (response.ollama || evidence.has('ollama')) connectedProviders.push('Ollama');
    if (response.lmstudio || evidence.has('lmstudio')) connectedProviders.push('LMStudio');

    if (activeProvider === 'ollama') {
        connected = response.ollama || evidence.has('ollama');
        blocked = response.ollama_blocked;
        blockedType = 'ollama';
        needsAuth = response.ollama_needs_auth;
    } else if (activeProvider === 'lmstudio') {
        connected = response.lmstudio || evidence.has('lmstudio');
        blocked = response.lmstudio_blocked;
        blockedType = 'lmstudio';
        needsAuth = response.lmstudio_needs_auth;
    } else {
        // 'auto' mode with no specific model selected yet
        connected = connectedProviders.length > 0;
        if (!connected) {
            blocked = response.ollama_blocked || response.lmstudio_blocked;
            blockedType = response.ollama_blocked ? 'ollama' : 'lmstudio';
            needsAuth = response.ollama_needs_auth || response.lmstudio_needs_auth;
        }
    }

    providersBlocked = blocked;

    if (connected) {
        statusDot.className = 'status-dot connected';
        statusWrapper.title = `Connected: ${connectedProviders.join(', ')}`;
        document.getElementById('providerStatusText').textContent = `Connected to ${activeProvider === 'auto' ? connectedProviders.join(' / ') : activeProvider === 'ollama' ? 'Ollama' : 'LM Studio / compatible server'}`;
        providersAvailable = true;
        if (!modelsLoading && modelPicker.allModels.length === 0) showSetupBanner('no-models');
        else hideSetupBanner();
    } else if (needsAuth) {
        statusDot.className = 'status-dot error';
        statusWrapper.title = 'The LLM server requires an API key';
        document.getElementById('providerStatusText').textContent = 'Server found. API key needed.';
        providersAvailable = false;
        showSetupBanner('needs-auth');
    } else if (blocked) {
        statusDot.className = 'status-dot error';
        document.getElementById('providerStatusText').textContent = 'Server found. Connection permission needed.';
        statusWrapper.title = blockedType === 'ollama'
            ? 'Ollama is running but blocking the extension (CORS)'
            : 'LMStudio is running but blocking the extension (CORS)';
        providersAvailable = false;
        showSetupBanner(blockedType === 'ollama' ? 'cors-blocked-ollama' : 'cors-blocked-lmstudio');
    } else {
        statusDot.className = 'status-dot error';
        statusWrapper.title = 'No providers found';
        document.getElementById('providerStatusText').textContent = 'Start your model server to connect';
        providersAvailable = false;
        showSetupBanner();
    }

    elements.sourceLangGroup.hidden = !requiresSourceLanguage(currentSettings, modelPicker.getValue());

    // Keep the Translate button in sync once models are loaded; until then
    // loadModels controls it. Leave it alone mid-translation.
    if (!isTranslating) {
        elements.translateBtn.disabled = !providersAvailable || modelsLoading || modelPicker.allModels.length === 0;
    }
}

// Replace the banner's contents with the <template> for `type` (see popup.html).
// Cloning a template keeps the static markup out of JS and avoids innerHTML,
// which AMO's linter flags on any non-literal assignment.
const BANNER_TYPES = new Set(['no-provider', 'no-models', 'needs-auth', 'cors-blocked-ollama', 'cors-blocked-lmstudio']);

function renderBanner(banner, type) {
    const kind = BANNER_TYPES.has(type) ? type : 'no-provider';
    const tpl = document.getElementById(`banner-${kind}`);
    banner.replaceChildren();
    if (tpl) banner.appendChild(tpl.content.cloneNode(true));
}

// Show/hide first-run setup guidance banner
function showSetupBanner(type = 'no-provider') {
    let banner = document.getElementById('setup-banner');
    if (banner) {
        banner.hidden = false;
        // Update content if it already exists
        renderBanner(banner, type);
        return;
    }

    banner = document.createElement('div');
    banner.id = 'setup-banner';
    renderBanner(banner, type);

    // Insert after the model selector row
    const modelRow = elements.modelPickerEl?.closest('.row') || elements.modelPickerEl?.parentElement;
    if (modelRow) {
        modelRow.parentNode.insertBefore(banner, modelRow.nextSibling);
    } else {
        document.querySelector('.popup-body, .container, body')?.prepend(banner);
    }
}

function hideSetupBanner() {
    const banner = document.getElementById('setup-banner');
    if (banner && providersAvailable) banner.hidden = true;
}

// Render a non-empty model list: hide the setup banner, fill the picker,
// select the saved model (or the first one), and sync the status UI.
function renderModelList(models, { reselect = true } = {}) {
    hideSetupBanner();
    modelPicker.setModels(models);
    // Apply pinned now that we know the real model ids
    modelPicker.setPinned(currentSettings.pinnedModels || []);
    if (reselect) {
        const targetId = currentSettings.selectedModel && models.some(m => m.id === currentSettings.selectedModel)
            ? currentSettings.selectedModel
            : models[0].id;
        modelPicker.setValue(targetId);
    } else if (!models.some(m => m.id === modelPicker.value)) {
        // Refresh swapped the list under us; only re-pick if the current
        // selection disappeared.
        modelPicker.setValue(models[0] ? models[0].id : '');
    }
    elements.modelTrigger.disabled = false;
    // Sync the Translate button and status dot with the now-selected
    // model's provider (setValue does not fire onChange).
    updateProviderStatusUI();
}

// Load available models
async function loadModels(forceRefresh = false) {
    modelsLoading = true;
    elements.refreshModels.disabled = true;
    elements.translateBtn.disabled = true;
    elements.modelTrigger.disabled = true;
    elements.modelTriggerLabel.textContent = 'Loading models...';

    try {
        const response = await browserAPI.runtime.sendMessage({ type: 'LIST_MODELS', forceRefresh });
        if (!response) throw new Error('The extension did not respond');
        if (response.error) throw new Error(response.error);
        const models = response.models || [];
        const stale = !!response.stale;

        if (models.length === 0) {
            modelPicker.setModels([]);
            elements.modelTriggerLabel.textContent = 'No models found';
            elements.modelTrigger.disabled = false;
            elements.translateBtn.disabled = true;
            // A live listing that found nothing means the previous reachability
            // evidence (if any) no longer holds.
            if (!stale) modelProviderEvidence = null;
            return;
        }

        // Live listing succeeded → the providers that answered are reachable.
        if (!stale) modelProviderEvidence = new Set(models.map(m => m.provider));
        renderModelList(models, { reselect: true });

        if (stale) {
            // The list above is the last-known-good copy, shown instantly so
            // the popup never sits on "Loading models..." while a cold remote
            // endpoint (e.g. an Unsloth serverless model) warms up. It is usable
            // right away; now wait for the fresh fetch the background kicked
            // off and swap it in.
            modelsLoading = false;
            updateProviderStatusUI();
            let fresh = null;
            try {
                const refreshRes = await browserAPI.runtime.sendMessage({ type: 'LIST_MODELS', waitForRefresh: true });
                if (refreshRes && !refreshRes.error && refreshRes.models && refreshRes.models.length > 0) {
                    fresh = refreshRes.models;
                }
            } catch (_) { /* keep the stale list */ }

            if (fresh) {
                modelProviderEvidence = new Set(fresh.map(m => m.provider));
                const sameIds = fresh.length === models.length
                    && fresh.every((m, i) => m.id === models[i].id);
                if (sameIds) {
                    modelPicker.setModels(fresh); // keep current selection & label
                } else {
                    renderModelList(fresh, { reselect: true });
                }
            } else {
                // Fresh fetch failed or came back empty — the last-known-good
                // list stays on screen; just tell the user it may be outdated.
                showToast('Could not refresh the model list. Showing last known models.', 'error', 5000);
            }
        }
    } catch (e) {
        console.error('Failed to load models:', e);
        modelProviderEvidence = null;
        elements.modelTriggerLabel.textContent = 'Error loading models';
        elements.modelTrigger.disabled = false;
        modelPicker.setModels([]);
        elements.translateBtn.disabled = true;
        showToast('Could not load models. Check your server and refresh.', 'error');
    } finally {
        modelsLoading = false;
        elements.refreshModels.disabled = false;
        updateProviderStatusUI();
    }
}

// Save current settings
async function saveCurrentSettings() {
    currentSettings = {
        ...currentSettings,
        provider: elements.providerSelect.value,
        ollamaUrl: elements.ollamaUrl.value,
        lmstudioUrl: elements.lmstudioUrl.value,
        ollamaApiKey: elements.ollamaApiKey.value.trim(),
        lmstudioApiKey: elements.lmstudioApiKey.value.trim(),
        selectedModel: modelPicker.getValue(),
        pinnedModels: [...modelPicker.pinned],
        targetLanguage: langPicker.getValue(),
        pinnedLanguages: langPicker.pinned,
        cacheMode: elements.cacheMode ? elements.cacheMode.value : 'off',
        // Save the source language override preference
        sourceLanguage: elements.sourceLangOverride ? elements.sourceLangOverride.value : 'auto'
        // Request format, structured-output, batch/temperature tuning, glow and custom
        // prompts are managed in the full Settings page; we omit them here so the
        // background merge keeps whatever was configured there.
    };

    await browserAPI.runtime.sendMessage({
        type: 'SAVE_SETTINGS',
        settings: currentSettings
    });
}

// Reset the translate button back to its idle state
function resetTranslateButton() {
    isTranslating = false;
    elements.translateBtn.disabled = false;
    elements.translateBtn.querySelector('.btn-text').hidden = false;
    elements.translateBtn.querySelector('.btn-loading').hidden = true;
    elements.cancelBtn.hidden = true;
}

// Start translation
async function startTranslation() {
    if (isTranslating) return;

    // --- Pre-flight checks with clear error messages ---
    const model = modelPicker.getValue();
    if (!model) {
        showToast('Please select a model first', 'error');
        return;
    }

    if (!providersAvailable) {
        showToast(providersBlocked
            ? 'Your LLM provider is blocking the extension (CORS). See the setup instructions above.'
            : 'No LLM provider running. Start Ollama or LMStudio first.', 'error');
        return;
    }

    isTranslating = true;
    elements.translateBtn.disabled = true;
    elements.translateBtn.querySelector('.btn-text').hidden = true;
    elements.translateBtn.querySelector('.btn-loading').hidden = false;
    elements.cancelBtn.hidden = false;

    try {
        // Save settings first
        await saveCurrentSettings();

        // Get current tab
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });

        if (!tab || !tab.id) {
            throw new Error('No active tab found');
        }

        // Check if page is a restricted URL
        if (tab.url && (tab.url.startsWith('about:') || tab.url.startsWith('chrome:') ||
            tab.url.startsWith('moz-extension:') || tab.url.startsWith('chrome-extension:'))) {
            throw new Error('Cannot translate browser internal pages.');
        }

        // Try to inject content script
        try {
            await browserAPI.scripting.executeScript({
                target: { tabId: tab.id },
                files: ['/content.js']
            });
        } catch (injectErr) {
            debugLog('[Popup] Script injection note:', injectErr.message);
            // May already be injected or page doesn't allow scripts
        }

        // Wait for content script readiness (replaces fragile 100ms delay)
        let scriptReady = false;
        for (let i = 0; i < 15; i++) {
            try {
                const resp = await browserAPI.tabs.sendMessage(tab.id, { type: 'PING' });
                if (resp && resp.pong) {
                    scriptReady = true;
                    break;
                }
            } catch { }
            await new Promise(r => setTimeout(r, 100));
        }

        if (!scriptReady) {
            throw new Error('Could not connect to page. Try refreshing the page first.');
        }

        // Resolve source language: if auto, use the detected language we found earlier
        let finalSourceLang = currentSettings.sourceLanguage;
        if (finalSourceLang === 'auto' && detectedPageLanguage) {
            finalSourceLang = detectedPageLanguage;
        }

        // Send translation message (script is confirmed ready)
        try {
            const response = await browserAPI.tabs.sendMessage(tab.id, {
                type: 'START_TRANSLATION',
                targetLanguage: currentSettings.targetLanguage,
                sourceLanguage: finalSourceLang,
                showGlow: currentSettings.showGlow,
                maxConcurrentRequests: currentSettings.maxConcurrentRequests || 4,
                maxItemsPerBatch: currentSettings.maxItemsPerBatch || 8
            });
            if (response && response.started) {
                return; // Success! UI stays in translating state
            }
        } catch (msgErr) {
            throw new Error('Lost connection to page. Please refresh and try again.');
        }

    } catch (e) {
        console.error('Translation error:', e);
        showToast(`Error: ${e.message}`, 'error');

        // Only reset UI on error
        resetTranslateButton();
    }
}

// Cancel translation
async function cancelTranslation() {
    try {
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.id) {
            await browserAPI.tabs.sendMessage(tab.id, { type: 'CANCEL_TRANSLATION' });
        }
    } catch (e) {
        console.error('Cancel error:', e);
    }

    resetTranslateButton();
}

// Toggle translation on/off (uses cached translations if available)
async function toggleTranslation() {
    try {
        const [tab] = await browserAPI.tabs.query({ active: true, currentWindow: true });
        const response = await browserAPI.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATION' });

        // Update button text based on state
        if (response && response.showing === 'translated') {
            elements.restoreBtn.textContent = 'Original';
        } else {
            elements.restoreBtn.textContent = response?.hasCache ? 'Translated' : 'Restore';
        }
    } catch (e) {
        console.error('Toggle error:', e);
    }
}

// Setup event listeners
function setupEventListeners() {
    // Reset the button when the content script signals it's done (e.g. a
    // cache-only run that finishes near-instantly with no progress updates).
    browserAPI.runtime.onMessage.addListener((message) => {
        if (message && message.type === 'TRANSLATION_COMPLETE') {
            resetTranslateButton();
            refreshCacheCount();
        }
    });

    // Translate button
    elements.translateBtn.addEventListener('click', startTranslation);

    // Cancel button
    elements.cancelBtn.addEventListener('click', cancelTranslation);

    // Restore/Toggle button
    elements.restoreBtn.addEventListener('click', toggleTranslation);

    // Refresh models
    elements.refreshModels.addEventListener('click', async () => {
        await Promise.all([checkProviders(), loadModels(true)]);
    });

    // Toggle advanced settings
    elements.toggleAdvanced.addEventListener('click', () => {
        const isHidden = elements.advancedSection.hidden;
        elements.advancedSection.hidden = !isHidden;
        elements.toggleAdvanced.classList.toggle('active', isHidden);
        elements.toggleAdvanced.setAttribute('aria-expanded', String(isHidden));
    });

    // Floating button toggle — permission required to enable
    if (elements.floatingButton) {
        elements.floatingButton.addEventListener('change', async (e) => {
            if (e.target.checked) {
                const granted = await browserAPI.permissions.request({ origins: ['<all_urls>'] });
                if (!granted) {
                    e.target.checked = false;
                    showToast('Permission denied', 'error');
                    return;
                }
                showToast('Floating button enabled. Reload pages to activate');
            } else {
                showToast('Floating button disabled');
            }
            currentSettings.floatingButton = e.target.checked;
            await browserAPI.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: currentSettings });
            // Background decides whether content.js stays registered — auto-translate
            // may still need it even with the floating button off.
            await browserAPI.runtime.sendMessage({ type: 'SYNC_CONTENT_SCRIPT' });
            if (!e.target.checked && !currentSettings.autoTranslatePages) {
                try { await browserAPI.permissions.remove({ origins: ['<all_urls>'] }); } catch (err) {}
            }
        });
    }

    // Auto-translate-on-load toggle — permission required to enable, same
    // shared-permission bookkeeping as the floating button above. Per-language/
    // per-site exceptions still live in the full Settings page only.
    if (elements.autoTranslatePages) {
        elements.autoTranslatePages.addEventListener('change', async (e) => {
            if (e.target.checked) {
                const granted = await browserAPI.permissions.request({ origins: ['<all_urls>'] });
                if (!granted) {
                    e.target.checked = false;
                    showToast('Permission denied', 'error');
                    return;
                }
                showToast('Auto-translate enabled. Reload pages to activate');
            } else {
                showToast('Auto-translate disabled');
            }
            currentSettings.autoTranslatePages = e.target.checked;
            await browserAPI.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: currentSettings });
            await browserAPI.runtime.sendMessage({ type: 'SYNC_CONTENT_SCRIPT' });
            if (!e.target.checked && !currentSettings.floatingButton) {
                try { await browserAPI.permissions.remove({ origins: ['<all_urls>'] }); } catch (err) {}
            }
        });
    }

    if (elements.autoTranslateOptionsLink) {
        elements.autoTranslateOptionsLink.addEventListener('click', () => {
            browserAPI.runtime.openOptionsPage();
        });
    }

    if (elements.unignoreSiteBtn) {
        elements.unignoreSiteBtn.addEventListener('click', async () => {
            if (!matchedNeverSite) return;
            try {
                const res = await browserAPI.runtime.sendMessage({
                    type: 'REMOVE_AUTO_TRANSLATE_NEVER_SITE',
                    hostname: matchedNeverSite
                });
                if (res && res.sites) currentSettings.autoTranslateNeverSites = res.sites;
                elements.ignoredSiteNote.hidden = true;
                showToast('Un-ignored. Reload the page to auto-translate it.');
            } catch (e) {
                showToast('Could not update the site list', 'error');
            }
        });
    }

    // Save settings button
    elements.saveSettings.addEventListener('click', async () => {
        // Request host permission for any non-localhost server URL (opt-in).
        // Must run inside this click gesture, before any other awaits.
        const granted = await ensureHostPermissions([
            elements.ollamaUrl.value,
            elements.lmstudioUrl.value
        ]);
        await saveCurrentSettings();
        if (!granted) {
            showToast('Saved, but permission for the custom server was denied. Remote models won\'t load until you allow it.', 'error', 5000);
        } else {
            showToast('Settings saved!');
        }
        await Promise.all([checkProviders(), loadModels()]);
    });

    // (Target-language changes are handled by langPicker.onChange.)
    // (Model changes are handled by modelPicker.onChange.)

    // Open options page
    if (elements.openOptions) {
        elements.openOptions.addEventListener('click', () => {
            browserAPI.runtime.openOptionsPage();
        });
    }
    if (elements.openOptionsHeader) {
        elements.openOptionsHeader.addEventListener('click', () => {
            browserAPI.runtime.openOptionsPage();
        });
    }

    // Open translator page
    const openTranslatorBtn = document.getElementById('openTranslator');
    if (openTranslatorBtn) {
        openTranslatorBtn.addEventListener('click', () => {
            browserAPI.tabs.create({ url: browserAPI.runtime.getURL('translator/translator.html') });
        });
    }

    // Reset settings to defaults
    if (elements.resetSettings) {
        elements.resetSettings.addEventListener('click', async () => {
            currentSettings = { ...DEFAULT_SETTINGS };
            await browserAPI.runtime.sendMessage({
                type: 'SAVE_SETTINGS',
                settings: currentSettings
            });
            // Defaults turn off both all-sites features, so drop the registration.
            await browserAPI.runtime.sendMessage({ type: 'SYNC_CONTENT_SCRIPT' });
            applySettingsToUI();
            showToast('Settings reset to defaults');
        });
    }

    // Clear the translation cache
    if (elements.clearCache) {
        elements.clearCache.addEventListener('click', async (e) => {
            e.preventDefault();
            try {
                const response = await browserAPI.runtime.sendMessage({ type: 'CLEAR_CACHE' });
                if (!response?.ok) throw new Error(response?.error || 'Cache clear failed');
                await refreshCacheCount();
                showToast('Translation cache cleared');
            } catch (err) {
                console.error('Clear cache failed:', err);
                showToast(`Couldn't clear the cache: ${err.message}`, 'error');
            }
        });
    }
}

// Initialize on DOM ready
document.addEventListener('DOMContentLoaded', init);

// ============================================================================
// Resizable popup — drag the corner grip to adjust width and height.
// Uses Pointer Capture so the drag keeps working even when the cursor moves
// outside the popup window quickly. Size is persisted to localStorage.
// ============================================================================
document.addEventListener('DOMContentLoaded', () => {
    const handle = document.querySelector('.resize-handle');
    if (!handle) return;

    const MIN_W = 260, MAX_W = 720, MIN_H = 280;
    const STORAGE_KEY_W = 'popupWidth';
    const STORAGE_KEY_H = 'popupHeight';

    // Restore previously saved size
    try {
        const savedW = Number(localStorage.getItem(STORAGE_KEY_W));
        const savedH = Number(localStorage.getItem(STORAGE_KEY_H));
        if (Number.isFinite(savedW) && savedW > 0) document.body.style.width = Math.max(MIN_W, Math.min(MAX_W, savedW)) + 'px';
        if (Number.isFinite(savedH) && savedH > 0) document.body.style.height = Math.max(MIN_H, savedH) + 'px';
    } catch (_) { /* Resizing still works when a privacy browser blocks storage. */ }

    let dragging = false;
    let startX, startY, startW, startH;
    let rafId = null;       // pending animation frame
    let pendingW, pendingH; // latest values to commit on next frame

    handle.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        dragging = true;
        startX = e.clientX;
        startY = e.clientY;
        startW = document.body.offsetWidth;
        startH = document.body.offsetHeight;
        handle.setPointerCapture(e.pointerId); // keeps events firing even outside window
        handle.classList.add('dragging');
    });

    handle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        // Compute the desired size but don't write to the DOM yet
        pendingW = Math.max(MIN_W, Math.min(MAX_W, startW + (startX - e.clientX)));
        pendingH = Math.max(MIN_H, startH + (e.clientY - startY));
        // Schedule a single DOM write per animation frame (drops redundant intermediate events)
        if (!rafId) {
            rafId = requestAnimationFrame(() => {
                document.body.style.width  = pendingW + 'px';
                document.body.style.height = pendingH + 'px';
                rafId = null;
            });
        }
    });

    const stopDrag = () => {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('dragging');
        try {
            localStorage.setItem(STORAGE_KEY_W, document.body.offsetWidth);
            localStorage.setItem(STORAGE_KEY_H, document.body.offsetHeight);
        } catch (_) { /* Keep the chosen size for this popup only. */ }
    };

    handle.addEventListener('pointerup', stopDrag);
    handle.addEventListener('pointercancel', stopDrag);
});
