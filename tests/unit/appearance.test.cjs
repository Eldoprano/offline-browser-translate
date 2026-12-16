const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

test('blocked DOM storage does not break initial theme or repeated theme changes', () => {
  const attributes = new Map();
  const document = {
    getElementById: () => ({}),
    addEventListener() {},
    documentElement: {
      getAttribute: key => attributes.get(key),
      setAttribute: (key, value) => attributes.set(key, value)
    }
  };
  const context = vm.createContext({ document, browser: {}, window: {
    matchMedia: () => ({ matches: false })
  } });
  Object.defineProperty(context, 'localStorage', {
    get() { throw new Error('Storage disabled by privacy settings'); }
  });
  // Same script order as translator.html
  for (const file of ['picker.js', 'translator/translator.js']) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8'), context);
  }
  assert.equal(context.getCurrentTheme(), 'dark');
  context.toggleTheme();
  assert.equal(context.getCurrentTheme(), 'light');
  context.toggleTheme();
  assert.equal(context.getCurrentTheme(), 'dark');
});
