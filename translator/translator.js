/**
 * Translator Page Script for Local LLM Translator
 * Google Translate-like interface using local LLM backend
 */

// Use browser API with chrome fallback for Firefox compatibility
const browserAPI = typeof browser !== 'undefined' ? browser : chrome;

// ============================================================================
// Configuration
// ============================================================================

const PINNED_LANGUAGES = ['en', 'es', 'fr', 'de', 'zh', 'ja'];

const DEFAULT_SETTINGS = {
    provider: 'auto',
    ollamaUrl: 'http://localhost:11434',
    lmstudioUrl: 'http://localhost:1234',
    selectedModel: '',
    targetLanguage: 'en',
    sourceLanguage: 'auto',
    maxTokensPerBatch: 2000,
    maxItemsPerBatch: 8,
    maxConcurrentRequests: 4,
    customPrompts: {}, // per-format prompt overrides, edited on the options page
    requestFormat: 'auto',
    temperature: 0.3,
    useStructuredOutput: true,
    showGlow: false
};

// ============================================================================
// State
// ============================================================================

let currentSettings = { ...DEFAULT_SETTINGS };
let sourceLanguage = 'auto';
let targetLanguage = 'es';
let isTranslating = false;
let selectedModel = null;
let selectedModelProvider = null;

// ============================================================================
// DOM Elements
// ============================================================================

const els = {
    // Theme
    themeToggle: document.getElementById('themeToggle'),
    themeIcon: document.getElementById('themeIcon'),

    // Status & Model
    statusIndicator: document.getElementById('statusIndicator'),
    statusText: document.getElementById('statusText'),
    liveMode: document.getElementById('liveMode'),
    modelPickerEl: document.getElementById('modelPickerEl'),
    modelTrigger: document.getElementById('modelTrigger'),
    modelTriggerLabel: document.getElementById('modelTriggerLabel'),
    modelMenu: document.getElementById('modelMenu'),
    modelSearch: document.getElementById('modelSearch'),
    modelList: document.getElementById('modelList'),

    // Source
    sourceLangBtn: document.getElementById('sourceLangBtn'),
    sourceLangName: document.getElementById('sourceLangName'),
    sourceLangDropdown: document.getElementById('sourceLangDropdown'),
    sourceLangSearch: document.getElementById('sourceLangSearch'),
    sourceLangPinned: document.getElementById('sourceLangPinned'),
    sourceLangList: document.getElementById('sourceLangList'),
    sourceLangSelector: document.getElementById('sourceLangSelector'),
    sourceText: document.getElementById('sourceText'),
    charCount: document.getElementById('charCount'),
    clearBtn: document.getElementById('clearBtn'),

    // Target
    targetLangBtn: document.getElementById('targetLangBtn'),
    targetLangName: document.getElementById('targetLangName'),
    targetLangDropdown: document.getElementById('targetLangDropdown'),
    targetLangSearch: document.getElementById('targetLangSearch'),
    targetLangPinned: document.getElementById('targetLangPinned'),
    targetLangList: document.getElementById('targetLangList'),
    targetLangSelector: document.getElementById('targetLangSelector'),
    targetOutput: document.getElementById('targetOutput'),
    translationInfo: document.getElementById('translationInfo'),
    copyBtn: document.getElementById('copyBtn'),

    // Actions
    swapBtn: document.getElementById('swapBtn'),
    translateBtn: document.getElementById('translateBtn'),

    // Toast
    toast: document.getElementById('toast')
};

// ============================================================================
// Theme Management
// ============================================================================

function getSystemTheme() {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

function getCurrentTheme() {
    const applied = document.documentElement.getAttribute('data-theme');
    if (applied === 'light' || applied === 'dark') return applied;
    try {
        const stored = localStorage.getItem('translator-theme');
        if (stored === 'light' || stored === 'dark') return stored;
    } catch (_) { /* Privacy browsers may disable DOM storage. */ }
    return getSystemTheme();
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    els.themeIcon.textContent = theme === 'dark' ? '🌙' : '☀️';
    els.themeToggle.title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
}

function toggleTheme() {
    const current = getCurrentTheme();
    const next = current === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('translator-theme', next); } catch (_) { /* Keep the theme for this page only. */ }
    applyTheme(next);
}

