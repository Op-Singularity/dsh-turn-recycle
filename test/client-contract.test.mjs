// Selector contract for the web client — the module that has historically been the
// most fragile part of this plugin. The test loads lib/client.js in a VM with a
// module-loader shim (no DOM, no network) and asserts how the Host's own attributes
// are parsed. If DSH changes `data-chat-turn` / `data-conversation-session`, this
// fails before the UI does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

function loadClient(overrides = {}, src = source) {
  let mod;
  const fakeEl = () => ({
    style: {}, hidden: false, title: '', textContent: '', className: '', onclick: null,
    setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, addEventListener() {},
    insertAdjacentElement() {},
  });
  // Keep the caller's document object as the sandbox document (same identity): the
  // client reads `document.hidden` from its closure, so a test that flips `hidden`
  // on a *copy* would never reach the code under test.
  const document = overrides.document || {};
  const defaults = {
    hidden: false,
    title: 'test',
    head: { appendChild() {} },
    body: { appendChild() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: fakeEl,
    addEventListener() {},
    removeEventListener() {},
  };
  for (const k of Object.keys(defaults)) if (!(k in document)) document[k] = defaults[k];
  const sandbox = {
    document,
    location: { href: 'http://localhost/' },
    fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) }),
    getComputedStyle: () => ({}),
    MutationObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    setInterval: overrides.setInterval || (() => 1),
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: {
      __ModuleLoader__: {
        load(entry) {
          assert.equal(entry.id, '@opsingularity/dsh-turn-recycle');
          mod = entry.factory();
        },
      },
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'lib/client.js' });
  return mod;
}

const el = (attrs) => ({ getAttribute: (k) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null) });

test('loads under the Host module loader with the expected plugin id and exports', () => {
  const mod = loadClient();
  assert.equal(typeof mod.apply, 'function');
  assert.equal(mod.inject.length, 0);
  assert.equal(typeof mod.__test.turnNo, 'function');
});

test('data-chat-turn is parsed as a positive safe integer, never guessed', () => {
  const { turnNo } = loadClient().__test;
  const cases = [
    [{ 'data-chat-turn': '1' }, 1],
    [{ 'data-chat-turn': '12' }, 12],
    [{ 'data-chat-turn': '999999' }, 999999],
    [{ 'data-chat-turn': '0' }, null],
    [{ 'data-chat-turn': '-3' }, null],
    [{ 'data-chat-turn': '1.5' }, null],
    [{ 'data-chat-turn': '1e3' }, 1000],
    [{ 'data-chat-turn': 'abc' }, null],
    [{ 'data-chat-turn': '' }, null],
    [{ 'data-chat-turn': ' 7 ' }, 7],
    [{ 'data-chat-turn': '9007199254740993' }, null], // not a safe integer
    [{}, null],
  ];
  for (const [attrs, expected] of cases) {
    assert.equal(turnNo(el(attrs)), expected, 'data-chat-turn=' + JSON.stringify(attrs['data-chat-turn']));
  }
  assert.equal(turnNo(null), null);
});

test('data-conversation-session is read from the conversation root, empty when absent', () => {
  const { sessionOf } = loadClient().__test;
  assert.equal(sessionOf(el({ 'data-conversation-session': 'session-abc' })), 'session-abc');
  assert.equal(sessionOf(el({ 'data-conversation-session': '' })), '');
  assert.equal(sessionOf(el({})), '');
  assert.equal(sessionOf(null), '');
});

test('turn/root lookup uses closest() on the Host attributes, not message text', () => {
  const { turnElOf, rootOf } = loadClient().__test;
  const root = el({ 'data-conversation-session': 'session-abc' });
  const turn = el({ 'data-chat-turn': '4' });
  const closest = (sel) => (sel === '[data-chat-turn]' ? turn : sel === '[data-conversation-session]' ? root : null);
  const child = { closest };
  assert.equal(turnElOf(child), turn);
  assert.equal(rootOf(child), root);
  assert.equal(turnElOf(null), null);
  assert.equal(rootOf(null), null);
});

// The fallback-timer contract, as a reusable scenario so the mutation test below
// can prove these assertions actually fail when the guard is removed.
async function timerScenario(src = source) {
  let interval = null;
  let polls = 0;
  const document = {
    querySelectorAll: () => { polls += 1; return []; },
  };
  const mod = loadClient({ document, setInterval: (fn, ms) => { interval = { fn, ms }; return 42; } }, src);
  mod.apply({ effect: (fn) => fn() });

  if (!interval) throw new Error('apply() registers a fallback timer');
  if (!(interval.ms >= 5000)) throw new Error('fallback interval should be at least 5s, got ' + interval.ms);

  // scan() is async and re-entrancy-guarded: wait until the initial scan started by
  // apply() has settled, otherwise "no change" could just mean "a scan was already
  // running", and a later change could be that very initial scan finishing.
  const quiesce = async () => {
    let stable = 0;
    let prev = -1;
    for (let i = 0; i < 200 && stable < 2; i++) {
      prev = polls;
      await new Promise((r) => setImmediate(r));
      if (polls === prev) stable += 1; else stable = 0;
    }
    if (stable < 2) throw new Error('scan never settled');
  };
  await quiesce();
  const before = polls;
  if (before === 0) throw new Error('initial scan never touched the DOM');

  document.hidden = true;
  interval.fn();
  await quiesce();
  if (polls !== before) throw new Error('hidden tab must not scan (polls ' + before + ' -> ' + polls + ')');

  document.hidden = false;
  interval.fn();
  await quiesce();
  if (!(polls > before)) throw new Error('visible tab scans on the fallback tick');
}

test('the periodic scan is a slow fallback and pauses while the tab is hidden', async () => {
  await timerScenario();
});

// Self-proving test: the same scenario must fail on a client that drops the hidden-tab
// guard. Without this, a refactor could quietly turn the test above into a no-op (it
// did exactly that before: the hidden flag was flipped on a copy of the sandbox
// document, and assertions ran before the async scan had touched the DOM).
test('the timer test has teeth: a client without the hidden guard fails it', async () => {
  const mutated = source.replace(/if \(!document\.hidden\)\s*scan\(\);/, 'scan();');
  assert.notEqual(mutated, source, 'mutation target not found — update the mutation if the guard was rewritten');
  await assert.rejects(timerScenario(mutated), /hidden tab must not scan/);
});
