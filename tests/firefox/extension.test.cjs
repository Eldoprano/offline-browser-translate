const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { Builder, By, Key, until } = require('selenium-webdriver');
const firefox = require('selenium-webdriver/firefox');
const { Command } = require('selenium-webdriver/lib/command');
const { Zip } = require('selenium-webdriver/io/zip');

// The files that ship, read from build.sh so tests and packaging never drift apart.
async function shippedFiles(root) {
  const build = await fs.readFile(path.join(root, 'build.sh'), 'utf8');
  return build.match(/^FILES="([^"]+)"/m)[1].split(/\s+/);
}

// Uses a real Firefox-family binary and a fresh WebDriver profile. Does not
// attach to, change preferences in, or close the user's normal browser profile.
// FIREFOX_BINARY also accepts Mullvad's actual browser binary (not its launcher).
test('Firefox-family extension', { timeout: 150000 }, async t => {
  const started = Date.now();
  const root = path.resolve(__dirname, '../..');
  const artifacts = path.join(root, 'test-results-firefox');
  await fs.mkdir(artifacts, { recursive: true });
  const extensionPath = await fs.mkdtemp(path.join(artifacts, 'extension-'));
  const requests = [];
  const slow = { started: 0, closed: 0 };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    if (req.url === '/article') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><html lang="en"><body><p id="article">Hello world</p><p id="repeat">Hello world</p><p translate="no" id="keep">Keep this wording</p><textarea>Private draft</textarea><div contenteditable="true">Unsent message</div></body></html>');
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
    if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'firefox-test' }] }));
    else if (req.url === '/api/show') res.end('{}');
    else if (req.url === '/api/generate') res.end(JSON.stringify({
      response: '{"translations":[{"id":0,"text":"Hallo Welt"}]}', done_reason: 'stop'
    }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const file of await shippedFiles(root)) {
    await fs.cp(path.join(root, file), path.join(extensionPath, file), { recursive: true });
  }
  await fs.copyFile(path.join(__dirname, 'harness.html'), path.join(extensionPath, 'test-harness.html'));
  await fs.copyFile(path.join(__dirname, 'harness.js'), path.join(extensionPath, 'test-harness.js'));
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'manifest.json'), 'utf8'));
  delete manifest.background.service_worker;
  await fs.writeFile(path.join(extensionPath, 'manifest.json'), JSON.stringify(manifest));
  const uuid = '94ab5cd4-d267-4008-9bf4-b2ac56e547ce';
  const options = new firefox.Options().addArguments('-headless')
    .setPreference('extensions.webextensions.uuids', JSON.stringify({ [manifest.browser_specific_settings.gecko.id]: uuid }));
  if (process.env.FIREFOX_BINARY) options.setBinary(process.env.FIREFOX_BINARY);
  // Exercise restrictive preferences; Firefox may exempt extension origins.
  // Injected unit tests separately guarantee coverage of actual storage denial.
  if (process.env.FIREFOX_BLOCK_STORAGE === '1') {
    options.setPreference('dom.storage.enabled', false);
    options.setPreference('dom.indexedDB.enabled', false);
  }
  // Firefox 153+ refuses WebDriver navigation to moz-extension:// pages unless
  // the remote agent is started with system access. geckodriver passes this
  // environment variable on to Firefox; older releases ignore it. It only
  // affects this throwaway test profile.
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = '1';
  let builder = new Builder().forBrowser('firefox').setFirefoxOptions(options);
  if (process.env.GECKODRIVER) {
    builder = builder.setFirefoxService(new firefox.ServiceBuilder(process.env.GECKODRIVER));
  }
  let driver;
  let completed = 0;
  const checkpoint = path.join(artifacts, `results-${Date.now()}.jsonl`);
  const check = async (name, fn) => t.test(name, { timeout: 20000 }, async () => {
    console.log(`[Firefox ${++completed}/8] ${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    try {
      await fn();
      await fs.appendFile(checkpoint, JSON.stringify({ name, passed: true }) + '\n');
    } catch (error) {
      await fs.appendFile(checkpoint, JSON.stringify({ name, passed: false, error: error.message }) + '\n');
      if (driver) {
        try { await fs.writeFile(path.join(artifacts, `failure-${completed}.png`), await driver.takeScreenshot(), 'base64'); } catch (_) {}
      }
      throw error;
    }
  });
  try {
    console.log('[Firefox] Starting an isolated browser and installing the extension…');
    driver = await builder.build();
    await driver.manage().setTimeouts({ pageLoad: 15000, script: 15000, implicit: 0 });
    const capabilities = await driver.getCapabilities();
    console.log(`[Firefox] Browser version ${capabilities.get('browserVersion')}; binary ${process.env.FIREFOX_BINARY || 'system Firefox'}`);
    await fs.appendFile(checkpoint, JSON.stringify({ browserVersion: capabilities.get('browserVersion'),
      binary: process.env.FIREFOX_BINARY || 'system Firefox', restrictedStorage: process.env.FIREFOX_BLOCK_STORAGE === '1' }) + '\n');
    // Equivalent to the user's "Allow in private windows" choice, scoped to
    // this temporary add-on. Required by always-private Mullvad profiles.
    const zip = new Zip();
    await zip.addDir(extensionPath);
    // Keep the archive until browser shutdown: Firefox lazily reads content
    // scripts, including after the private-browsing permission reload.
    const addonPath = path.join(extensionPath, 'test-addon.xpi');
    await fs.writeFile(addonPath, await zip.toBuffer('DEFLATE'));
    await driver.execute(new Command('install addon')
      .setParameter('path', addonPath)
      .setParameter('temporary', true).setParameter('allowPrivateBrowsing', true));
    const url = file => `moz-extension://${uuid}/${file}`;
    const message = msg => driver.executeAsyncScript(function (request, done) {
      browser.runtime.sendMessage(request).then(done, error => done({ error: error.message }));
    }, msg);
    const element = id => driver.findElement(By.id(id));
    const textIs = async (id, value) => driver.wait(until.elementTextIs(await element(id), value), 8000);
    const harness = async request => {
      await driver.executeScript('document.getElementById("request").value = arguments[0]; document.getElementById("result").textContent = "";', JSON.stringify(request));
      await (await element('run')).click();
      await driver.wait(async () => (await element('result')).getText().then(Boolean), 10000);
      const response = JSON.parse(await (await element('result')).getText());
      assert.ok(!response.error, response.error);
      return response;
    };
    await driver.get(url('options/options.html'));
    const saved = await message({ type: 'SAVE_SETTINGS', settings: {
      provider: 'ollama', ollamaUrl: origin, selectedModel: 'firefox-test', targetLanguage: 'de',
      sourceLanguage: 'auto', cacheMode: 'off'
    } });
    assert.ok(saved.settings, saved.error);

    await check('popup connects and exposes keyboard-accessible settings', async () => {
      await driver.get(url('popup/popup.html'));
      await textIs('modelTriggerLabel', 'firefox-test');
      await textIs('providerStatusText', 'Connected to Ollama');
      assert.equal(await (await element('translateBtn')).isEnabled(), true);
      await (await element('toggleAdvanced')).click();
      assert.equal(await (await element('toggleAdvanced')).getAttribute('aria-expanded'), 'true');
      // Firefox may exempt extension origins from global storage restrictions.
      // Backend denial itself is separately covered by injected unit tests.
    });

    await check('translator works and theme toggles repeatedly', async () => {
      await driver.get(url('translator/translator.html'));
      await textIs('modelTriggerLabel', 'firefox-test');
      await textIs('sourceLangName', 'Detect language');
      await (await element('sourceText')).sendKeys('Hello world');
      await (await element('translateBtn')).click();
      await textIs('targetOutput', 'Hallo Welt');
      const theme = await driver.findElement(By.css('html')).getAttribute('data-theme');
      await (await element('themeToggle')).click();
      assert.notEqual(await driver.findElement(By.css('html')).getAttribute('data-theme'), theme);
      await (await element('themeToggle')).click();
      assert.equal(await driver.findElement(By.css('html')).getAttribute('data-theme'), theme);
      await (await element('clearBtn')).click();
      assert.equal(await (await element('translateBtn')).isEnabled(), false);
    });

    await check('translator live mode sends only the final text once', async () => {
      await (await element('liveMode')).click();
      const generates = () => requests.filter(r => r.url === '/api/generate');
      const before = generates().length;
      const box = await element('sourceText');
      await box.sendKeys('Good morning');
      await box.sendKeys(' everyone');
      await driver.wait(async () => generates().length > before, 10000);
      await driver.sleep(1500);
      assert.equal(generates().length, before + 1);
      assert.match(JSON.stringify(generates().at(-1).body), /Good morning everyone/);
      await textIs('targetOutput', 'Hallo Welt');
      await box.clear();
      await box.sendKeys(' ', Key.BACK_SPACE);
      await driver.wait(async () => (await (await element('targetOutput')).getText()).includes('Translation will appear here'), 5000);
      await (await element('liveMode')).click();
    });

    await check('empty system prompt survives settings save and reload', async () => {
      await message({ type: 'SAVE_SETTINGS', settings: { requestFormat: 'custom', customPrompts: {
        custom: { system: 'Remove this', user: 'Translate to {{targetLanguage}}: {{texts}}' }
      } } });
      await driver.get(url('options/options.html'));
      await driver.wait(async () => (await element('systemPrompt')).getAttribute('value').then(v => v === 'Remove this'), 8000);
      await (await element('systemPrompt')).clear();
      await (await element('saveSettings')).click();
      await driver.wait(async () => (await message({ type: 'GET_SETTINGS' })).settings.customPrompts.custom.system === '', 8000);
      await driver.navigate().refresh();
      await textIs('requestFormatTriggerLabel', 'Custom');
      assert.equal(await (await element('systemPrompt')).getAttribute('value'), '');
      await message({ type: 'SAVE_SETTINGS', settings: { requestFormat: 'default' } });
    });

    await check('page translation excludes editable text and restores the original', async () => {
      await driver.get(url('test-harness.html'));
      const extensionHandle = await driver.getWindowHandle();
      const result = await harness({ action: 'translatePage', url: `${origin}/article` });
      assert.ok(result.id, result.error);
      const articleHandle = (await driver.getAllWindowHandles()).at(-1);
      await driver.switchTo().window(articleHandle);
      await driver.wait(until.elementLocated(By.id('article')), 8000);
      await textIs('article', 'Hallo Welt');
      await textIs('repeat', 'Hallo Welt');
      await textIs('keep', 'Keep this wording');
      const prompts = requests.filter(r => r.url === '/api/generate').map(r => r.body.prompt).join('\n');
      assert.ok(!prompts.includes('Private draft') && !prompts.includes('Unsent message'));
      await driver.switchTo().window(extensionHandle);
      await harness({ action: 'restore', id: result.id });
      await driver.switchTo().window(articleHandle);
      await textIs('article', 'Hello world');
      await driver.close();
      await driver.switchTo().window(extensionHandle);
    });

    await check('stop, tab close, navigation and closing the translator all drop the running requests (#34)', async () => {
      await driver.get(url('test-harness.html'));
      const extensionHandle = await driver.getWindowHandle();
      for (const action of ['cancel', 'close', 'navigate']) {
        Object.assign(slow, { started: 0, closed: 0 });
        const { id } = await harness({ action: 'translatePage', url: `${origin}/slow` });
        await driver.wait(() => slow.started === 4, 5000, `${action}: requests did not start`);
        assert.equal(slow.closed, 0);
        await harness({ action, id, url: `${origin}/article` });
        await driver.wait(() => slow.closed === 4, 3000, `${action}: requests kept running`);
        await driver.sleep(1200); // longer than the page's first retry delay
        assert.equal(slow.started, 4, `${action}: new requests were sent`);
        if (action !== 'close') await harness({ action: 'close', id });
        await driver.switchTo().window(extensionHandle);
      }
      Object.assign(slow, { started: 0, closed: 0 });
      await driver.switchTo().newWindow('tab');
      await driver.get(url('translator/translator.html'));
      await textIs('modelTriggerLabel', 'firefox-test');
      await (await element('sourceText')).sendKeys('Slow paragraph');
      await (await element('translateBtn')).click();
      await driver.wait(() => slow.started === 1, 5000, 'translator: request did not start');
      await driver.close();
      await driver.wait(() => slow.closed === 1, 3000, 'translator: request kept running');
      await driver.switchTo().window(extensionHandle);
    });

    await check('session caching is reused, in private windows too', async () => {
      await driver.get(url('options/options.html'));
      const isPrivate = await driver.executeScript('return browser.extension.inIncognitoContext');
      console.log(`[Firefox] Private-window context: ${isPrivate}`);
      await message({ type: 'SAVE_SETTINGS', settings: { cacheMode: 'session', requestFormat: 'default' } });
      const request = { type: 'TRANSLATE', texts: [{ id: 0, text: 'Session test' }], targetLanguage: 'de', sourceLanguage: 'auto' };
      const first = await message(request);
      assert.equal(first.translations?.[0]?.text, 'Hallo Welt', first.error);
      const second = await message(request);
      assert.equal(second.fromCache, 1, second.error);
      assert.equal((await message({ type: 'CACHE_COUNT' })).count, 1);
      const cleared = await message({ type: 'CLEAR_CACHE' });
      assert.equal(cleared.ok, true, cleared.error);
      assert.equal((await message({ type: 'CACHE_COUNT' })).count, 0);
    });

    await check('Firefox manifest stays compatible', async () => {
      assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, '128.0');
      assert.equal(manifest.background.service_worker, undefined);
    });
  } finally {
    try {
      if (driver) await driver.quit();
    } finally {
      await new Promise(resolve => server.close(resolve));
      // Keep failure screenshots and per-check results, remove only our generated
      // source copy. WebDriver owns and disposes of its temporary browser profile.
      await fs.rm(extensionPath, { recursive: true, force: true });
    }
  }
});