// ============================================================================
// Language Selector
// ============================================================================

// "Detect language" sends no source language, unless the model's prompt needs
// one: then the browser's built-in detector (on this computer) picks it.
const AUTO_SOURCE_CODE = 'auto';
const AUTO_SOURCE_LABEL = 'Detect language';
const FALLBACK_SOURCE_CODE = 'en';

// Detect the language of the text with the browser's offline detector.
// Falls back to English when the detector is unsure or unavailable.
async function detectSourceLanguage(text) {
    try {
        const result = await browserAPI.i18n.detectLanguage(text);
        for (const { language } of (result && result.languages) || []) {
            if (LANGUAGES[language]) return language;
            const base = language.split('-')[0];
            if (LANGUAGES[base]) return base;
        }
    } catch (e) { /* detector unavailable: use the fallback */ }
    return FALLBACK_SOURCE_CODE;
}

function langDisplayName(code) {
    return code === AUTO_SOURCE_CODE ? AUTO_SOURCE_LABEL : (LANGUAGES[code] || code);
}

function buildLanguageSelector(type) {
    const pinnedContainer = type === 'source' ? els.sourceLangPinned : els.targetLangPinned;
    const listContainer = type === 'source' ? els.sourceLangList : els.targetLangList;
    const currentLang = type === 'source' ? sourceLanguage : targetLanguage;

    // Clear existing
    pinnedContainer.textContent = '';
    listContainer.textContent = '';

    // Source can be left unspecified — only some prompt formats use it.
    if (type === 'source') {
        const autoChip = document.createElement('button');
        autoChip.className = 'lang-chip' + (currentLang === AUTO_SOURCE_CODE ? ' active' : '');
        autoChip.textContent = AUTO_SOURCE_LABEL;
        autoChip.dataset.code = AUTO_SOURCE_CODE;
        autoChip.type = 'button';
        autoChip.addEventListener('click', () => selectLanguage(type, AUTO_SOURCE_CODE));
        pinnedContainer.appendChild(autoChip);

        const autoItem = document.createElement('button');
        autoItem.type = 'button';
        autoItem.className = 'lang-item' + (currentLang === AUTO_SOURCE_CODE ? ' active' : '');
        autoItem.dataset.code = AUTO_SOURCE_CODE;
        autoItem.dataset.name = 'detect language auto';
        const autoCodeSpan = document.createElement('span');
        autoCodeSpan.className = 'lang-code';
        autoCodeSpan.textContent = '—';
        const autoNameSpan = document.createElement('span');
        autoNameSpan.textContent = AUTO_SOURCE_LABEL;
        autoItem.appendChild(autoCodeSpan);
        autoItem.appendChild(autoNameSpan);
        autoItem.addEventListener('click', () => selectLanguage(type, AUTO_SOURCE_CODE));
        listContainer.appendChild(autoItem);
    }

    // Pinned chips
    for (const code of PINNED_LANGUAGES) {
        const name = LANGUAGES[code];
        if (!name) continue;

        const chip = document.createElement('button');
        chip.className = 'lang-chip' + (code === currentLang ? ' active' : '');
        chip.textContent = name;
        chip.dataset.code = code;
        chip.type = 'button';
        chip.addEventListener('click', () => selectLanguage(type, code));
        pinnedContainer.appendChild(chip);
    }

    // Full list (sorted alphabetically)
    const sorted = Object.entries(LANGUAGES).sort((a, b) => a[1].localeCompare(b[1]));

    for (const [code, name] of sorted) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'lang-item' + (code === currentLang ? ' active' : '');
        item.dataset.code = code;
        item.dataset.name = name.toLowerCase();

        const codeSpan = document.createElement('span');
        codeSpan.className = 'lang-code';
        codeSpan.textContent = code;

        const nameSpan = document.createElement('span');
        nameSpan.textContent = name;

        item.appendChild(codeSpan);
        item.appendChild(nameSpan);
        item.addEventListener('click', () => selectLanguage(type, code));
        listContainer.appendChild(item);
    }
}

