// Background timers outside the dialogs (the sidebar's shortcut numbers and
// the admin's «الموجودون الآن») and the shared user-presence module they use with
// the layout: nothing is sent while the tab is hidden or nobody has used the
// page for 15 minutes, and coming back reloads once, then the timer resumes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { fakePage } = require('./fake-page-presence.cjs');

const root = path.resolve(__dirname, '..');
const compile = (file) => ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;

// Runs one hook as a component would: state, refs and effects, with cleanups.
function hookHarness(file, dependencies, page, extraGlobals = {}) {
  let cursor = 0;
  let dirty = false;
  let effects = [];
  const slots = [];
  const depsEqual = (left, right) => left && right &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index].deps, deps)) {
        const previous = slots[index];
        slots[index] = { deps, cleanup: previous?.cleanup };
        effects.push(() => { slots[index].cleanup?.(); slots[index].cleanup = effect(); });
      }
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(compile(file), {
    module, exports: module.exports, window: page.window, document: page.document, Date: page.Date, Set, Promise,
    require(name) {
      if (name === 'react') return react;
      if (name === '@/lib/user-presence') return page.presence;
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    ...extraGlobals,
  });
  let hook = () => undefined;
  let result;
  const render = () => {
    let count = 0;
    do {
      if (++count > 20) throw new Error('Unexpected render loop');
      dirty = false;
      cursor = 0;
      result = hook();
      const pending = effects;
      effects = [];
      pending.forEach((effect) => effect());
    } while (dirty);
    return result;
  };
  return {
    exports: module.exports,
    mount(next) { hook = next; return render(); },
    render,
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

(async () => {
  // The shared module on its own.
  {
    const page = fakePage();
    const { isUserAway, onUserReturn } = page.presence;
    let returns = 0;
    const stop = onUserReturn(() => { returns += 1; });
    assert.equal(isUserAway(), false, 'a page just opened is in use');
    page.advance(page.IDLE_MS - 1);
    assert.equal(isUserAway(), false);
    page.input();
    assert.equal(returns, 0, 'input before the pause is not a return');
    page.advance(page.IDLE_MS + 1);
    assert.equal(isUserAway(), true, '15 minutes without input is away');
    page.input();
    assert.equal(returns, 1, 'the first input after the pause is a return');
    assert.equal(isUserAway(), false);
    page.input();
    assert.equal(returns, 1, 'only once');
    page.setHidden(true);
    assert.equal(isUserAway(), true, 'a hidden tab is away');
    page.advance(page.IDLE_MS + 1);
    page.input();
    assert.equal(returns, 1, 'input on a hidden tab does not count');
    page.setHidden(false);
    assert.equal(returns, 2, 'showing the tab after a long time away is a return');
    const stopSecond = onUserReturn(() => {});
    stop();
    assert.equal(page.listenerCount('window', 'pointermove'), 1, 'input is watched while anyone listens');
    stopSecond();
    assert.equal(page.listenerCount('window', 'pointermove'), 0, 'and no longer after the last one leaves');
    assert.equal(page.listenerCount('document', 'visibilitychange'), 0);
    console.log('PASS: user-presence: hidden or 15 minutes idle is away; the first input or showing the tab after that is one return.');
  }

  // The layout uses that module, not a tracker of its own.
  {
    const layout = fs.readFileSync(path.join(root, 'src/components/teacher-pro/layout.tsx'), 'utf8');
    assert(layout.includes('import { isUserAway, onUserReturn } from "@/lib/user-presence";'));
    assert(layout.includes('if (!options.force && isUserAway()) return;'), 'sync/version waits while away');
    assert(layout.includes('if (isUserAway()) return;'), 'the session check waits while away');
    assert(layout.includes('onUserReturn(onWake)') && layout.includes('onUserReturn(checkIfDue)'), 'both catch up on return');
    assert(!/lastUserActivityAt|idleResumeHandlers|"pointermove"/.test(layout), 'no second idle tracker in the layout');
    console.log('PASS: the layout\'s sync and session checks use the shared user-presence module.');
  }

  // The sidebar's shortcut numbers: GET /api/stats/alerts every 2 minutes.
  {
    const page = fakePage();
    const fetches = [];
    const hook = hookHarness('src/hooks/use-shortcut-alerts.ts', {
      '@/hooks/use-teacherpro-sync': { useTeacherProSyncKey: () => 'sync-1' },
    }, page, {
      fetch(url) {
        fetches.push(url);
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ callNotesPending: fetches.length, generatedAt: 'now' }) });
      },
    });
    const TWO_MINUTES = 120_000;
    hook.mount(() => hook.exports.useShortcutAlerts(true));
    assert.deepEqual(fetches, ['/api/stats/alerts'], 'opening loads the numbers');
    await settle();
    page.advance(TWO_MINUTES);
    page.tick(TWO_MINUTES);
    assert.equal(fetches.length, 2, 'the timer reloads while the page is in use');
    await settle();
    // Nobody touches the page: 7 more ticks, i.e. 16 minutes since the last input.
    for (let index = 0; index < 7; index += 1) { page.advance(TWO_MINUTES); page.tick(TWO_MINUTES); await settle(); }
    assert.equal(fetches.length, 8, 'ticks inside the first 15 minutes still load');
    page.advance(TWO_MINUTES);
    for (let index = 0; index < 30; index += 1) { page.tick(TWO_MINUTES); page.advance(TWO_MINUTES); await settle(); }
    assert.equal(fetches.length, 8, 'an idle page sends nothing for an hour');
    page.input();
    assert.equal(fetches.length, 9, 'the first input reloads once');
    await settle();
    page.input();
    page.focus();
    assert.equal(fetches.length, 9, 'not again while fresh');
    page.advance(TWO_MINUTES);
    page.tick(TWO_MINUTES);
    assert.equal(fetches.length, 10, 'the timer resumes');
    await settle();
    page.setHidden(true);
    for (let index = 0; index < 10; index += 1) { page.advance(TWO_MINUTES); page.tick(TWO_MINUTES); }
    assert.equal(fetches.length, 10, 'a hidden tab sends nothing');
    page.setHidden(false);
    assert.equal(fetches.length, 11, 'showing the tab reloads once');
    await settle();
    hook.unmount();
    assert.equal(page.intervalCount(), 0);
    assert.equal(page.listenerCount('window', 'pointermove'), 0, 'unmounting stops watching input');
    console.log('PASS: shortcut numbers: no /api/stats/alerts while idle or hidden; one reload on return, then every 2 minutes again.');
  }

  // The admin's «الموجودون الآن»: every 10 seconds while the panel is open.
  {
    const page = fakePage();
    const loads = [];
    const hook = hookHarness('src/hooks/use-live-call-windows.ts', {
      '@/lib/api': {
        callWindowApi: {
          live(options) {
            loads.push(options);
            return Promise.resolve({ windows: [{ key: `w${loads.length}` }] });
          },
        },
      },
    }, page);
    let open = false;
    const view = () => hook.exports.useLiveCallWindows(open);
    assert.equal(hook.mount(view), null);
    assert.equal(loads.length, 0, 'a closed panel loads nothing');
    open = true;
    hook.render();
    assert.equal(loads.length, 1, 'opening loads');
    assert.equal(JSON.stringify(loads[0]), '{"quietAbort":true}');
    await settle();
    assert.equal(JSON.stringify(hook.render()), '[{"key":"w1"}]');
    page.advance(10_000);
    page.tick(10_000);
    assert.equal(loads.length, 2, 'reloads every 10 seconds while in use');
    await settle();
    page.setHidden(true);
    page.advance(10_000);
    page.tick(10_000);
    assert.equal(loads.length, 2, 'a hidden tab sends nothing');
    page.advance(5_000);
    page.setHidden(false);
    assert.equal(loads.length, 3, 'showing the tab reloads once when due');
    await settle();
    page.setHidden(true);
    page.setHidden(false);
    assert.equal(loads.length, 3, 'a quick switch away and back is not due yet');
    page.advance(page.IDLE_MS + 1);
    for (let index = 0; index < 360; index += 1) { page.tick(10_000); page.advance(10_000); }
    assert.equal(loads.length, 3, 'an idle page sends nothing for an hour');
    page.input();
    assert.equal(loads.length, 4, 'the first input reloads once');
    await settle();
    page.input();
    assert.equal(loads.length, 4);
    page.advance(10_000);
    page.tick(10_000);
    assert.equal(loads.length, 5, 'the timer resumes');
    await settle();
    open = false;
    assert.equal(hook.render(), null, 'closing clears the list');
    assert.equal(page.intervalCount(), 0, 'closing stops the timer');
    assert.equal(page.listenerCount('window', 'pointermove'), 0);
    assert.equal(page.listenerCount('document', 'visibilitychange'), 0);
    console.log('PASS: «الموجودون الآن»: no presence request while idle or hidden; one reload on return when due, then every 10 seconds again.');
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
