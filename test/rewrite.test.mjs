// Offline fixture tests for the only destructive code path: archive rewrite.
// Run with: node --test test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __internals as P } from '../index.js';

function makeSession(turns = 12) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-test-'));
  const id = 'session-test-0000-0000-0000-000000000001';
  const header = JSON.stringify({ type: 'session', version: 4, id, createdAt: 1, cwd: dir, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' });
  const preamble = [
    JSON.stringify({ type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } }),
    JSON.stringify({ type: 'sandbox/mode', seq: 1, time: 1, data: { mode: 'workspace-write' } }),
  ];
  const turnLines = [];
  let seq = 2;
  for (let n = 1; n <= turns; n++) {
    turnLines.push([
      JSON.stringify({ type: 'turn/start', seq: seq++, time: n, data: { turn: n } }),
      JSON.stringify({ type: 'user/message', seq: seq++, time: n, data: { role: 'user', content: [{ type: 'text', text: 'QUESTION-' + n }] } }),
      JSON.stringify({ type: 'assistant/message', seq: seq++, time: n, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'ANSWER-' + n }] } } }),
      JSON.stringify({ type: 'turn/end', seq: seq++, time: n, data: { turn: n } }),
    ].join('\n') + '\n');
  }
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(P.buildBlocks(header, preamble, turnLines).map(P.zframe)));
  return { dir, file, id, s: { id, file }, original: fs.readFileSync(file), originalText: P.decodeAllStrict(file) };
}

test('delete a middle turn, keep event and turn coordinates contiguous', () => {
  const x = makeSession(12);
  try {
    const before = P.parseArchiveEvents(x.originalText).turns;
    assert.equal(before.length, 12);
    const r = P.rewriteArchive(x.s, { removeTurns: [5], restore: [] });
    assert.equal(r.ok, true, r.msg);
    const after = P.parseArchiveEvents(P.decodeAllStrict(x.file)).turns;
    assert.equal(after.length, 11);
    assert.deepEqual(after.map((t) => t.n), Array.from({ length: 11 }, (_, i) => i + 1));
    assert.equal(after.some((t) => t.events.some((e) => JSON.stringify(e).includes('QUESTION-5'))), false);
    assert.equal(after.some((t) => t.events.some((e) => JSON.stringify(e).includes('QUESTION-6'))), true);
    assert.ok(fs.existsSync(path.join(x.dir, r.bak)), 'backup exists');
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('restore a removed turn reproduces the original archive exactly', () => {
  const x = makeSession(12);
  try {
    const parsed = P.parseArchiveEvents(x.originalText);
    const turn = parsed.turns.find((t) => t.n === 5);
    const rec = { n: 5, time: turn.time, lines: turn.events.map((e) => JSON.stringify(e)) };
    assert.equal(P.rewriteArchive(x.s, { removeTurns: [5], restore: [] }).ok, true);
    const r = P.rewriteArchive(x.s, { removeTurns: [], restore: [rec] });
    assert.equal(r.ok, true, r.msg);
    assert.equal(P.decodeAllStrict(x.file), x.originalText);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('a torn final frame is refused and the original file is untouched', () => {
  const x = makeSession(6);
  try {
    const buf = x.original;
    fs.writeFileSync(x.file, buf.subarray(0, buf.length - 5));
    const before = fs.readFileSync(x.file);
    assert.throws(() => P.rewriteArchive(x.s, { removeTurns: [2], restore: [] }), /incomplete final zstd frame|frame|corrupt/i);
    assert.deepEqual(fs.readFileSync(x.file), before);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('parse rejects a seq gap', () => {
  const x = makeSession(3);
  try {
    const lines = x.originalText.split('\n').filter(Boolean);
    const events = lines.slice(1).map((l) => JSON.parse(l));
    events[1].seq += 1; // introduce a gap
    const text = lines[0] + '\n' + events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    assert.throws(() => P.parseArchiveEvents(text), /seq/i);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});