function selectLanguage(type, code) {
    const name = langDisplayName(code);

    if (type === 'source') {
        sourceLanguage = code;
        els.sourceLangName.textContent = name;
        closeDropdown('source');
        buildLanguageSelector('source'); // Rebuild to update active states
    } else {
        targetLanguage = code;
        els.targetLangName.textContent = name;
        closeDropdown('target');
        buildLanguageSelector('target');
    }
    updateActionState();
    scheduleLiveTranslation();
}

function openDropdown(type) {
    const selector = type === 'source' ? els.sourceLangSelector : els.targetLangSelector;
    const search = type === 'source' ? els.sourceLangSearch : els.targetLangSearch;

    // Close the other dropdown
    closeDropdown(type === 'source' ? 'target' : 'source');

    selector.classList.add('open');
    (type === 'source' ? els.sourceLangBtn : els.targetLangBtn).setAttribute('aria-expanded', 'true');
    search.value = '';
    filterLanguages(type, '');

    // Focus search after a tick (for animation)
    requestAnimationFrame(() => search.focus());
}

function closeDropdown(type) {
    const selector = type === 'source' ? els.sourceLangSelector : els.targetLangSelector;
    selector.classList.remove('open');
    (type === 'source' ? els.sourceLangBtn : els.targetLangBtn).setAttribute('aria-expanded', 'false');
}

function toggleDropdown(type) {
    const selector = type === 'source' ? els.sourceLangSelector : els.targetLangSelector;
    if (selector.classList.contains('open')) {
        closeDropdown(type);
    } else {
        openDropdown(type);
    }
}

function filterLanguages(type, query) {
    const listContainer = type === 'source' ? els.sourceLangList : els.targetLangList;
    const items = listContainer.querySelectorAll('.lang-item');
    const q = query.toLowerCase().trim();

    for (const item of items) {
        const name = item.dataset.name;
        const code = item.dataset.code;
        const matches = !q || name.includes(q) || code.includes(q);
        item.classList.toggle('hidden', !matches);
    }
}

// ============================================================================
// Swap Languages
// ============================================================================

function swapLanguages() {
    // Target must stay a concrete language — nothing sensible to swap into it
    // when source is unspecified.
    if (sourceLanguage === AUTO_SOURCE_CODE) {
        showToast('Pick a specific source language first', 'error');
        return;
    }

    const tmpLang = sourceLanguage;
    sourceLanguage = targetLanguage;
    targetLanguage = tmpLang;

    els.sourceLangName.textContent = langDisplayName(sourceLanguage);
    els.targetLangName.textContent = langDisplayName(targetLanguage);

    // Move translation output to source input
    const outputEl = els.targetOutput.querySelector('.translated-text');
    if (outputEl) {
        els.sourceText.value = outputEl.textContent;
        els.targetOutput.textContent = '';
        const placeholder = document.createElement('span');
        placeholder.className = 'placeholder-text';
        placeholder.textContent = 'Translation will appear here...';
        els.targetOutput.appendChild(placeholder);
        els.copyBtn.hidden = true;
        els.translationInfo.textContent = '';
        updateCharCount();
    }

    buildLanguageSelector('source');
    buildLanguageSelector('target');
    scheduleLiveTranslation();
}

// ============================================================================
// Translation
// ============================================================================

// Live mode: translate 1 second after typing stops. One request runs at a time;
// when it finishes, the latest text is sent if it changed meanwhile.
const LIVE_DELAY_MS = 1000;
let liveTimer = null;
let lastTranslatedKey = '';

function translationKey() {
    return [els.sourceText.value.trim(), sourceLanguage, targetLanguage, selectedModel].join('\u0000');
}

function isLive() {
    return els.liveMode.getAttribute('aria-pressed') === 'true';
}

function setLive(on) {
    els.liveMode.setAttribute('aria-pressed', String(on));
}

function scheduleLiveTranslation() {
    if (!isLive()) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
        liveTimer = null;
        runLiveTranslation();
    }, LIVE_DELAY_MS);
}

function runLiveTranslation() {
    // A running request picks up the newest text when it finishes (see translateText).
    if (!isLive() || isTranslating) return;
    if (!els.sourceText.value.trim() || translationKey() === lastTranslatedKey) return;
    translateText();
}

