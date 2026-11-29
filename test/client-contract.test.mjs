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

function loadClient() {
  let mod;
  const sandbox = {
    document: { hidden: false },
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

test('the periodic scan is a slow fallback and pauses while the tab is hidden', () => {
  // Contract, not implementation detail: MutationObserver does the reactive work, so
  // the timer must not run every couple of seconds, and must skip hidden tabs.
  assert.match(source, /setInterval\(\(\) => \{ if \(!document\.hidden\) scan\(\); \}, (\d+)\)/);
  const ms = Number(source.match(/setInterval\(\(\) => \{ if \(!document\.hidden\) scan\(\); \}, (\d+)\)/)[1]);
  assert.ok(ms >= 5000, 'fallback interval should be at least 5s, got ' + ms);
  assert.match(source, /visibilitychange/);
});
