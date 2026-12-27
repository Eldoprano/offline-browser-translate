const { test } = require('node:test');
const assert = require('node:assert/strict');
const { environment } = require('./helpers.cjs');

test('late first-install discovery cannot overwrite a user-selected model', async () => {
  const env = environment();
  await env.ctx.getSettings();
  let finish;
  env.ctx.listModels = () => new Promise(resolve => { finish = resolve; });
  const detection = env.ctx.autoDetectAndSelectModel();
  await new Promise(resolve => setImmediate(resolve));
  await env.ctx.saveSettings({ selectedModel: 'my-choice', provider: 'ollama' });
  finish({ models: [{ id: 'auto-choice', provider: 'lmstudio' }] });
  await detection;
  assert.equal((await env.ctx.getSettings()).selectedModel, 'my-choice');
});

test('model discovery coalesces concurrent requests and scopes cached lists to server', async () => {
  const calls = [];
  const { ctx } = environment({ fetch: async url => {
    calls.push(url);
    return { ok: true, json: async () => ({ data: [{ id: url }] }) };
  } });
  const settings = { provider: 'lmstudio', lmstudioUrl: 'http://localhost:1234' };
  const [first, second] = await Promise.all([ctx.listModels(settings), ctx.listModels(settings)]);
  assert.equal(calls.length, 1);
  assert.equal(first.models[0].id, second.models[0].id);
  await ctx.listModels(settings);
  assert.equal(calls.length, 1);
  const changed = await ctx.listModels({ ...settings, lmstudioUrl: 'http://localhost:5678' });
  assert.equal(calls.length, 2);
  assert.match(changed.models[0].id, /5678/);
});

test('API keys go only to their own server and never follow redirects', async () => {
  const sent = [];
  const { ctx } = environment({ fetch: async (url, options = {}) => {
    sent.push({ url, options });
    return { ok: true, json: async () => ({ data: [], choices: [{ message: { content: 'Hallo' } }], response: 'Hallo' }) };
  } });
  const settings = { provider: 'auto', ollamaUrl: 'http://localhost:11434', lmstudioUrl: 'http://localhost:1234',
    ollamaApiKey: 'ollama-key', lmstudioApiKey: 'lm-key' };
  await ctx.listModels(settings, false);
  await ctx.callLMStudio(settings, 'test', '', 'Hello', false);
  await ctx.callOllama(settings, 'test', '', 'Hello', false);
  for (const { url, options } of sent) {
    const auth = options.headers && options.headers.Authorization;
    if (url.includes(':1234')) assert.equal(auth, 'Bearer lm-key');
    if (url.includes(':11434')) assert.equal(auth, 'Bearer ollama-key');
  }
  const chat = sent.filter(r => r.options.method === 'POST');
  assert.equal(chat.length, 2);
  for (const r of chat) assert.equal(r.options.redirect, 'error');
});

test('an empty API key sends no Authorization header', async () => {
  let sent;
  const { ctx } = environment({ fetch: async (_url, options) => {
    sent = options;
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Hallo' } }] }) };
  } });
  await ctx.callLMStudio({ lmstudioUrl: 'http://localhost:1234', lmstudioApiKey: '' }, 'test', '', 'Hello', false);
  assert.equal(sent.headers.Authorization, undefined);
});

test('temperature zero and empty system prompt reach the OpenAI-compatible server unchanged (#26)', async () => {
  let sent;
  const { ctx } = environment({ fetch: async (_url, options) => {
    sent = options;
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'Hallo' }, finish_reason: 'stop' }] }) };
  } });
  await ctx.callLMStudio({ lmstudioUrl: 'http://localhost:1234', temperature: 0 }, 'test', '', 'Hello', false);
  const body = JSON.parse(sent.body);
  assert.equal(body.temperature, 0);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Hello' }]);
  assert.equal(sent.credentials, 'omit');
  assert.equal(sent.redirect, 'error');
  assert.equal(sent.cache, 'no-store');
});

test('response-body stalls remain covered by the translation timeout', async () => {
  let expired;
  let cleared = false;
  let bodyStarted;
  const started = new Promise(resolve => { bodyStarted = resolve; });
  const { ctx } = environment({
    timers: { setTimeout: fn => { expired = fn; return 1; }, clearTimeout: () => { cleared = true; } },
    fetch: async (_url, { signal }) => ({ ok: true, json: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
      bodyStarted();
    }) })
  });
  const request = ctx.callOllama({ ollamaUrl: 'http://localhost:11434' }, 'test', '', 'Hello', false);
  await started;
  assert.equal(cleared, false);
  expired();
  await assert.rejects(request, /timed out after 5 minutes/);
  assert.equal(cleared, true);
});