async function translateText() {
    const rawText = els.sourceText.value;
    const text = rawText.trim();
    if (!text || isTranslating) return;

    if (!selectedModel) {
        showTranslationError('No model available. Start Ollama or LMStudio and reload.');
        return;
    }

    isTranslating = true;
    setTranslatingUI(true);
    lastTranslatedKey = translationKey();

    let requestSource = sourceLanguage;
    if (sourceLanguage === AUTO_SOURCE_CODE && requiresSourceLanguage(currentSettings, selectedModel)) {
        requestSource = await detectSourceLanguage(text);
        els.sourceLangName.textContent = `${LANGUAGES[requestSource]} (detected)`;
    }

    // Closing this page closes the port, which makes the background abort the request.
    const runId = crypto.randomUUID();
    const port = browserAPI.runtime.connect({ name: `translation:${runId}` });

    try {
        const leadingSpace = rawText.match(/^\s*/)[0];
        const trailingSpace = rawText.match(/\s*$/)[0];

        // Build a single text item for the background script
        const textItems = [{ id: 0, text: text }];

        const response = await browserAPI.runtime.sendMessage({
            type: 'TRANSLATE',
            runId,
            texts: textItems,
            targetLanguage: targetLanguage,
            sourceLanguage: requestSource
        });

        if (!response) throw new Error('The extension did not respond. Try translating again.');
        if (response.error) {
            throw new Error(response.error);
        }

        const translations = response.translations || [];
        if (translations[0]?.error) throw new Error(translations[0].error);
        if (translations.length > 0 && translations[0].text) {
            const trimmedTranslation = (translations[0].text || '').trim();
            
            // For spaceless languages (Japanese, Chinese, etc.), add spacing when translating
            // to spaced languages if there was no original spacing
            let effectiveTrailingSpace = trailingSpace;
            if (!effectiveTrailingSpace && trimmedTranslation) {
                const hasCJK = /[\u3000-\u9fff\uff00-\uffef]/.test(rawText);
                if (hasCJK) {
                    effectiveTrailingSpace = ' ';
                }
            }

            const processedText = leadingSpace + trimmedTranslation + effectiveTrailingSpace;
            showTranslation(processedText);
        } else {
            showTranslationError('No translation returned');
        }
    } catch (e) {
        console.error('Translation error:', e);
        showTranslationError(e.message);
    } finally {
        port.disconnect();
        isTranslating = false;
        setTranslatingUI(false);
        // Live mode: if the text changed while this ran and no timer is waiting, send it now.
        if (!liveTimer) runLiveTranslation();
    }
}

function setTranslatingUI(translating) {
    updateActionState();
    els.translateBtn.querySelector('.btn-text').hidden = translating;
    els.translateBtn.querySelector('.btn-loading').hidden = !translating;
    els.targetOutput.setAttribute('aria-busy', String(translating));
    els.sourceText.readOnly = translating;
    els.clearBtn.disabled = translating;
    els.sourceLangBtn.disabled = translating;
    els.targetLangBtn.disabled = translating;
    els.copyBtn.disabled = translating;
    closeDropdown('source');
    closeDropdown('target');
    els.translationInfo.textContent = translating ? 'Your model is translating…' : els.translationInfo.textContent;
}

function updateActionState() {
    els.translateBtn.disabled = isTranslating || !selectedModel || !els.sourceText.value.trim();
    els.swapBtn.disabled = isTranslating || sourceLanguage === AUTO_SOURCE_CODE;
}

function showTranslation(text) {
    els.targetOutput.textContent = '';
    const span = document.createElement('span');
    span.className = 'translated-text';
    span.textContent = text;
    els.targetOutput.appendChild(span);
    els.copyBtn.hidden = false;
    els.translationInfo.textContent = `${langDisplayName(sourceLanguage)} → ${langDisplayName(targetLanguage)}`;
}

function showTranslationError(message) {
    els.targetOutput.textContent = '';
    const span = document.createElement('span');
    span.className = 'placeholder-text';
    span.style.color = 'var(--red)';
    span.textContent = `Error: ${message}`;
    els.targetOutput.appendChild(span);
    els.copyBtn.hidden = true;
    els.translationInfo.textContent = '';
}

// ============================================================================
// Copy to Clipboard
// ============================================================================

