const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { IDBFactory } = require('fake-indexeddb');
const root = path.resolve(__dirname, '../..');

function memoryStorage(seed = {}) {
  const data = structuredClone(seed);
  return {
    data,
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, structuredClone(data[k])]));
    },
    async set(values) { Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; }
  };
}

function environment({ settings = {}, sessionStorage = memoryStorage(), indexedDB = new IDBFactory(), fetch, timers = {} } = {}) {
  const listeners = {};
  const event = name => ({ addListener: fn => { listeners[name] = fn; } });
  const browser = {
    storage: { local: memoryStorage({ settings }), session: sessionStorage },
    runtime: {
      onMessage: event('message'), onConnect: event('connect'), onStartup: event('startup'), onInstalled: event('installed')
    },
    contextMenus: { onClicked: event('context'), create() {} },
    scripting: { async registerContentScripts() {}, async unregisterContentScripts() {} }
  };
  const ctx = vm.createContext({ browser, indexedDB, URL, AbortController, AbortSignal, setTimeout, clearTimeout,
    console: { log() {}, warn() {}, error() {} },
    fetch: fetch || (async () => { throw new Error('Unexpected network request in test'); }), ...timers });
  ctx.self = ctx;
  for (const file of ['languages.js', 'cache.js', 'background.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), ctx, { filename: file });
  }
  return {
    ctx, browser, listeners,
    eval: source => vm.runInContext(source, ctx),
    message: async (message, sender = {}) => {
      await ctx.getSettings();
      return new Promise(resolve => listeners.message(message, sender, resolve));
    }
  };
}

module.exports = { environment, memoryStorage };
