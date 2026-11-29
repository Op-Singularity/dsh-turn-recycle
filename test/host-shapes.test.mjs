// Host-shaped archive tests.
//
// rewrite.test.mjs covers the rewriter with a minimal synthetic event stream. This
// file adds the event vocabulary the real Host writes (tool calls/results, step
// bookkeeping, surfaceOp appends, inbox splices) so the parser and the rewriter are
// exercised on the shapes that actually occur in `session.v4` archives. The events
// are written by hand here — no transcript content is copied into the repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __internals as P } from '../index.js';

const header = {
  type: 'session', version: 4, id: 'session-host-shapes-0000-0000-000000000001',
  createdAt: 1, cwd: '/workspace/demo', isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
};
const preamble = [
  { type: 'sandbox/mode', seq: 0, time: 1, data: { mode: 'workspace-write', source: 'preset' } },
  { type: 'permission/preset', seq: 1, time: 1, data: { preset: 'workspace-write' } },
];

function messageEvents(seq, turn) {
  const step = 1;
  return [
    { type: 'turn/start', seq, time: turn, data: { turn } },
    { type: 'step/start', seq: seq + 1, time: turn, data: { turn, step } },
    {
      type: 'user/message', seq: seq + 2, time: turn, surfaceOp: 'append',
      data: { role: 'user', id: 'u-' + turn, content: [{ type: 'text', text: 'QUESTION-' + turn }] },
    },
    {
      type: 'assistant/message', seq: seq + 3, time: turn, surfaceOp: 'append',
      data: {
        turn, step,
        message: {
          role: 'assistant', id: 'a-' + turn,
          content: [
            { type: 'reasoning', text: 'THINK-' + turn },
            { type: 'tool-call', id: 'tc-' + turn, name: 'run_code', arguments: '{"code":"1+1"}' },
          ],
          source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
        },
      },
    },
    {
      type: 'tool/call', seq: seq + 4, time: turn,
      data: { turn, step, callId: 'c-' + turn, name: 'run_code', arguments: '{"code":"1+1"}' },
    },
    {
      type: 'tool/result', seq: seq + 5, time: turn, surfaceOp: 'append', sourceEventSeqs: [seq + 3],
      data: {
        turn, step,
        message: {
          role: 'tool', toolCallId: 'c-' + turn, isError: false, id: 'r-' + turn,
          source: { kind: 'tool', callId: 'c-' + turn },
          content: [{ type: 'text', text: 'RESULT-' + turn }],
        },
      },
    },
    {
      type: 'assistant/message', seq: seq + 6, time: turn, surfaceOp: 'append',
      data: {
        turn, step,
        message: { role: 'assistant', id: 'b-' + turn, content: [{ type: 'text', text: 'ANSWER-' + turn }] },
      },
    },
    { type: 'step/end', seq: seq + 7, time: turn, data: { turn, step } },
    { type: 'turn/end', seq: seq + 8, time: turn, data: { turn, reason: { kind: 'completed' } } },
  ];
}

function makeArchive(turns = 3) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-host-'));
  const id = header.id;
  const turnLines = [];
  let seq = preamble.length;
  for (let n = 1; n <= turns; n++) {
    const evs = messageEvents(seq, n);
    seq += evs.length;
    turnLines.push(evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(P.buildBlocks(JSON.stringify(header), preamble.map((e) => JSON.stringify(e)), turnLines).map(P.zframe)));
  return { dir, file, s: { id, file }, original: fs.readFileSync(file), originalText: P.decodeAllStrict(file) };
}

test('host-shaped events parse: turns, tool results and surface appends', () => {
  const x = makeArchive(3);
  try {
    const parsed = P.parseArchiveEvents(x.originalText);
    assert.equal(parsed.preamble.length, preamble.length);
    assert.deepEqual(parsed.turns.map((t) => t.n), [1, 2, 3]);
    const toolResults = parsed.turns.flatMap((t) => t.events).filter((e) => e.type === 'tool/result');
    assert.equal(toolResults.length, 3);
    assert.ok(toolResults.every((e) => Array.isArray(e.sourceEventSeqs) && e.sourceEventSeqs.length === 1));
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('deleting a tool-heavy middle turn keeps seq/turn contiguous and drops its tool result', () => {
  const x = makeArchive(3);
  try {
    const r = P.rewriteArchive(x.s, { removeTurns: [2], restore: [] });
    assert.equal(r.ok, true, r.msg);
    const text = P.decodeAllStrict(x.file);
    const parsed = P.parseArchiveEvents(text);
    assert.deepEqual(parsed.turns.map((t) => t.n), [1, 2]);
    const all = parsed.turns.flatMap((t) => t.events);
    assert.equal(all.some((e) => JSON.stringify(e).includes('QUESTION-2')), false);
    assert.equal(all.some((e) => JSON.stringify(e).includes('RESULT-2')), false);
    assert.equal(all.some((e) => JSON.stringify(e).includes('QUESTION-3')), true);
    // every seq reference still points at an earlier event
    for (const e of all) {
      if (!e.sourceEventSeqs) continue;
      for (const n of e.sourceEventSeqs) assert.ok(n < e.seq, 'sourceEventSeqs must point backwards');
    }
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('restoring that turn reproduces the original archive byte for byte', () => {
  const x = makeArchive(3);
  try {
    const turn = P.parseArchiveEvents(x.originalText).turns.find((t) => t.n === 2);
    const rec = { n: 2, time: turn.time, lines: turn.events.map((e) => JSON.stringify(e)) };
    assert.equal(P.rewriteArchive(x.s, { removeTurns: [2], restore: [] }).ok, true);
    assert.equal(P.rewriteArchive(x.s, { removeTurns: [], restore: [rec] }).ok, true);
    assert.equal(P.decodeAllStrict(x.file), x.originalText);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('a surface replacement whose sourceEventSeqs omit the shadowed message is refused', () => {
  const x = makeArchive(1);
  try {
    const lines = x.originalText.split('\n').filter(Boolean);
    const evs = lines.slice(1).map((l) => JSON.parse(l));
    const assistant = evs.find((e) => e.type === 'assistant/message');
    const result = evs.find((e) => e.type === 'tool/result');
    // replace the assistant message on the surface, but claim the sandbox mode as its source
    result.surfaceOp = { startSeq: assistant.seq, endSeq: assistant.seq };
    result.sourceEventSeqs = [0];
    const text = lines[0] + '\n' + evs.map((e) => JSON.stringify(e)).join('\n') + '\n';
    const parsed = P.parseArchiveEvents(text);
    const all = [...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)];
    P.validateArchiveEvents(all);
    assert.throws(() => P.validateSurface(all), /sourceEventSeqs|surface/i);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});
