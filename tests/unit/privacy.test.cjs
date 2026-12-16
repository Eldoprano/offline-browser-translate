const { test } = require('node:test');
const assert = require('node:assert/strict');
const { environment, memoryStorage } = require('./helpers.cjs');

test('session translations never open IndexedDB or write to storage.local', async () => {
  let opens = 0;
  const { ctx, browser } = environment({ indexedDB: { open() { opens++; throw new Error('Disk access'); } } });
  await ctx.cacheSetMany([['private source', 'translated text']], 'session');
  assert.equal((await ctx.cacheGetMany(['private source'], 'session')).get('private source'), 'translated text');
  assert.equal(opens, 0);
  assert.equal(JSON.stringify(browser.storage.local.data).includes('private source'), false);
});

test('session cache survives a background worker restart, but not a new browser session', async () => {
  const storage = memoryStorage();
  const first = environment({ sessionStorage: storage });
  await first.ctx.cacheSetMany([['source', 'translation']], 'session');
  const restarted = environment({ sessionStorage: storage });
  assert.equal((await restarted.ctx.cacheGetMany(['source'], 'session')).get('source'), 'translation');
  assert.equal((await environment().ctx.cacheGetMany(['source'], 'session')).size, 0);
});

test('session cache degrades to RAM when browser session storage is unavailable', async () => {
  const { ctx } = environment({ sessionStorage: null });
  await ctx.cacheSetMany([['source', 'translation']], 'session');
  assert.equal((await ctx.cacheGetMany(['source'], 'session')).get('source'), 'translation');
});

test('session cache remains usable when both browser storage backends reject access', async () => {
  const denied = async () => { throw new Error('Storage blocked by browser'); };
  const { ctx } = environment({ sessionStorage: { get: denied, set: denied },
    indexedDB: { open() { throw new Error('IndexedDB denied'); } } });
  await ctx.cacheSetMany([['source', 'translation']], 'session');
  assert.equal((await ctx.cacheGetMany(['source'], 'session')).get('source'), 'translation');
  assert.equal(await ctx.cachePersistentAvailable(), false);
});

test('blocked IndexedDB schema creation falls back to RAM without hanging', async () => {
  const { ctx } = environment({ indexedDB: { open() {
    const req = { result: { objectStoreNames: { contains: () => false },
      createObjectStore() { throw new Error('Schema creation blocked'); } }, transaction: { abort() {} } };
    setImmediate(() => req.onupgradeneeded());
    return req;
  } } });
  assert.equal(await ctx.cachePersistentAvailable(), false);
  await ctx.cacheSetMany([['source', 'translation']], 'persistent');
  assert.equal((await ctx.cacheGetMany(['source'], 'persistent')).get('source'), 'translation');
});

test('session and persistent caches are isolated; clear erases both', async () => {
  const { ctx } = environment();
  await ctx.cacheSetMany([['disk', 'persistent']], 'persistent');
  await ctx.cacheSetMany([['ram', 'session']], 'session');
  assert.equal((await ctx.cacheGetMany(['disk'], 'session')).size, 0);
  assert.equal((await ctx.cacheGetMany(['ram'], 'persistent')).size, 0);
  await ctx.cacheClear();
  assert.equal(await ctx.cacheCount('session'), 0);
  assert.equal(await ctx.cacheCount('persistent'), 0);
});

test('an in-flight translation cannot repopulate the cache after clear', async () => {
  const { ctx } = environment();
  const epoch = ctx.cacheGeneration();
  await ctx.cacheClear();
  await ctx.cacheSetMany([['source', 'translation']], 'session', epoch);
  await ctx.cacheSetMany([['source', 'translation']], 'persistent', epoch);
  assert.equal(await ctx.cacheCount('session'), 0);
  assert.equal(await ctx.cacheCount(), 0);
});

test('cache deletion failures are reported rather than acknowledged as success', async () => {
  const env = environment({ indexedDB: { open() { throw new Error('Disk denied'); } } });
  const result = await env.message({ type: 'CLEAR_CACHE' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Disk denied/);
});

test('private tabs never read or write the shared translation cache', async () => {
  const env = environment({ settings: { cacheMode: 'persistent', selectedModel: 'test', provider: 'ollama' } });
  env.ctx.translate = async (_texts, _language, settings) => ({ translations: [], cacheActive: settings.cacheMode !== 'off' });
  const request = { type: 'TRANSLATE', texts: [{ id: 0, text: 'private' }], targetLanguage: 'de' };
  assert.equal((await env.message(request, { tab: { incognito: true } })).cacheActive, false);
  assert.equal((await env.message(request, { incognito: true })).cacheActive, false);
  assert.equal((await env.message({ ...request, privateContext: true })).cacheActive, false);
  assert.equal((await env.message(request, { tab: { incognito: false } })).cacheActive, true);
});

test('host permissions cover IPv4 loopback and explicitly request IPv6 or HTTPS', () => {
  const { ctx } = environment();
  assert.equal(ctx.hostPermissionPattern('http://localhost:11434'), null);
  assert.equal(ctx.hostPermissionPattern('http://127.0.0.1:11434'), null);
  assert.equal(ctx.hostPermissionPattern('http://[::1]:11434'), 'http://[::1]/*');
  assert.equal(ctx.hostPermissionPattern('https://localhost:11434'), 'https://localhost/*');
});

test('privacy messaging discloses remote servers without misclassifying loopback', () => {
  const { ctx } = environment();
  assert.match(ctx.translationPrivacyLabel({ provider: 'ollama', ollamaUrl: 'http://127.0.0.1:11434' }), /local model server/);
  assert.match(ctx.translationPrivacyLabel({ provider: 'ollama', ollamaUrl: 'https://models.example.org' }), /may leave this device/);
});
