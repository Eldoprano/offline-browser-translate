<h1 align="center">
  <img src="assets/logo.png" width="48" valign="middle"> Local LLM Translator
</h1>

A browser extension that translates web pages with a model running on your own computer. Your text goes only to the model server you choose. Nothing is tracked, and nothing you translate is saved unless you turn on the cache.

[![Get the Add-on](https://extensionworkshop.com/assets/img/documentation/publish/get-the-addon-178x60px.dad84b42.png)](https://addons.mozilla.org/en-GB/firefox/addon/local-llm-translator/)

<p align="center">
  <img src="assets/translating.png" width="600" alt="A page being translated">
</p>

## Features

- 🔒 **Local**: works with Ollama, LM Studio, or any OpenAI-compatible server
- 🎯 **Visible text first**: headings and what is on screen get translated before the rest
- 🌍 **Many languages**: supports many many languages :3
- 📝 **Translator page**: paste text and translate it, like a small local Google Translate
- 🚀 **Auto-translate**: optional, translates foreign pages as they load
- ⚡ **Cache**: optional, reuses translations of repeated text
- 📖 **Glossary**: forces fixed translations for names and labels

## Requirements

One of these, running locally, with a translation model loaded (for example TranslateGemma, Hunyuan-MT or Qwen3):

- **[Ollama](https://ollama.com/)**, default `http://localhost:11434`
- **[LM Studio](https://lmstudio.ai/)**, default `http://localhost:1234`
- **Any OpenAI-compatible server**, such as llama.cpp's `llama-server`, vLLM or Unsloth. Put its URL in the **LM Studio / OpenAI-compatible URL** field. If the server needs an API key, put it in the matching **API key** field.

## Installation

### Firefox and Mullvad Browser

Needs Firefox 128 or newer (Tor Browser 14 and later, Mullvad Browser 14 and later). In Mullvad, allow the extension to run in private windows.

1. Go to `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on**
3. Select `manifest.json`

### Chrome and Chromium

1. Go to `chrome://extensions`
2. Turn on **Developer mode**
3. Click **Load unpacked** and select the extension folder

A Chrome Web Store version is coming.

## Usage

1. Click the extension icon
2. Pick a model and a target language
3. Click **Translate page**

New text that appears later, for example on infinite scroll, is translated too. Click **Original** to get the page back.

## Privacy

- No analytics, no tracking, no data collection.
- By default the extension can only reach `localhost` and `127.0.0.1`. Other servers and all-site features ask for permission first.
- If you set a remote server or a cloud model, your text goes there.
- The cache is off by default. When on, it stays on your computer.

## Auto-translate

Off by default. Turn it on in **Settings → Auto-Translate**.

- Only pages that declare their language (the `lang` attribute) are translated. Pages that declare none are left alone.
- Iframes are skipped, so ads and widgets do not cost extra requests.
- While it runs, a small bar offers **Stop** and **Never on this site**.
- You can list languages you already read and sites to skip. `example.com` also covers `news.example.com`.

It needs permission to run on all websites. Every page you open then costs a translation run on your own hardware.

## Cache

Off by default. Set it in **Settings → Cache**:

- **Don't cache**: every text is translated fresh.
- **Until I close the browser**: kept in memory, never written to disk.
- **Keep across sessions**: saved to disk until you clear it. Browsers that block this, like Mullvad, use the memory mode instead.

The cache stores the original text and its translation. A cached translation is only reused when the model, languages and prompt settings match. If you replace a model's files under the same name, clear the cache. **Clear cache** removes everything.

## Glossary

Load a TSV file in **Settings → Experimental → Glossary**. Each line is `source<TAB>translation`. Leave the translation empty to keep a term as it is. Add a `#target: ja` line to use the glossary only for that target language. See `examples/` for a sample.

- Terms found inside a sentence are sent to the model as hints, so names stay the same everywhere.
- Text that is exactly a glossary term skips the model. This fixes short labels that small models get wrong, for example `About<TAB>概要`.

Models with a fixed prompt format (TranslateGemma, Hunyuan-MT) only get the second kind.

## Development

Plain JavaScript, no build step and no runtime dependencies. npm is only for the tests.

```
├── manifest.json
├── background.js     # Model requests, settings, cache
├── content.js        # Reads and replaces page text
├── cache.js          # Translation cache
├── languages.js      # Languages and model formats
├── popup/            # Toolbar popup
├── options/          # Settings page
├── translator/       # Translator page
└── tests/
```

### Tests

```sh
npm ci
npx playwright install chromium
npm test
```

No model or GPU is needed; the tests use a fake server and a throwaway browser profile.

- `npm run test:unit`: cache, prompts, permissions, model lists
- `npm run test:firefox`: installs the extension in a real Firefox and translates a test page
- `npm run test:chromium`: the same checks in Chromium

To test with Mullvad, or with storage blocked:

```sh
FIREFOX_BINARY=/usr/lib/mullvad-browser/mullvadbrowser.real npm run test:firefox
FIREFOX_BLOCK_STORAGE=1 npm run test:firefox
```

### Release

`./build.sh` writes store zips to `dist/`. It only changes `manifest.json`, because Chrome and Firefox want different `background` keys. Check the Firefox zip with:

```sh
npx web-ext lint --source-dir dist/firefox
```

### Debug logs

Turn on **Settings → Experimental → Debug logging**. Then open `about:debugging#/runtime/this-firefox`, click **Inspect** on the extension, and read the Console.

## License

MIT
