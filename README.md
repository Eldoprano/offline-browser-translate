<h1 align="center">
  <img src="assets/logo.png" width="48" valign="middle"> Local LLM Translator
</h1>

A privacy-focused browser extension that translates web pages using your own model server (Ollama or an OpenAI-compatible server). **Local by default, with no analytics.** If you configure a remote server or a server-side cloud model, your text leaves this device.

[![Get the Add-on](https://extensionworkshop.com/assets/img/documentation/publish/get-the-addon-178x60px.dad84b42.png)](https://addons.mozilla.org/en-GB/firefox/addon/local-llm-translator/)

## Features

- 🔒 **Local by default** - Translate with models running on your own machine via Ollama or LMStudio
- 🎯 **Smart Prioritization** - Visible content and headings are translated first
- 🌍 **Many Languages** - Supports many many languages :3
- ⚡ **Translation Cache** - Optional: translate identical text once and reuse it (great for forums). Off by default; stored locally with a session-only or persistent mode
- 📖 **Glossary** - Force consistent translations for proper nouns and UI labels via a user-supplied dictionary
- 🚀 **Auto-Translate** - Optional: translate foreign-language pages the moment they load, with per-language and per-site exclusions

## Requirements

You need one of these running locally:

- **[Ollama](https://ollama.ai/)** (default: `http://localhost:11434`)
- **[LMStudio](https://lmstudio.ai/)** (default: `http://localhost:1234`)
- **Any OpenAI-compatible server** — [llama.cpp](https://github.com/ggml-org/llama.cpp)'s `llama-server`, [vLLM](https://github.com/vllm-project/vllm), [Unsloth](https://unsloth.ai), etc. Put the server's base URL (e.g. `http://localhost:8080`) in the **LMStudio / OpenAI-compatible URL** field; a trailing `/v1` is tolerated and stripped automatically. Servers that require authentication (Unsloth does) take an API key in the **OpenAI-compatible API key** field, sent as a `Bearer` token

With a translation-capable model loaded (e.g. `TranslateGemma`, `tencent.hunyuan-mt`, `qwen3`, etc.)

## Installation

### Firefox / Mullvad Browser

Firefox **140 ESR or newer** is the supported desktop baseline, including Mullvad releases based on Firefox 140. Allow the extension to run in private windows when using Mullvad's always-private browsing mode. Cache and appearance preferences degrade gracefully if the browser blocks storage; translation does not require IndexedDB or DOM localStorage.
1. Go to `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on**
3. Select the `manifest.json` file

### Chrome / Chromium
1. Go to `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked**
4. Select the extension folder

**Coming Soon:** Extension in Chrome Web Store

## Preview

<p align="center">
  <img src="assets/translating.png" width="600" alt="Extension Screenshot">
</p>

## Usage

1. Click the extension icon
2. Select a model from the dropdown
3. Choose your target language
4. Click **Translate Page**

The extension will:
- Extract all visible text from the page
- Prioritize headings and visible content
- Translate in batches with progress percentage
- Auto-translate new content (infinite scroll)

## Privacy

This extension is designed to be privacy-focused:

- ✅ Uses local model servers by default; custom remote servers require host permission
- ✅ No analytics or tracking
- ✅ No data collection
- ✅ Only `localhost` and IPv4 loopback host permissions by default; all-site features and custom hosts are opt-in
- ✅ The translation cache is **off by default**. When enabled it is stored **locally** (in memory, or IndexedDB for the persistent mode) and never leaves your machine; it can be set to clear on browser close, turned off, or cleared at any time

## Settings

Click **Advanced Settings** to configure:

| Setting | Description |
|---------|-------------|
| Provider | Auto-detect, Ollama only, or LMStudio only |
| URLs | Custom endpoints for Ollama/LMStudio |
| API keys | Optional per-server bearer tokens, for servers that require auth (e.g. Unsloth) |
| Max tokens/items per batch | Control batch sizes |
| Temperature | Model creativity (lower = more consistent) |
| Request Format (*work in progress*) | Default JSON, Hunyuan-MT, Simple, or Custom |
| Show Glow | Toggle visual indicator on translated text |
| Cache translations | Reuse stored translations for identical text — *off* (default), *until browser close*, or *across sessions*; includes a "Clear cache" button |
| Automatically translate pages | Translate foreign-language pages on load, with never-lists for languages and sites — *off* by default |

## Auto-Translate

By default nothing is translated until you ask for it. Turn on **Options → Auto-Translate → Automatically translate pages** and a page is instead translated as soon as it loads, whenever it declares a language other than your target language.

- **Undeclared pages are left alone.** The language is read from the page's `lang` attribute (or a `content-language` meta tag). Pages that declare nothing are skipped rather than guessed at — a wrong guess would spend real inference time making a page you can already read worse.
- **Only top-level pages.** Iframes are skipped, so ads and embedded widgets don't multiply the request count.
- **Escape hatches while it runs.** A small bar appears in the corner with **Stop** (halt and put the original text back) and **Never on this site** (same, plus adds the site to the exclusion list).
- **Exclusions.** Keep a list of languages you already read, and a list of sites to leave alone. Site entries cover subdomains, so `example.com` also excludes `news.example.com`.

This needs permission to run on all websites, since the extension has to be present on a page before you have asked for anything. Bear in mind that every page you open now costs a full translation run on your own hardware.

## Translation Cache

To avoid re-translating the same text over and over (forum boilerplate, menus, usernames, repeated phrases), translations can be cached locally and reused — both later on the same page and across other pages. It is **off by default**; enable it in Options or the popup's Advanced Settings.

- **Modes (Options → Translation Cache):**
  - **Don't cache** (default) — every segment is translated fresh.
  - **Until I close the browser** — source text and translations stay in browser memory (`storage.session`), including across background-worker restarts. They are cleared when the browser closes or the extension is reloaded. If session storage is unavailable, the cache lasts only as long as the background context. No translations are written to disk in this mode.
  - **Keep across sessions** — cache persists on disk (IndexedDB) until you clear it. Best for repeatedly visiting the same sites. Hardened browsers that block IndexedDB (e.g. Mullvad/Tor-based Firefox) disable this option automatically and fall back to the in-memory session cache.
- **What's cached:** both the original source text (in the key) and its translated output, stored locally. Private tabs bypass the shared cache entirely.
- **How it's keyed:** by source text, provider, server URL, model, source and target language, request format, prompt template, structured-output mode, temperature, context size, reasoning effort, and glossary. Changing these settings requires a fresh translation. The server can change a model behind the same name; clear the cache after replacing model weights.
- **De-duplication:** within a single page, identical strings are translated only once and the result is reused for every occurrence (this happens regardless of cache mode).
- **Clearing:** use **Clear cache** to erase both session and persistent entries. Turning caching off stops reuse; it does not delete existing entries. An in-flight request cannot restore entries after a clear. Session storage is bounded to 2,000 entries and one million characters; persistent storage has a soft entry cap. Updates and browser startup remove legacy disk-backed session caches when session mode is selected.

## Glossary

Load a TSV dictionary (Options → Glossary) to pin translations for specific terms. Each line is `source<TAB>translation`; leave the second column empty to keep the term untranslated. Matching is case-sensitive. A `#target: ja` line declares the language the glossary translates into — the glossary is then only applied when that target language is selected (recommended, since a glossary maps terms into one specific language).

It works at two levels:

- **Inside sentences** — glossary terms found in the text being translated are injected into the prompt as hard hints, so the model keeps proper nouns consistent (e.g. *The Companions* → *同胞団* everywhere). Only matching terms are sent, so a large dictionary is fine.
- **Whole segments** — when a segment consists *entirely* of a glossary term, the mapping is applied directly and the model is skipped. This is the reliable way to fix short context-free labels that small models mangle — e.g. add `About<TAB>概要` and the nav heading "About" always becomes "概要" instead of the broken "について".

Whole-segment matches take priority over the translation cache, and loading or clearing a glossary wipes the cache (the same source text now translates differently). Note: models with a fixed prompt format (TranslateGemma, Hunyuan-MT) only get the whole-segment treatment — injecting instruction blocks into their prompts corrupts their output. See `examples/` for a sample dictionary.

## File Structure

```
├── manifest.json      # Extension manifest (MV3)
├── background.js      # Background script (LLM API, settings)
├── content.js         # Content script (DOM manipulation)
├── popup/
│   ├── popup.html     # Popup UI
│   ├── popup.css      # Styles (Everforest Dark theme)
│   └── popup.js       # Popup logic
└── icons/             # Extension icons
```

## Development

The shipped extension is vanilla JavaScript with no runtime dependencies or bundler. Development dependencies are used only for automated tests:

- Pure vanilla JavaScript
- No external libraries
- No bundler required
- Works directly in the browser

### Automated tests

First-time setup:

```sh
npm ci
npx playwright install chromium
```

Then run **`npm test`** after changes. No running LLM, GPU, API key, or paid service is needed.

Install Firefox 140+ locally too. Selenium downloads Mozilla's geckodriver on its first run; set `GECKODRIVER` to an existing driver path for an offline setup. Every test uses a disposable browser profile, never your normal Firefox or Mullvad profile.

- `npm run test:unit` checks cache privacy and isolation, private-tab handling, prompt overrides, source-language requirements, timeout handling, host permissions, and server-specific model caching.
- `npm run test:firefox` installs the real Firefox extension and checks the popup, translator, settings persistence, page translation/restoration, session caching, and private-request handling.
- `npm run test:chromium` runs the complementary Chromium extension checks. `npm run test:browser` runs Firefox first, then Chromium.
- `npm run test:ui` opens Playwright's interactive runner. Failed browser tests save screenshots and traces in `test-results/`; use `npx playwright show-report` to inspect the report.

On Linux, run the same suite against an installed Mullvad binary or a Firefox profile with storage restrictions:

```sh
FIREFOX_BINARY=/usr/lib/mullvad-browser/mullvadbrowser.real npm run test:firefox
FIREFOX_BLOCK_STORAGE=1 npm run test:firefox
```

Adjust the Mullvad path for your installation; use its browser binary, not a launcher that opens your regular profile. The test enables private-window access only for the temporary test add-on. Firefox checkpoints each completed check to `test-results-firefox/` and saves screenshots on failure. Some Firefox builds exempt extension origins from global storage preferences; unit tests explicitly simulate denied storage APIs as well.

GitHub Actions checks Firefox 140, current Firefox ESR, restricted-storage Firefox, and Chromium on pushes and pull requests, with ten-minute job limits and failure artifacts. These checks cover extension behaviour, not model quality or every provider's CORS configuration. A real-model smoke check is still recommended before a store release. Mullvad can be tested locally with the command above; the CI Firefox variants do not establish full Mullvad compatibility.

### Packaging a release

`./build.sh` writes store-ready zips to `dist/`. The code is copied verbatim;
the only thing it changes is `manifest.json`, because the two stores disagree
about one key: Chrome MV3 only understands `background.service_worker`, Firefox
MV3 only `background.scripts`, and each warns about the other. The committed
manifest keeps both so a plain checkout loads in either browser, and the script
drops the irrelevant one per target.

Validate the Firefox package the same way AMO does:

```
npx web-ext lint --source-dir dist/firefox
```

### Debug Logging

Enable **"Enable debug logging"** in Options → Output Settings, then Save.

To view logs, go to `about:debugging#/runtime/this-firefox`, find **Local LLM Translator**, and click **Inspect** — messages with `[Background]` prefix appear in the Console tab.

## License

MIT
