const { test: base, expect, chromium } = require('@playwright/test');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');

// The files that ship, read from build.sh so tests and packaging never drift apart.
async function shippedFiles(root) {
  const build = await fs.readFile(path.join(root, 'build.sh'), 'utf8');
  return build.match(/^FILES="([^"]+)"/m)[1].split(/\s+/);
}

// Run the packaged Chromium extension, including its real service worker and
// browser storage. Only the model server is a deterministic local test double.
const test = base.extend({
  extension: async ({}, use, testInfo) => {
    const requests = [];
    const slow = { started: 0, closed: 0 };
    let models = [{ name: 'local-test' }];
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
      if (req.url === '/article') {
        res.setHeader('Content-Type', 'text/html');
        res.end('<!doctype html><html lang="en"><body><p id="article">Hello world</p><p id="repeat">Hello world</p><p translate="no" id="keep">Keep this wording</p><textarea aria-label="Private draft">Private draft</textarea><div contenteditable="true">Unsent message</div></body></html>');
        return;
      }
      if (req.url === '/slow') {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html><html lang="en"><body>${Array.from({ length: 60 }, (_, i) => `<p>Slow paragraph number ${i}</p>`).join('')}</body></html>`);
        return;
      }
      // Never answered: only a dropped connection ends these requests.
      if (req.url === '/api/generate' && body.includes('Slow paragraph')) {
        slow.started++;
        res.on('close', () => { slow.closed++; });
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') res.end(JSON.stringify({ models }));
      else if (req.url === '/api/show') res.end('{}');
      else if (req.url === '/api/generate') res.end(JSON.stringify({
        response: '{"translations":[{"id":0,"text":"Hallo Welt"}]}', done_reason: 'stop'
      }));
      else { res.statusCode = 404; res.end('{}'); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const root = path.resolve(__dirname, '../..');
    const extensionPath = testInfo.outputPath('extension');
    await fs.mkdir(extensionPath, { recursive: true });
    for (const file of await shippedFiles(root)) {
      await fs.cp(path.join(root, file), path.join(extensionPath, file), { recursive: true });
    }
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
    delete manifest.background.scripts;
    delete manifest.browser_specific_settings;
    await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify(manifest));
    let context;
    try {
      context = await chromium.launchPersistentContext(testInfo.outputPath('profile'), {
        channel: 'chromium', headless: true,
        args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
      });
      let [worker] = context.serviceWorkers();
      if (!worker) worker = await context.waitForEvent('serviceworker');
      const id = new URL(worker.url()).host;
      const origin = `http://localhost:${server.address().port}`;
      await worker.evaluate(async url => {
        await saveSettings({ provider: 'ollama', ollamaUrl: url, selectedModel: 'local-test',
          targetLanguage: 'de', sourceLanguage: 'auto', cacheMode: 'off' });
      }, origin);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await use({ context, page, worker, requests, slow, errors, url: file => `chrome-extension://${id}/${file}`,
        articleUrl: `${origin}/article`, slowUrl: `${origin}/slow`,
        setModels: value => { models = value; } });
      expect(errors).toEqual([]);
    } finally {
      await context?.close();
      await new Promise(resolve => server.close(resolve));
    }
  }
});

test('popup shows connection, and accessible settings', async ({ extension: e }) => {
  await e.page.goto(e.url('popup/popup.html'));
  await expect(e.page.locator('#providerStatusText')).toHaveText('Connected to Ollama');
  await expect(e.page.locator('#modelTriggerLabel')).toHaveText('local-test');
  await expect(e.page.locator('#translateBtn')).toBeEnabled();
  await expect(e.page.locator('#sourceLangGroup')).toBeHidden();
  await e.page.getByRole('button', { name: 'Quick settings' }).click();
  await expect(e.page.locator('#toggleAdvanced')).toHaveAttribute('aria-expanded', 'true');
  await e.page.locator('#toggleAdvanced').press('Enter');
  await expect(e.page.locator('#advancedSection')).toBeHidden();
  await e.page.locator('#langTrigger').click();
  await e.page.getByRole('textbox', { name: 'Search languages' }).fill('French');
  await e.page.locator('#langSearch').press('Enter');
  await expect(e.page.locator('#langTriggerLabel')).toHaveText('French');
  await e.page.locator('body').screenshot({ path: 'test-results/popup-ready.png' });
});