function copyTranslation() {
    const outputEl = els.targetOutput.querySelector('.translated-text');
    if (!outputEl) return;

    navigator.clipboard.writeText(outputEl.textContent).then(() => {
        showToast('Copied to clipboard!');
    }).catch(() => {
        showToast('Failed to copy', 'error');
    });
}

// ============================================================================
// Character Count
// ============================================================================

function updateCharCount() {
    const len = els.sourceText.value.length;
    els.charCount.textContent = `${len} character${len !== 1 ? 's' : ''}`;
    els.clearBtn.hidden = len === 0;
    updateActionState();
}

function resetOutput() {
    els.targetOutput.replaceChildren();
    const placeholder = document.createElement('span');
    placeholder.className = 'placeholder-text';
    placeholder.textContent = 'Translation will appear here…';
    els.targetOutput.appendChild(placeholder);
    els.copyBtn.hidden = true;
    els.translationInfo.textContent = '';
    lastTranslatedKey = '';
}

function clearSource() {
    els.sourceText.value = '';
    resetOutput();
    updateCharCount();
    els.sourceText.focus();
}

// ============================================================================
// Provider Status
// ============================================================================

async function checkStatus() {
    const dot = els.statusIndicator.querySelector('.status-dot');

    try {
        await loadSettings();
        const response = await browserAPI.runtime.sendMessage({ type: 'DETECT_PROVIDERS' });
        const providerSetting = currentSettings.provider; // 'auto', 'ollama', 'lmstudio'

        let activeProvider = providerSetting;
        if (activeProvider === 'auto' && selectedModelProvider) {
            activeProvider = selectedModelProvider;
        }

        let connected = false;
        let blocked = false;
        let blockedType = ''; // 'ollama' or 'lmstudio'
        const connectedProviders = [];

        if (response.ollama) connectedProviders.push('Ollama');
        if (response.lmstudio) connectedProviders.push('LMStudio');

        if (activeProvider === 'ollama') {
            connected = response.ollama;
            blocked = response.ollama_blocked;
            blockedType = 'ollama';
        } else if (activeProvider === 'lmstudio') {
            connected = response.lmstudio;
            blocked = response.lmstudio_blocked;
            blockedType = 'lmstudio';
        } else {
            // 'auto' mode with no specific model selected yet
            connected = connectedProviders.length > 0;
            if (!connected) {
                blocked = response.ollama_blocked || response.lmstudio_blocked;
                blockedType = response.ollama_blocked ? 'ollama' : 'lmstudio';
            }
        }

        if (connected) {
            dot.className = 'status-dot connected';
            els.statusText.textContent = connectedProviders.join(' + ');
            els.statusIndicator.title = `Connected: ${connectedProviders.join(', ')}`;
        } else if (blocked) {
            dot.className = 'status-dot error';
            els.statusText.textContent = 'CORS Blocked';
            els.statusIndicator.title = blockedType === 'ollama'
                ? 'Ollama is running but blocking the extension (CORS). Enable CORS in Ollama.'
                : 'LMStudio is running but blocking the extension (CORS). Enable CORS in LMStudio Developer settings.';
        } else {
            dot.className = 'status-dot error';
            els.statusText.textContent = 'No provider';
            els.statusIndicator.title = 'No LLM providers found. Start Ollama or LMStudio.';
        }
    } catch (e) {
        dot.className = 'status-dot error';
        els.statusText.textContent = 'Error';
        els.statusIndicator.title = 'Error connecting to extension background';
    }
}

// ============================================================================
// Model Loading & Auto-Selection
// ============================================================================

/**
 * Smart model auto-selection priority:
 * 1. "translategemma-4b-it" (LMStudio name)
 * 2. "translategemma" (Ollama name)
 * 3. Any model containing "translategemma"
 * 4. Any model with "translat" in the name
 * 5. First available model
 */
function autoSelectModel(models) {
    if (!models || models.length === 0) return null;

    const exact4b = models.find(m => m.id.toLowerCase() === 'translategemma-4b-it');
    if (exact4b) return exact4b;

    const exactTG = models.find(m => m.id.toLowerCase() === 'translategemma');
    if (exactTG) return exactTG;

    const containsTG = models.find(m => m.id.toLowerCase().includes('translategemma'));
    if (containsTG) return containsTG;

    const containsTranslat = models.find(m => m.id.toLowerCase().includes('translat'));
    if (containsTranslat) return containsTranslat;

    return models[0];
}

