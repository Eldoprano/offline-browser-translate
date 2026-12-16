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

test('clearing succeeds when the browser blocks the disk cache (Mullvad)', async () => {
  const env = environment({ indexedDB: { open() { throw new Error('Disk denied'); } } });
  const result = await env.message({ type: 'CLEAR_CACHE' });
  assert.equal(result.ok, true);
});

test('clearing succeeds when the browser opens the disk cache but refuses writes (Mullvad)', async () => {
  const readOnlyError = Object.assign(new Error('A mutation operation was attempted on a database that did not allow mutations.'), { name: 'ReadOnlyError' });
  const readOnlyDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      return { objectStore: () => ({
        put() { throw readOnlyError; }, delete() { throw readOnlyError; }, clear() { throw readOnlyError; },
        count() { const r = {}; setTimeout(() => { r.result = 0; r.onsuccess(); }, 0); return r; }
      }) };
    }
  };
  const env = environment({ indexedDB: { open() {
    const req = {};
    setTimeout(() => { req.result = readOnlyDb; req.onsuccess(); }, 0);
    return req;
  } } });
  assert.equal((await env.message({ type: 'CACHE_BACKEND' })).persistent, false);
  const result = await env.message({ type: 'CLEAR_CACHE' });
  assert.equal(result.ok, true, result.error);
});

test('cache deletion failures are reported rather than acknowledged as success', async () => {
  const failingDb = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = { error: new Error('Disk full'), objectStore: () => ({ clear() {} }) };
      setTimeout(() => tx.onabort && tx.onabort(), 0);
      return tx;
    }
  };
  const env = environment({ indexedDB: { open() {
    const req = {};
    setTimeout(() => { req.result = failingDb; req.onsuccess(); }, 0);
    return req;
  } } });
  const result = await env.message({ type: 'CLEAR_CACHE' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Disk full/);
});

test('private tabs use the cache like normal tabs (Mullvad is private everywhere)', async () => {
  const env = environment({ settings: { cacheMode: 'session', selectedModel: 'test', provider: 'ollama' } });
  env.ctx.translate = async (_texts, _language, settings) => ({ translations: [], cacheActive: settings.cacheMode !== 'off' });
  const request = { type: 'TRANSLATE', texts: [{ id: 0, text: 'private' }], targetLanguage: 'de' };
  assert.equal((await env.message(request, { tab: { incognito: true } })).cacheActive, true);
  assert.equal((await env.message(request, { tab: { incognito: false } })).cacheActive, true);
});

test('host permissions cover IPv4 loopback and explicitly request IPv6 or HTTPS', () => {
  const { ctx } = environment();
  assert.equal(ctx.hostPermissionPattern('http://localhost:11434'), null);
  assert.equal(ctx.hostPermissionPattern('http://127.0.0.1:11434'), null);
  assert.equal(ctx.hostPermissionPattern('http://[::1]:11434'), 'http://[::1]/*');
  assert.equal(ctx.hostPermissionPattern('https://localhost:11434'), 'https://localhost/*');
});
