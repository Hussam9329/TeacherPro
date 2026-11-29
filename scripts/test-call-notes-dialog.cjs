const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');
// «إدارة ملاحظات المكالمات»: the guardian-number message, word for word.
const GUARDIAN_MESSAGE = [
  'عزيزي الطالب، الكود مالتك متوقف لأن رقم ولي الأمر المسجّل عدنا ما يشتغل.',
  '✅ حتى يرجع يتفعل:',
  'دزلنا رقمين لولي الأمر:',
  '1️⃣ رقم الأب',
  '2️⃣ رقم الأم',
  'ومعاهم اسمك الرباعي.',
  '⚠️ لازم تكون الأرقام آسياسيل أو زين، وتكون شغّالة.',
  'دزها بأسرع وقت حتى نكمّل إجراءات فتح الكود وما نتأخر عليك 🙏',
].join('\n');
const ts = require('typescript');
const { fakePage } = require('./fake-page-presence.cjs');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(
  path.join(root, 'src/components/teacher-pro/call-notes-management-dialog.tsx'),
  'utf8',
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
// validation.ts imports ./format (Arabic digits become English before searching).
const formatContext = { exports: {} };
vm.runInNewContext(ts.transpileModule(
  fs.readFileSync(path.join(root, 'src/lib/format.ts'), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText, formatContext);
const validationContext = { exports: {}, require: (name) => (name === './format' ? formatContext.exports : require(name)) };
vm.runInNewContext(ts.transpileModule(
  fs.readFileSync(path.join(root, 'src/lib/validation.ts'), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } },
).outputText, validationContext);

// Load the real pure helpers so contact filtering and Telegram links are tested
// together with the component rather than reproduced by a test double.
const helperModules = new Map();
function loadHelper(relative) {
  const file = path.resolve(root, relative);
  if (helperModules.has(file)) return helperModules.get(file);
  const context = {
    exports: {},
    URLSearchParams, // a browser global the helpers use
    require(name) {
      if (name.startsWith('@/')) return loadHelper(`src/${name.slice(2)}.ts`);
      if (name.startsWith('.')) return loadHelper(path.resolve(path.dirname(file), `${name}.ts`));
      return require(name);
    },
  };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText, context);
  helperModules.set(file, context.exports);
  return context.exports;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

// Execute the actual component with deterministic hooks and deferred requests.
// This exercises its async state transitions, not browser layout or Radix itself.
function harness() {
  let cursor = 0;
  let dirty = true;
  let effects = [];
  let tree;
  const slots = [];
  const reads = [];
  const writes = [];
  const errors = [];
  const reopens = [];
  const toasts = [];
  const copies = [];
  const opened = [];
  const page = fakePage({ open(url, target, features) { opened.push({ url, target, features }); } });
  let props = {
    open: true,
    onOpenChange() {},
    canManage: true,
  };
  const depsEqual = (left, right) => left && right &&
    left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) {
        slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      }
      return [slots[index].value, (next) => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) {
          slots[index].value = value;
          dirty = true;
        }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { current: initial };
      return slots[index];
    },
    useCallback(callback, deps) {
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index].deps, deps)) {
        slots[index] = { value: callback, deps };
      }
      return slots[index].value;
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index].deps, deps)) {
        slots[index] = { value: factory(), deps };
      }
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!slots[index] || !depsEqual(slots[index].deps, deps)) {
        const previous = slots[index];
        slots[index] = { deps, cleanup: previous?.cleanup };
        effects.push(() => {
          slots[index].cleanup?.();
          slots[index].cleanup = effect();
        });
      }
    },
  };
  const api = {
    list(signal, view = 'pending') {
      const request = deferred();
      reads.push({ ...request, signal, view });
      return request.promise;
    },
    resolve(note) {
      const request = deferred();
      writes.push({ ...request, note });
      return request.promise;
    },
    reopen(note) {
      const request = deferred();
      reopens.push({ ...request, note });
      return request.promise;
    },
  };
  const named = (names) => Object.fromEntries(names.map((name) => [name, name]));
  const jsx = (type, elementProps) => ({ type, props: elementProps });
  const dependencies = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'lucide-react': named(['Archive', 'Check', 'CheckCheck', 'ClipboardList', 'Loader2', 'LockKeyholeOpen', 'Radiation', 'RefreshCw', 'RotateCcw', 'Search', 'Send', 'SlidersHorizontal', 'X']),
    '@/components/ui/button': named(['Button']),
    '@/components/ui/dialog': named(['Dialog', 'DialogContent', 'DialogHeader', 'DialogTitle']),
    '@/components/ui/input': named(['Input']),
    '@/lib/call-notes-management-client': { callNotesManagementApi: api },
    '@/lib/teacherpro-sync': { emitTeacherProDataChanged() {} },
    '@/lib/user-presence': page.presence,
    '@/lib/user-toast': { toast: { error: (error) => errors.push(error), success: (message, options) => toasts.push({ message, options }) } },
    '@/lib/validation': validationContext.exports,
    '@/lib/call-contact-status': loadHelper('src/lib/call-contact-status.ts'),
    '@/lib/baghdad-time': loadHelper('src/lib/baghdad-time.ts'),
    '@/lib/format': loadHelper('src/lib/format.ts'),
    '@/lib/call-note-telegram': loadHelper('src/lib/call-note-telegram.ts'),
    '@/lib/code-closure-contact': {
      ...loadHelper('src/lib/code-closure-contact.ts'),
      copyText: (text, near) => { copies.push({ text, near }); return Promise.resolve(true); },
    },
    './student-registry-helpers': loadHelper('src/components/teacher-pro/student-registry-helpers.ts'),
    './student-contact-edit': named(['StudentContactEdit']),
    './withdraw-student-dialog': named(['WithdrawStudentDialog']),
    './ui-kit': named(['EmptyState', 'LoadingState']),
    './code-closures-dialog.css': {},
  };
  const context = {
    exports: {},
    require(name) {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    AbortController,
    Set,
    Map,
    window: page.window,
    document: page.document,
  };
  vm.runInNewContext(compiled, context);

  function render() {
    let count = 0;
    do {
      if (++count > 20) throw new Error('Unexpected render loop');
      dirty = false;
      cursor = 0;
      tree = context.exports.CallNotesManagementDialog(props);
      const pendingEffects = effects;
      effects = [];
      pendingEffects.forEach((effect) => effect());
    } while (dirty);
    return tree;
  }

  function walk(node, result = []) {
    if (!node) return result;
    if (Array.isArray(node)) {
      node.forEach((child) => walk(child, result));
    } else if (typeof node === 'object') {
      result.push(node);
      walk(node.props?.children, result);
    }
    return result;
  }

  return {
    reads, writes, errors, reopens, toasts, copies, render,
    async flush() {
      // Drain promises originating in the VM realm before applying state updates.
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    page,
    tick() { page.tick(); render(); },
    setVisibility(value) { page.setHidden(value === 'hidden'); render(); },
    // Nobody touches the page for `ms`; then the mouse moves.
    idle(ms) { page.advance(ms); render(); },
    input() { page.input(); render(); },
    unmount() { slots.forEach((slot) => slot?.cleanup?.()); },
    setProps(next) { props = { ...props, ...next }; render(); },
    nodes(type) { return walk(tree).filter((node) => node.type === type); },
    // «إنجاز» buttons: one per visible note (only for people allowed to manage).
    done() { return walk(tree).filter((node) => node.type === 'Button' && node.props['data-note-done'] === 'true'); },
    // Course and exam live under «تصفية».
    openFilters() {
      const toggle = walk(tree).find((node) => node.type === 'Button' && node.props['aria-expanded'] !== undefined && JSON.stringify(node.props.children).includes('تصفية'));
      if (toggle && !toggle.props['aria-expanded']) { toggle.props.onClick(); render(); }
    },
    // «المعلّقة» / «الأرشيف».
    switchView(key) { walk(tree).find((node) => node.type === 'button' && node.props['data-notes-view'] === key).props.onClick(); render(); },
    platformButtons() { return walk(tree).filter((node) => node.type === 'button' && String(node.props.className || '').includes('tp-notes__platform')); },
  restoreButtons() { return walk(tree).filter((node) => node.type === 'button' && String(node.props.className || '').includes('tp-notes__restore')); },
    opened,
    returns() { return walk(tree).filter((node) => node.type === 'Button' && node.props['data-note-return'] === 'true'); },
    pressedAction() { return walk(tree).find((node) => node.type === 'button' && node.props['data-action-filter'] && node.props['aria-pressed'] === true)?.props['data-action-filter']; },
    text() { return JSON.stringify(tree); },
  };
}

const note = (id = 'n1') => ({
  id,
  studentId: `student-${id}`,
  examId: 'exam1',
  notes: `ملاحظة تجريبية ${id}`,
  noteRevision: 1,
  noteResolved: false,
  createdAt: '2026-09-18T22:30:00.000Z',
  scope: 'exam',
  student: { id: `student-${id}`, name: `طالب تجريبي ${id}`, code: id, courseId: 'course1', course: { id: 'course1', name: 'الصيفية الأولى' } },
  exam: { id: 'exam1', name: 'امتحان تجريبي' },
  contactExam: { id: 'exam1', name: 'امتحان تجريبي' },
  contactStatus: 'لم يرد',
});

(async () => {
  let view = harness();
  view.render();
  assert.equal(view.reads.length, 1);
  view.tick();
  view.tick();
  assert.equal(view.reads.length, 1);
  assert.equal(view.reads[0].signal.aborted, false);
  view.reads[0].resolve({ notes: [note()] });
  await view.flush();
  assert.equal(view.done().length, 1);
  assert(view.text().includes('بتوقيت بغداد'), 'the time zone is said once for the list');
  assert(!view.text().includes('تاريخ الملاحظة'), 'no repeated label on every note');
  assert.equal(view.nodes('time')[0].props.dateTime, '2026-09-18T22:30:00.000Z');
  assert.equal(view.nodes('time')[0].props.children, '19 سبتمبر 2026');
  assert.equal(view.nodes('time')[1].props.dateTime, '2026-09-18T22:30:00.000Z');
  assert.equal(view.nodes('time')[1].props.children, '1:30 ص');
  console.log('PASS: slow reads survive multiple five-second polling ticks.');

  {
    // Nobody at the screen: the poll stops after 15 minutes without input or
    // while the tab is hidden; coming back reloads once, then polling resumes.
    const idleView = harness();
    idleView.render();
    idleView.reads[0].resolve({ notes: [note()] });
    await idleView.flush();
    idleView.idle(idleView.page.IDLE_MS - 1000);
    idleView.tick();
    assert.equal(idleView.reads.length, 2, 'still polling before the idle pause');
    idleView.reads[1].resolve({ notes: [note()] });
    await idleView.flush();
    idleView.idle(2000);
    idleView.tick();
    idleView.tick();
    assert.equal(idleView.reads.length, 2, 'an idle page sends no polling request');
    idleView.input();
    assert.equal(idleView.reads.length, 3, 'the first input after the pause reloads once');
    idleView.reads[2].resolve({ notes: [note()] });
    await idleView.flush();
    idleView.input();
    assert.equal(idleView.reads.length, 3, 'more input is not another reload');
    idleView.tick();
    assert.equal(idleView.reads.length, 4, 'polling resumes');
    idleView.reads[3].resolve({ notes: [note()] });
    await idleView.flush();
    idleView.setVisibility('hidden');
    idleView.tick();
    idleView.idle(idleView.page.IDLE_MS + 1000);
    idleView.tick();
    assert.equal(idleView.reads.length, 4, 'a hidden page sends nothing');
    idleView.setVisibility('visible');
    assert.equal(idleView.reads.length, 5, 'showing the tab again reloads once');
    idleView.unmount();
    assert.equal(idleView.page.intervalCount(), 0, 'closing stops the poll');
    assert.equal(idleView.page.listenerCount('window', 'pointermove'), 0, 'and stops watching input');
    console.log('PASS: an idle or hidden page stops the five-second poll; coming back reloads once and polling resumes.');
  }
  console.log('PASS: original note creation date and time use Baghdad, including next-day rollover.');

  for (const [createdAt, expectedDate, expectedTime] of [
    ['2026-09-23T21:00:00.000Z', '24 سبتمبر 2026', '12:00 ص'],
    ['2026-09-23T09:00:00.000Z', '23 سبتمبر 2026', '12:00 م'],
    ['2026-09-23T15:07:00.000Z', '23 سبتمبر 2026', '6:07 م'],
    ['invalid-date', '—', '—'],
  ]) {
    const clockView = harness();
    clockView.render();
    clockView.reads[0].resolve({ notes: [{ ...note(), createdAt }] });
    await clockView.flush();
    assert.equal(clockView.nodes('time')[0].props.children, expectedDate);
    assert.equal(clockView.nodes('time')[1].props.children, expectedTime);
    assert.equal(clockView.writes.length, 0);
  }
  console.log('PASS: Baghdad midnight, noon, minute padding and missing-date fallback do not alter notes.');

  view.done()[0].props.onClick();
  view.render();
  assert.equal(view.done().length, 0);
  view.tick();
  assert.equal(view.reads.length, 1);
  view.writes[0].reject(new Error('Network unavailable'));
  await view.flush();
  assert.equal(view.done().length, 1);
  assert.equal(view.errors.length, 1);
  assert.equal(view.reads.length, 2);
  console.log('PASS: immediate hide, failed-save recovery, and authoritative reload.');

  view.reads[1].resolve({ notes: [note(), note('n2')] });
  await view.flush();
  const boxes = view.done();
  boxes[0].props.onClick();
  boxes[1].props.onClick();
  view.render();
  assert.equal(view.done().length, 0);
  view.writes[1].resolve({});
  await view.flush();
  assert.equal(view.reads.length, 2);
  view.writes[2].resolve({});
  await view.flush();
  assert.equal(view.reads.length, 3);
  view.reads[2].resolve({ notes: [] });
  await view.flush();
  assert.equal(view.done().length, 0);
  console.log('PASS: concurrent completions reconcile after all writes settle.');

  view = harness();
  view.render();
  view.setProps({ open: false });
  view.setProps({ open: true });
  assert.equal(view.reads.length, 2);
  assert.equal(view.reads[0].signal.aborted, true);
  view.reads[0].resolve({ notes: [note('old')] });
  await view.flush();
  assert.equal(view.done().length, 0);
  view.reads[1].resolve({ notes: [note('new')] });
  await view.flush();
  assert(view.text().includes('طالب تجريبي new'));
  assert(!view.text().includes('طالب تجريبي old'));
  console.log('PASS: late responses from a previous opening cannot replace the current list.');

  view = harness();
  view.render();
  const first = note('first');
  first.student.name = 'أحمد علي';
  const second = {
    ...note('second'),
    examId: 'exam2',
    exam: { id: 'exam2', name: 'الامتحان الثاني' },
    notes: 'اتصل بولي الأمر غداً',
    student: { id: 'student-second', name: 'زهراء محمد', code: 'BIO-102', courseId: 'course2', course: { id: 'course2', name: 'الشتوية' } },
  };
  const general = { ...note('general'), examId: null, exam: null, scope: 'general' };
  view.reads[0].resolve({ notes: [first, second, general], totalCount: 3 });
  await view.flush();
  assert.equal(view.done().length, 3);
  assert(view.text().includes('المعروض 3 من 3 ملاحظة'));
  assert(view.text().includes('الامتحان الثاني'));
  assert(view.text().includes('آخر إجراء: '));
  view.openFilters();
  assert.equal(view.nodes('select')[0].props.value, '');
  assert.equal(view.nodes('select')[1].props.value, '');
  console.log('PASS: initial view includes every course, exam, and general note.');

  const selectCourse = (value) => {
    view.openFilters();
    view.nodes('select')[0].props.onChange({ target: { value } });
    view.render();
  };
  const selectExam = (value) => {
    view.openFilters();
    view.nodes('select')[1].props.onChange({ target: { value } });
    view.render();
  };
  const search = (value) => {
    view.nodes('Input')[0].props.onChange({ target: { value } });
    view.render();
  };
  selectExam('exam1');
  assert.equal(view.done().length, 1);
  // A general note's latest contact exam does not make it an exam-specific note.
  assert(!view.text().includes('ملاحظة تجريبية general'));
  selectCourse('course1');
  assert.equal(view.nodes('select')[1].props.value, 'exam1');
  selectCourse('course2');
  assert.equal(view.nodes('select')[1].props.value, '');
  assert.equal(view.done().length, 1);
  assert(view.text().includes('المعروض 1 من 3 ملاحظة'));
  selectCourse('');
  selectExam('__general__');
  assert.equal(view.done().length, 1);
  assert(view.text().includes('ملاحظة تجريبية general'));
  selectExam('');
  search('احمد');
  assert.equal(view.done().length, 1);
  assert(view.text().includes('أحمد علي'));
  search('BIO102');
  assert.equal(view.done().length, 0);
  search('BIO-102');
  assert.equal(view.done().length, 1);
  search('ولي الامر');
  assert.equal(view.done().length, 1);
  console.log('PASS: search and course/exam filters narrow the global list with accurate totals.');

  view.tick();
  assert.equal(view.reads.length, 2);
  view.reads[1].resolve({ notes: [first, second, general, note('added')], totalCount: 4 });
  await view.flush();
  assert.equal(view.nodes('Input')[0].props.value, 'ولي الامر');
  assert.equal(view.done().length, 1);
  assert(view.text().includes('المعروض 1 من 4 ملاحظة'));
  view.nodes('Button').find((node) => JSON.stringify(node).includes('مسح الفلاتر')).props.onClick();
  view.render();
  assert.equal(view.done().length, 4);
  assert.equal(view.nodes('Input')[0].props.value, '');
  assert.equal(view.nodes('select')[0].props.value, '');
  assert.equal(view.nodes('select')[1].props.value, '');
  console.log('PASS: polling preserves entered filters; clear restores the complete list.');

  selectCourse('course2');
  selectExam('exam2');
  view.tick();
  view.reads[2].resolve({ notes: [first, general], totalCount: 2 });
  await view.flush();
  assert.equal(view.nodes('select')[0].props.value, 'course2');
  assert.equal(view.nodes('select')[1].props.value, 'exam2');
  assert.equal(view.done().length, 0);
  assert(view.nodes('option').some((node) => node.props.value === 'course2' && node.props.children === 'الشتوية'));
  assert(view.nodes('option').some((node) => node.props.value === 'exam2' && node.props.children === 'الامتحان الثاني'));
  view.setProps({ open: false });
  view.setProps({ open: true });
  assert.equal(view.nodes('Input')[0].props.value, '');
  assert.equal(view.nodes('select').length, 0, 'every reopening starts with «تصفية» closed');
  view.openFilters();
  assert.equal(view.nodes('select')[0].props.value, '');
  assert.equal(view.nodes('select')[1].props.value, '');
  view.reads[3].resolve({ notes: [first, second, general], totalCount: 3 });
  await view.flush();
  assert.equal(view.done().length, 3);
  console.log('PASS: completed filter facets stay labelled; every reopening starts unfiltered.');

  view = harness();
  view.render();
  const actionNotes = ['', 'تم الاتصال', 'لم يرد', 'الرقم خاطئ'].map((contactStatus, index) => ({
    ...note(`action-${index}`), contactStatus,
    student: {
      ...note(`action-${index}`).student,
      telegram: index === 0 ? '123456789' : index === 1 ? '@legacy_student' : null,
      username: index === 2 ? '@current_student' : null,
    },
  }));
  view.reads[0].resolve({ notes: actionNotes });
  await view.flush();
  assert.equal(view.nodes('a').length, 2, 'Numeric IDs and missing Telegram values must not create broken links.');
  // The chat opens with the guardian-number message already typed in.
  const typed = '&text=' + encodeURIComponent(GUARDIAN_MESSAGE);
  assert(view.nodes('a').some((node) => node.props.href === 'tg://resolve?domain=legacy_student' + typed));
  assert(view.nodes('a').some((node) => node.props.href === 'tg://resolve?domain=current_student' + typed));
  assert(view.text().includes('123456789'));
  assert(!view.text().includes('تليگرام غير متوفر'), 'a missing Telegram shows nothing');
  // The Telegram button also copies the message, word for word, in case the app leaves the box empty.
  const chatLink = view.nodes('a').find((node) => node.props.href === 'tg://resolve?domain=current_student' + typed);
  const clicked = { tagName: 'A' };
  chatLink.props.onClick({ currentTarget: clicked });
  await view.flush();
  assert.equal(view.copies.length, 1);
  assert.equal(view.copies[0].near, clicked, 'copied next to the clicked link, inside the dialog');
  assert.equal(view.copies[0].text, GUARDIAN_MESSAGE);
  assert.match(view.toasts.at(-1).message, /والرسالة مكتوبة بيها — اضغط إرسال/);
  view.toasts.length = 0;
  const selectAction = (value) => {
    view.nodes('button').find((node) => node.props['data-action-filter'] === value).props.onClick();
    view.render();
  };
  for (const [index, filter] of ['no-action', 'contacted', 'unanswered', 'wrong'].entries()) {
    selectAction(filter);
    assert.equal(view.done().length, 1);
    assert(view.text().includes(`ملاحظة تجريبية action-${index}`));
    assert(view.text().includes('المعروض 1 من 4 ملاحظة'));
  }
  selectAction('unanswered');
  selectCourse('course1');
  selectExam('exam1');
  search('current_student');
  assert.equal(view.done().length, 1, 'Action, course, exam, and Telegram search combine.');
  search('legacy_student');
  assert.equal(view.done().length, 0);
  search('');
  view.tick();
  view.reads[1].resolve({ notes: actionNotes.filter((item) => item.contactStatus !== 'لم يرد') });
  await view.flush();
  assert.equal(view.pressedAction(), 'unanswered', 'Polling preserves the action filter when its last match disappears.');
  assert.equal(view.done().length, 0);
  view.nodes('Button').find((node) => JSON.stringify(node).includes('مسح الفلاتر')).props.onClick();
  view.render();
  assert.equal(view.pressedAction(), 'all');
  assert.equal(view.done().length, 3);
  selectAction('wrong');
  view.setProps({ open: false });
  view.setProps({ open: true });
  assert.equal(view.pressedAction(), 'all');
  console.log('PASS: action filters combine, preserve polling state, reset correctly, and display/search Telegram handles safely.');

  view = harness();
  view.setProps({ canManage: false });
  view.reads[0].resolve({ notes: [note()] });
  await view.flush();
  assert.equal(view.done().length, 0, 'view-only users see the note without «إنجاز»');
  assert(view.text().includes('ملاحظة تجريبية n1'));
  await view.flush();
  assert.equal(view.writes.length, 0);
  console.log('PASS: users with view-only access cannot complete notes.');

  // One card per student, newest note first; the action buttons carry counts.
  view = harness();
  view.render();
  const older = { ...note('older'), studentId: 'same', createdAt: '2026-09-20T08:00:00.000Z', contactStatus: '' };
  older.student = { ...older.student, id: 'same', name: 'سلمان' };
  const newer = { ...note('newer'), studentId: 'same', createdAt: '2026-09-27T17:11:00.000Z', contactStatus: 'لم يرد' };
  newer.student = { ...newer.student, id: 'same', name: 'سلمان' };
  const other = { ...note('other'), createdAt: '2026-09-23T15:07:00.000Z', contactStatus: 'تم الاتصال' };
  view.reads[0].resolve({ notes: [older, other, newer] });
  await view.flush();
  const cards = view.nodes('li').filter((node) => node.props.className === 'tp-notes__card');
  assert.equal(cards.length, 2, 'two students, two cards');
  assert(JSON.stringify(cards[0]).includes('سلمان'), 'the student with the newest note comes first');
  assert(JSON.stringify(cards[0]).includes('ملاحظتان'));
  const firstCardNotes = JSON.stringify(cards[0]);
  assert(firstCardNotes.indexOf('ملاحظة تجريبية newer') < firstCardNotes.indexOf('ملاحظة تجريبية older'), 'newest note first inside the card');
  const chipCount = (key) => {
    const chip = view.nodes('button').find((node) => node.props['data-action-filter'] === key);
    return JSON.stringify(chip.props.children).match(/"children":(\d+)/)?.[1];
  };
  assert.equal(chipCount('all'), '3');
  assert.equal(chipCount('unanswered'), '1');
  assert.equal(chipCount('contacted'), '1');
  assert.equal(chipCount('no-action'), '1');
  assert.equal(chipCount('wrong'), '0');
  console.log('PASS: one card per student, newest first, and counted action buttons.');

  // «إنجاز» offers «تراجع», which reopens the same note.
  view.done()[0].props.onClick();
  view.render();
  view.writes[0].resolve({});
  await view.flush();
  assert.equal(view.toasts.length, 1);
  assert.equal(view.toasts[0].options.action.label, 'تراجع');
  view.toasts[0].options.action.onClick();
  assert.equal(view.reopens.length, 1);
  assert.equal(view.reopens[0].note.id, 'newer');
  console.log('PASS: a completed note can be reopened from the confirmation.');

  // Completed notes never disappear: «الأرشيف» lists them, latest completed
  // first, with who completed them and when, and «إرجاع» sends one back.
  view = harness();
  view.render();
  view.reads[0].resolve({ notes: [note('waiting')] });
  await view.flush();
  view.switchView('archive');
  const archiveRead = view.reads.at(-1);
  assert.equal(archiveRead.view, 'archive', 'the archive asks the server for the completed notes');
  const doneEarly = { ...note('early'), noteResolved: true, resolvedAt: '2026-10-01T09:00:00.000Z', resolvedBy: 'موظف أ' };
  const doneLate = { ...note('late'), noteResolved: true, resolvedAt: '2026-10-05T12:30:00.000Z', resolvedBy: 'موظف ب' };
  archiveRead.resolve({ notes: [doneEarly, doneLate] });
  await view.flush();
  assert.equal(view.done().length, 0, 'no «إنجاز» in the archive');
  assert.equal(view.returns().length, 2, 'every archived note has «إرجاع»');
  const archived = view.text();
  assert(archived.indexOf('ملاحظة تجريبية late') < archived.indexOf('ملاحظة تجريبية early'), 'latest completed first');
  assert(archived.includes('بواسطة موظف ب') && archived.includes('الأرشيف (المنجزة)'));
  view.tick();
  assert.equal(view.reads.at(-1), archiveRead, 'the archive is not polled every five seconds');
  view.returns()[0].props.onClick();
  view.render();
  assert.equal(view.reopens.at(-1).note.id, 'late');
  view.reopens.at(-1).resolve({});
  await view.flush();
  assert.match(view.toasts.at(-1).message, /رجعت ملاحظة .* إلى المعلّقة/);
  view.switchView('pending');
  assert.equal(view.reads.at(-1).view, 'pending');
  console.log('PASS: completed notes stay in «الأرشيف» and «إرجاع» sends one back.');

  // The platform button from «إغلاق الكودات»: only when the server allows it,
  // it copies the student's phone the platform's way and opens the platform.
  view = harness();
  view.render();
  view.reads[0].resolve({ notes: [{ ...note('np'), student: { ...note('np').student, phone: null } }] });
  await view.flush();
  assert.equal(view.platformButtons().length, 0, 'no platform button without the server\'s permission');
  assert.equal(view.restoreButtons().length, 0, 'nor its green twin');
  view = harness();
  view.render();
  const withPhone = { ...note('ph'), student: { ...note('ph').student, phone: '07705550679' } };
  view.reads[0].resolve({ notes: [withPhone], platform: true });
  await view.flush();
  assert.equal(view.platformButtons().length, 1);
  const platformButton = { tagName: 'BUTTON' };
  view.platformButtons()[0].props.onClick({ currentTarget: platformButton });
  await view.flush();
  assert.equal(view.copies.at(-1).text, '009647705550679');
  assert.equal(view.copies.at(-1).near, platformButton);
  const mzRequest = (action) => `https://www.mz-academy.com/ar/teachers/users/active#${new URLSearchParams({ 'tp-do': action, 'tp-phone': '009647705550679', 'tp-student': withPhone.student.name })}`;
  assert.deepEqual(view.opened.at(-1), { url: mzRequest('close'), target: '_blank', features: 'noopener,noreferrer' }, '☢️ asks «أداة مرماز» to close the code');
  assert.match(view.toasts.at(-1).message, /نُسخ رقم الطالب 009647705550679/);
  assert.equal(view.platformButtons()[0].props['data-done'], true, 'the button shows it was used');
  const restoreButtons = view.restoreButtons();
  assert.equal(restoreButtons.length, 1, 'the green open-code button sits beside ☢️');
  assert.equal(restoreButtons[0].props.children.type, 'LockKeyholeOpen');
  const restoreButton = { tagName: 'BUTTON' };
  restoreButtons[0].props.onClick({ currentTarget: restoreButton });
  await view.flush();
  assert.deepEqual(view.opened.at(-1), { url: mzRequest('open'), target: '_blank', features: 'noopener,noreferrer' }, 'the green button asks to open the code');
  assert.equal(view.copies.at(-1).near, restoreButton, 'it copies the phone too');
  assert.equal(view.restoreButtons()[0].props['data-done'], undefined, 'opening is not the ☢️ step');
  console.log('PASS: ☢️ asks «أداة مرماز» to close the code and its green twin to open it; both copy the phone, as in «إغلاق الكودات».');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