// Same searchable, pinnable model picker as the popup (picker.js).
let allModels = [];
const modelPicker = createPicker({
    els: {
        picker: els.modelPickerEl,
        trigger: els.modelTrigger,
        label: els.modelTriggerLabel,
        menu: els.modelMenu,
        search: els.modelSearch,
        list: els.modelList,
    },
    getItems: () => allModels,
    getId: (m) => m.id,
    getName: (m) => m.name || m.id,
    restGroupLabel: 'All models',
    emptyText: () => allModels.length === 0 ? 'No models available' : 'No models match your search',
    labelFor: (id) => {
        const m = allModels.find(x => x.id === id);
        return m ? (m.name || m.id) : (id || 'Select a model');
    },
    decorateOption: (li, m) => {
        const badge = document.createElement('span');
        badge.className = `model-provider-badge model-provider-badge--${m.provider}`;
        badge.textContent = m.provider;
        li.appendChild(badge);
    },
});

function selectModel(model) {
    selectedModel = model.id;
    selectedModelProvider = model.provider;
    modelPicker.setValue(model.id);
    els.modelTrigger.title = `Model: ${model.id} (${model.provider})`;
}

function initModelPicker() {
    modelPicker.onChange = async (id) => {
        const model = allModels.find(m => m.id === id);
        if (!model) return;
        selectModel(model);
        currentSettings.selectedModel = id;
        // The background reads the model from saved settings, so save before
        // allowing a translation with it.
        els.translateBtn.disabled = true;
        await browserAPI.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: { selectedModel: id } });
        updateActionState();
        scheduleLiveTranslation();
    };
    modelPicker.onPinnedChange = async (pinned) => {
        currentSettings.pinnedModels = pinned;
        await browserAPI.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: { pinnedModels: pinned } });
    };
    modelPicker.init();
}

async function loadModels() {
    els.modelTrigger.disabled = true;
    els.modelTriggerLabel.textContent = 'Loading models...';

    try {
        const response = await browserAPI.runtime.sendMessage({ type: 'LIST_MODELS' });
        if (response.error) throw new Error(response.error);
        allModels = response.models || [];
        const ids = new Set(allModels.map(m => m.id));
        modelPicker.setPinned((currentSettings.pinnedModels || []).filter(id => ids.has(id)));

        if (allModels.length === 0) {
            els.modelTriggerLabel.textContent = 'No models';
            els.modelTrigger.title = 'No models found. Make sure Ollama or LMStudio has models loaded.';
            selectedModel = null;
            return;
        }

        // Use settings model if it exists in the list, otherwise auto-select
        let chosen = null;
        if (currentSettings.selectedModel) {
            chosen = allModels.find(m => m.id === currentSettings.selectedModel);
        }
        if (!chosen) {
            chosen = autoSelectModel(allModels);
        }

        if (chosen) {
            selectModel(chosen);
            els.modelTrigger.disabled = false;

            // Request format is derived from the model automatically (requestFormat: 'auto')
            // by the background script, so there is nothing to set here.

            if (currentSettings.selectedModel !== chosen.id) {
                // Save the auto-selected model so background.js uses it
                currentSettings.selectedModel = chosen.id;
                await browserAPI.runtime.sendMessage({
                    type: 'SAVE_SETTINGS',
                    settings: { selectedModel: chosen.id }
                });
            }
        }
    } catch (e) {
        console.error('Failed to load models:', e);
        els.modelTriggerLabel.textContent = 'Error';
        els.modelTrigger.title = 'Failed to load models';
    } finally {
        updateActionState();
    }
}

// ============================================================================
// Settings
// ============================================================================

async function loadSettings() {
    try {
        const response = await browserAPI.runtime.sendMessage({ type: 'GET_SETTINGS' });
        if (response.settings) {
            currentSettings = { ...DEFAULT_SETTINGS, ...response.settings };
        }
    } catch (e) {
        console.error('Failed to load settings:', e);
    }
    return currentSettings;
}

// ============================================================================
// Toast
// ============================================================================

