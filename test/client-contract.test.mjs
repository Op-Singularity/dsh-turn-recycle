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

function loadClient(overrides = {}) {
  let mod;
  const fakeEl = () => ({
    style: {}, hidden: false, title: '', textContent: '', className: '', onclick: null,
    setAttribute() {}, removeAttribute() {}, appendChild() {}, remove() {}, addEventListener() {},
    insertAdjacentElement() {},
  });
  const document = Object.assign({
    hidden: false,
    title: 'test',
    head: { appendChild() {} },
    body: { appendChild() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: fakeEl,
    addEventListener() {},
    removeEventListener() {},
  }, overrides.document || {});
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
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });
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

test('the periodic scan is a slow fallback and pauses while the tab is hidden', async () => {
  // Behaviour, not source text: run apply() with a fake timer, then invoke the
  // recorded callback. The scan itself is observed through document.querySelectorAll.
  let interval = null;
  let polls = 0;
  const document = {
    querySelectorAll: () => { polls += 1; return []; },
  };
  const mod = loadClient({ document, setInterval: (fn, ms) => { interval = { fn, ms }; return 42; } });
  mod.apply({ effect: (fn) => fn() });

  assert.ok(interval, 'apply() registers a fallback timer');
  assert.ok(interval.ms >= 5000, 'fallback interval should be at least 5s, got ' + interval.ms);

  const before = polls;
  document.hidden = true;
  interval.fn();
  assert.equal(polls, before, 'hidden tab must not scan');

  document.hidden = false;
  interval.fn();
  await new Promise((r) => setImmediate(r));
  assert.ok(polls > before, 'visible tab scans on the fallback tick');
});