test('refreshing an empty model list disables translation and shows recovery', async ({ extension: e }) => {
  await e.page.goto(e.url('popup/popup.html'));
  await expect(e.page.locator('#translateBtn')).toBeEnabled();
  e.setModels([]);
  await e.page.getByRole('button', { name: 'Refresh models', exact: true }).click();
  await expect(e.page.locator('#modelTriggerLabel')).toHaveText('No models found');
  await expect(e.page.locator('#translateBtn')).toBeDisabled();
  await expect(e.page.locator('#setup-banner')).toContainText('No translation models found');
});

test('translator accepts a detected source, translates with keyboard, and clears both panes', async ({ extension: e }) => {
  await e.page.goto(e.url('translator/translator.html'));
  await expect(e.page.locator('#modelTriggerLabel')).toHaveText('local-test');
  await expect(e.page.locator('#sourceLangName')).toHaveText('Detect language');
  await expect(e.page.locator('#translateBtn')).toBeDisabled();
  await expect(e.page.locator('#swapBtn')).toBeDisabled();
  await e.page.getByRole('textbox', { name: 'Text to translate' }).fill('Hello world');
  await expect(e.page.locator('#translateBtn')).toBeEnabled();
  await e.page.locator('#sourceText').press('Control+Enter');
  await expect(e.page.getByRole('region', { name: 'Translation' })).toHaveText('Hallo Welt');
  await expect(e.page.locator('#copyBtn')).toBeVisible();
  await expect(e.page.locator('#targetOutput')).toHaveAttribute('aria-busy', 'false');
  expect(e.requests.filter(r => r.url === '/api/generate')).toHaveLength(1);
  await e.page.getByRole('button', { name: 'Clear text', exact: true }).click();
  await expect(e.page.locator('#copyBtn')).toBeHidden();
  await expect(e.page.locator('#targetOutput')).toContainText('Translation will appear here');
  await expect(e.page.locator('#translateBtn')).toBeDisabled();
});

test('source-dependent custom prompts detect the language and support keyboard selection', async ({ extension: e }) => {
  await e.worker.evaluate(() => saveSettings({ requestFormat: 'custom', customPrompts: {
    custom: { system: '', user: 'Translate from {{sourceLang}} to {{targetLanguage}}: {{texts}}' }
  } }));
  await e.page.goto(e.url('translator/translator.html'));
  await e.page.locator('#sourceText').fill('Hello world, this is a short English sentence.');
  await expect(e.page.locator('#translateBtn')).toBeEnabled();
  await e.page.locator('#translateBtn').click();
  await expect(e.page.locator('#sourceLangName')).toHaveText('English (detected)');
  await e.page.getByRole('button', { name: 'Source language', exact: true }).click();
  await e.page.getByRole('textbox', { name: 'Search source languages' }).fill('English');
  await e.page.locator('#sourceLangPinned').getByRole('button', { name: 'English', exact: true }).press('Enter');
  await expect(e.page.locator('#sourceLangName')).toHaveText('English');
  await e.page.locator('#targetLangBtn').click();
  await e.page.locator('#targetLangSearch').press('Escape');
  await expect(e.page.locator('#targetLangBtn')).toBeFocused();
});

test('real browser session cache never writes translation text to IndexedDB', async ({ extension: e }) => {
  const result = await e.worker.evaluate(async () => {
    await cacheSetMany([['sensitive source', 'translation']], 'session');
    const session = await chrome.storage.session.get('translationCache');
    return { session: session.translationCache, persistentCount: await cacheCount('persistent') };
  });
  expect(result.session).toContainEqual(['sensitive source', 'translation']);
  expect(result.persistentCount).toBe(0);
});

