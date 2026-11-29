// Manifest contract with the Host: DSH reads top-level `engines.dsh` first (and only
// falls back to @deepseek-ai/dsh* peer ranges when it is absent). A nested
// `dsh.engines.dsh` is ignored, so asserting it here prevents the guard from silently
// regressing to "no constraint".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const root = new URL('..', import.meta.url);
const pkg = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));
const index = fs.readFileSync(new URL('index.js', root), 'utf8');
const client = fs.readFileSync(new URL('lib/client.js', root), 'utf8');

test('the Host-visible engines.dsh range exists and has an upper bound', () => {
  assert.equal(typeof pkg.engines, 'object');
  assert.equal(typeof pkg.engines.node, 'string');
  assert.equal(typeof pkg.engines.dsh, 'string', 'engines.dsh must be top-level: the Host ignores nested dsh.engines');
  assert.match(pkg.engines.dsh, /^>=0\.2\.1-rc\.5\s+<0\.3\.0-0$/);
  assert.equal(pkg.dsh.engines, undefined, 'dsh.engines is not read by the Host; keep the range top-level only');
});

test('bundle and client entry points are declared where the Host looks', () => {
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.client.platform, 'web');
  assert.equal(pkg.main, 'index.js');
  assert.ok(pkg.files.includes('lib'));
});

test('version strings stay in sync across the package, server and client', () => {
  assert.match(index, new RegExp('^// dsh-turn-recycle v' + pkg.version.replace(/\./g, '\\.')));
  const m = client.match(/const VERSION = '([^']+)'/);
  assert.ok(m, 'client declares a VERSION');
  assert.equal(m[1], pkg.version);
});