test('source language is optional unless the effective template uses it (#27)', () => {
  const { ctx } = environment();
  assert.equal(ctx.requiresSourceLanguage({ requestFormat: 'default' }), false);
  assert.equal(ctx.requiresSourceLanguage({ requestFormat: 'auto' }, 'translategemma:4b'), true);
  assert.equal(ctx.requiresSourceLanguage({ requestFormat: 'custom', customPrompts: { custom: { system: '', user: '{{texts}}' } } }), false);
  assert.equal(ctx.requiresSourceLanguage({ requestFormat: 'custom', customPrompts: { custom: { user: '{{sourceCode}}: {{texts}}' } } }), true);
});

test('missing source is rejected before inference for source-dependent prompts', async () => {
  const { ctx } = environment();
  await assert.rejects(ctx.translate([{ id: 0, text: 'Hallo' }], 'en', {
    provider: 'ollama', selectedModel: 'translategemma', sourceLanguage: 'auto', requestFormat: 'auto'
  }), /Choose a source language/);
});

test('effective custom prompt keeps an empty system instruction and unspecified source', async () => {
  const { ctx } = environment();
  let system;
  ctx.callProvider = async (_provider, _settings, _model, instruction) => {
    system = instruction;
    return { content: '{"translations":[{"id":0,"text":"Hallo"}]}' };
  };
  const response = await ctx.translate([{ id: 9, text: 'Hello' }], 'de', {
    provider: 'ollama', selectedModel: 'test', sourceLanguage: 'auto', requestFormat: 'custom',
    customPrompts: { custom: { system: '', user: '{{texts}}' } }, cacheMode: 'off'
  });
  assert.equal(system, '');
  assert.equal(response.translations[0].text, 'Hallo');
});

test('changing model server or context size invalidates a translation cache hit', async () => {
  const { ctx } = environment();
  let calls = 0;
  ctx.callProvider = async () => {
    calls++;
    return { content: '{"translations":[{"id":0,"text":"Hallo"}]}' };
  };
  const settings = { provider: 'ollama', ollamaUrl: 'http://localhost:11434', selectedModel: 'test',
    sourceLanguage: 'auto', requestFormat: 'default', cacheMode: 'session' };
  const items = [{ id: 0, text: 'Hello' }, { id: 1, text: 'Hello' }];
  await ctx.translate(items, 'de', settings);
  const cached = await ctx.translate(items, 'de', settings);
  assert.equal(calls, 1);
  assert.equal(cached.fromCache, 2);
  await ctx.translate(items, 'de', { ...settings, ollamaUrl: 'http://localhost:9999' });
  await ctx.translate(items, 'de', { ...settings, numCtx: 4096 });
  assert.equal(calls, 3);
});

test('changing reasoning effort invalidates a translation cache hit', async () => {
  const { ctx } = environment();
  let calls = 0;
  ctx.callProvider = async () => {
    calls++;
    return { content: '{"translations":[{"id":0,"text":"Hallo"}]}' };
  };
  const settings = { provider: 'ollama', ollamaUrl: 'http://localhost:11434', selectedModel: 'test',
    sourceLanguage: 'auto', requestFormat: 'default', cacheMode: 'session', reasoningEffort: 'none' };
  const items = [{ id: 0, text: 'Hello' }];
  await ctx.translate(items, 'de', settings);
  await ctx.translate(items, 'de', settings);
  assert.equal(calls, 1);
  await ctx.translate(items, 'de', { ...settings, reasoningEffort: 'high' });
  assert.equal(calls, 2);
});

test('closing the page port aborts the request, with no retry, fallback or further batches (#34)', async () => {
  let calls = 0;
  let secondStarted;
  const started = new Promise(resolve => { secondStarted = resolve; });
  const env = environment({
    settings: { provider: 'ollama', ollamaUrl: 'http://localhost:11434', selectedModel: 'test',
      requestFormat: 'default', cacheMode: 'session', maxTokensPerBatch: 256, maxConcurrentRequests: 1 },
    fetch: async (_url, { signal }) => {
      if (++calls === 1) return { ok: true, json: async () => ({ response: '{"translations":[{"id":0,"text":"Hallo"}]}' }) };
      secondStarted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
  });
  let disconnect;
  env.listeners.connect({ name: 'translation:run-1', onDisconnect: { addListener: fn => { disconnect = fn; } } });
  // Each text fills one request on its own, so four requests run one by one.
  const texts = [0, 1, 2, 3].map(id => ({ id, text: `${id} `.repeat(300) }));
  const pending = env.message({ type: 'TRANSLATE', runId: 'run-1', texts, targetLanguage: 'de' });
  await started;
  disconnect();
  const response = await pending;
  assert.equal(calls, 2);
  assert.equal(response.translations[0].text, 'Hallo');
  assert.deepEqual(Array.from(response.translations.slice(1), t => t.error), Array(3).fill('translation cancelled'));
  assert.equal((await env.message({ type: 'CACHE_COUNT' })).count, 1);
});