function showToast(message, type = 'success') {
    const toast = els.toast;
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
    }, 2500);
}

// ============================================================================
// Event Listeners
// ============================================================================

function setupEventListeners() {
    document.getElementById('openSettings').addEventListener('click', () => browserAPI.runtime.openOptionsPage());
    for (const type of ['source', 'target']) {
        const dropdown = type === 'source' ? els.sourceLangDropdown : els.targetLangDropdown;
        const trigger = type === 'source' ? els.sourceLangBtn : els.targetLangBtn;
        dropdown.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                closeDropdown(type);
                trigger.focus();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const buttons = [...dropdown.querySelectorAll('button:not(.hidden)')];
                const index = buttons.indexOf(document.activeElement);
                const next = e.key === 'ArrowDown' ? index + 1 : index - 1;
                buttons[(next + buttons.length) % buttons.length]?.focus();
            }
        });
    }
    // Theme toggle
    els.themeToggle.addEventListener('click', toggleTheme);

    // Language selector buttons
    els.sourceLangBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDropdown('source');
    });
    els.targetLangBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDropdown('target');
    });

    // Language search
    els.sourceLangSearch.addEventListener('input', (e) => {
        filterLanguages('source', e.target.value);
    });
    els.targetLangSearch.addEventListener('input', (e) => {
        filterLanguages('target', e.target.value);
    });

    // Prevent dropdown close when clicking inside
    els.sourceLangDropdown.addEventListener('click', (e) => e.stopPropagation());
    els.targetLangDropdown.addEventListener('click', (e) => e.stopPropagation());

    // Close dropdowns on outside click
    document.addEventListener('click', () => {
        closeDropdown('source');
        closeDropdown('target');
    });

    // Swap
    els.swapBtn.addEventListener('click', swapLanguages);

    // Translate
    els.translateBtn.addEventListener('click', translateText);

    // Ctrl+Enter to translate
    els.sourceText.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            if (!els.translateBtn.disabled) translateText();
        }
    });

    // Character count
    els.sourceText.addEventListener('input', () => {
        updateCharCount();
        // A detected language belongs to the old text; show "Detect language" again.
        if (sourceLanguage === AUTO_SOURCE_CODE) els.sourceLangName.textContent = AUTO_SOURCE_LABEL;
        // Live mode: empty input means an empty translation, like the input.
        if (isLive() && !els.sourceText.value.trim() && !isTranslating) resetOutput();
        scheduleLiveTranslation();
    });

    els.liveMode.addEventListener('click', async () => {
        const on = !isLive();
        setLive(on);
        currentSettings.translatorLiveMode = on;
        scheduleLiveTranslation();
        await browserAPI.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: { translatorLiveMode: on } });
    });

    // Clear
    els.clearBtn.addEventListener('click', clearSource);

    // Copy
    els.copyBtn.addEventListener('click', copyTranslation);
}

// ============================================================================
// Initialization
// ============================================================================

async function init() {
    // Apply theme
    const theme = getCurrentTheme();
    applyTheme(theme);

    // Load settings to get user preferences
    await loadSettings();

    // Set initial languages from settings, fallback to defaults
    if (currentSettings.sourceLanguage && currentSettings.sourceLanguage !== 'auto' && LANGUAGES[currentSettings.sourceLanguage]) {
        sourceLanguage = currentSettings.sourceLanguage;
    }
    if (currentSettings.targetLanguage && LANGUAGES[currentSettings.targetLanguage]) {
        targetLanguage = currentSettings.targetLanguage;
    }

    // Make sure source and target are different
    if (sourceLanguage === targetLanguage) {
        targetLanguage = sourceLanguage === 'en' ? 'es' : 'en';
    }

    // Update UI
    els.sourceLangName.textContent = langDisplayName(sourceLanguage);
    els.targetLangName.textContent = langDisplayName(targetLanguage);

    // Build language selectors
    buildLanguageSelector('source');
    buildLanguageSelector('target');

    setLive(!!currentSettings.translatorLiveMode);

    // Setup events
    setupEventListeners();

    // Check provider status & load models
    initModelPicker();
    await Promise.all([checkStatus(), loadModels()]);

    // Update char count
    updateCharCount();
}

document.addEventListener('DOMContentLoaded', init);
