// A fake browser page for tests of background timers: window and document
// with real listener lists, intervals that run on `tick()`, a clock that moves
// only on `advance()`, and the real src/lib/user-presence.ts running on them.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const presenceSource = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/lib/user-presence.ts'), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText;

const IDLE_MS = 15 * 60 * 1000;

function fakePage(windowExtras = {}) {
  let clock = Date.parse('2026-11-29T08:00:00.000Z');
  let timer = 0;
  const intervals = new Map();
  const listeners = { window: new Map(), document: new Map() };
  const target = (kind) => ({
    addEventListener(name, callback) {
      if (!listeners[kind].has(name)) listeners[kind].set(name, new Set());
      listeners[kind].get(name).add(callback);
    },
    removeEventListener(name, callback) { listeners[kind].get(name)?.delete(callback); },
  });
  const fire = (kind, name) => [...(listeners[kind].get(name) || [])].forEach((callback) => callback());
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  const window = {
    ...target('window'),
    setInterval(callback, ms) { intervals.set(++timer, { callback, ms }); return timer; },
    clearInterval(id) { intervals.delete(id); },
    ...windowExtras,
  };
  const document = { ...target('document'), hidden: false, visibilityState: 'visible' };
  const module = { exports: {} };
  vm.runInNewContext(presenceSource, { module, exports: module.exports, window, document, Date: FakeDate, Set });

  return {
    window,
    document,
    Date: FakeDate,
    presence: module.exports,
    IDLE_MS,
    now: () => clock,
    advance(ms) { clock += ms; },
    /** Every interval whose period is `ms` (all of them when omitted) runs once. */
    tick(ms) { [...intervals.values()].filter((entry) => ms === undefined || entry.ms === ms).forEach((entry) => entry.callback()); },
    intervalCount: () => intervals.size,
    listenerCount: (kind, name) => listeners[kind].get(name)?.size || 0,
    setHidden(hidden) {
      document.hidden = hidden;
      document.visibilityState = hidden ? 'hidden' : 'visible';
      fire('document', 'visibilitychange');
    },
    /** The person moves the mouse. */
    input() { fire('window', 'pointermove'); },
    focus() { fire('window', 'focus'); },
  };
}

module.exports = { fakePage };