test('page translation preserves private inputs and restores original text without reinference', async ({ extension: e }) => {
  await e.page.goto(e.articleUrl);
  const tabId = await e.worker.evaluate(async articleUrl => {
    const [tab] = await chrome.tabs.query({ url: articleUrl });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'START_TRANSLATION', targetLanguage: 'de', sourceLanguage: 'en' });
    return tab.id;
  }, e.articleUrl);
  await expect(e.page.locator('#article')).toHaveText('Hallo Welt');
  await expect(e.page.locator('#repeat')).toHaveText('Hallo Welt');
  await expect(e.page.locator('#keep')).toHaveText('Keep this wording');
  await expect(e.page.getByRole('textbox', { name: 'Private draft' })).toHaveValue('Private draft');
  const sent = e.requests.filter(r => r.url === '/api/generate');
  expect(sent).toHaveLength(1);
  expect(sent[0].body.prompt).not.toContain('Private draft');
  expect(sent[0].body.prompt).not.toContain('Unsent message');
  await e.worker.evaluate(id => chrome.tabs.sendMessage(id, { type: 'RESTORE_ORIGINAL' }), tabId);
  await expect(e.page.locator('#article')).toHaveText('Hello world');
  await e.worker.evaluate(id => chrome.tabs.sendMessage(id, { type: 'TOGGLE_TRANSLATION' }), tabId);
  await expect(e.page.locator('#article')).toHaveText('Hallo Welt');
  expect(e.requests.filter(r => r.url === '/api/generate')).toHaveLength(1);
});

test('stop button, tab close and closing the translator all drop the running requests (#34)', async ({ extension: e }) => {
  const expectDropped = async (count, action) => {
    await expect.poll(() => e.slow.started).toBe(count);
    expect(e.slow.closed).toBe(0);
    await action();
    await expect.poll(() => e.slow.closed, { timeout: 3000 }).toBe(count);
    await new Promise(resolve => setTimeout(resolve, 1200)); // longer than the page's first retry delay
    expect(e.slow.started).toBe(count);
    Object.assign(e.slow, { started: 0, closed: 0 });
  };
  const startSlowPage = async () => {
    const page = await e.context.newPage();
    await page.goto(e.slowUrl);
    await e.worker.evaluate(async slowUrl => {
      const [tab] = await chrome.tabs.query({ url: slowUrl });
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await chrome.tabs.sendMessage(tab.id, { type: 'START_TRANSLATION', targetLanguage: 'de', sourceLanguage: 'en' });
    }, e.slowUrl);
    return page;
  };

  const page = await startSlowPage();
  await expectDropped(4, async () => {
    await page.locator('#llm-translator-status').hover();
    await page.locator('.ltw-stop').click();
    await expect(page.locator('#llm-translator-status .ltw-message')).toHaveText('Translation cancelled');
  });
  await page.close();

  const closing = await startSlowPage();
  await expectDropped(4, () => closing.close());

  await e.page.goto(e.url('translator/translator.html'));
  await expect(e.page.locator('#modelTriggerLabel')).toHaveText('local-test');
  await e.page.locator('#sourceText').fill('Slow paragraph');
  await e.page.locator('#translateBtn').click();
  await expectDropped(1, () => e.page.close());
});

test('an empty custom system prompt survives saving and reloading settings (#26)', async ({ extension: e }) => {
  await e.worker.evaluate(() => saveSettings({ requestFormat: 'custom', customPrompts: {
    custom: { system: 'Remove this instruction', user: 'Translate to {{targetLanguage}}: {{texts}}' }
  } }));
  await e.page.goto(e.url('options/options.html'));
  await expect(e.page.locator('#systemPrompt')).toHaveValue('Remove this instruction');
  await e.page.locator('#systemPrompt').fill('');
  await e.page.locator('#saveSettings').click();
  await expect(e.page.locator('#toast')).toContainText('Settings saved');
  await e.page.reload();
  await expect(e.page.locator('#requestFormatTriggerLabel')).toContainText('Custom');
  await expect(e.page.locator('#systemPrompt')).toHaveValue('');
  const settings = await e.worker.evaluate(() => getSettings());
  expect(settings.customPrompts.custom.system).toBe('');
});

test('popup remains usable at its minimum resize width with reduced motion', async ({ extension: e }) => {
  await e.page.emulateMedia({ reducedMotion: 'reduce' });
  await e.page.goto(e.url('popup/popup.html'));
  await e.page.evaluate(() => { document.body.style.width = '260px'; });
  await expect(e.page.locator('#modelTriggerLabel')).toHaveText('local-test');
  const overflow = await e.page.evaluate(() => document.body.scrollWidth > document.body.clientWidth);
  expect(overflow).toBe(false);
  await e.page.locator('body').screenshot({ path: 'test-results/popup-compact.png' });
});
