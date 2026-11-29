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

// The Host writes tool/result *replacements*: an event late in the log that re-states an
// earlier turn's tool result with updated content. Its data.turn points at the replaced
// turn, not at the turn it sits in, and the Host requires every field except
// message.content to match the replaced event. Deleting an unrelated turn must leave
// data.turn alone; v2.2.2 blanket-renumbered it to the containing turn, which the Host
// rejects at fold time ("tool/result surface replacement may change only content").
function makeArchiveWithReplacement() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-host-repl-'));
  const flat = [];
  let seq = preamble.length;
  for (let n = 1; n <= 3; n++) {
    const evs = messageEvents(seq, n);
    seq += evs.length;
    flat.push(...evs);
  }
  const result1 = flat.find((e) => e.type === 'tool/result' && e.data.turn === 1);
  const replacement = {
    type: 'tool/result', seq: -1, time: 3,
    surfaceOp: { op: 'replace', startSeq: result1.seq, endSeq: result1.seq },
    sourceEventSeqs: [result1.seq],
    data: JSON.parse(JSON.stringify(result1.data)),
  };
  replacement.data.message.content = [{ type: 'text', text: 'RESULT-1-updated' }];
  const stepEnd3 = flat.findIndex((e) => e.type === 'step/end' && e.data.turn === 3);
  flat.splice(stepEnd3, 0, replacement);
  const map = new Map(flat.map((e, i) => [e.seq, preamble.length + i]));
  for (const e of flat) {
    e.seq = map.get(e.seq);
    if (Array.isArray(e.sourceEventSeqs)) e.sourceEventSeqs = e.sourceEventSeqs.map((s) => map.get(s));
    if (e.surfaceOp && typeof e.surfaceOp === 'object') {
      e.surfaceOp.startSeq = map.get(e.surfaceOp.startSeq);
      e.surfaceOp.endSeq = map.get(e.surfaceOp.endSeq);
    }
  }
  const chunks = [];
  let cur = [];
  for (const e of flat) {
    if (e.type === 'turn/start') { if (cur.length) chunks.push(cur); cur = [e]; } else cur.push(e);
  }
  if (cur.length) chunks.push(cur);
  const turnLines = chunks.map((c) => c.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(P.buildBlocks(JSON.stringify(header), preamble.map((e) => JSON.stringify(e)), turnLines).map(P.zframe)));
  return { dir, file, s: { id: header.id, file }, originalText: P.decodeAllStrict(file), replacementSeq: replacement.seq };
}

test('a later tool/result replacement keeps its data.turn and its replaced event when another turn is deleted', () => {
  const x = makeArchiveWithReplacement();
  try {
    const parsed0 = P.parseArchiveEvents(x.originalText);
    const all0 = [...parsed0.preamble, ...parsed0.turns.flatMap((t) => t.events)];
    P.validateArchiveEvents(all0);
    P.validateSurface(all0);

    const r = P.rewriteArchive(x.s, { removeTurns: [2], restore: [] });
    assert.equal(r.ok, true, r.msg);
    const parsed = P.parseArchiveEvents(P.decodeAllStrict(x.file));
    const all = [...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)];
    P.validateArchiveEvents(all);
    P.validateSurface(all); // would throw "may change only message.content" on the v2.2.2 bug

    const replacement = all.find((e) => e.type === 'tool/result' && e.surfaceOp && typeof e.surfaceOp === 'object');
    assert.ok(replacement, 'replacement survived the rewrite');
    assert.equal(replacement.data.turn, 1, 'data.turn still names the replaced turn, not the containing one');
    assert.equal(all[replacement.surfaceOp.startSeq].data.turn, 1);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('the tool/result replacement rule has teeth: renumbering data.turn is refused', () => {
  const x = makeArchiveWithReplacement();
  try {
    const parsed = P.parseArchiveEvents(x.originalText);
    const all = [...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)];
    P.validateSurface(all);
    const replacement = all.find((e) => e.type === 'tool/result' && e.surfaceOp && typeof e.surfaceOp === 'object');
    replacement.data.turn = 2;
    assert.throws(() => P.validateSurface(all), /tool\/result replacement may change only message\.content/);
  } finally { fs.rmSync(x.dir, { recursive: true, force: true }); }
});

// The Host's compaction summary is a surface replacement that re-states a long span of
// earlier surface nodes. Its sourceEventSeqs may cite extra events that are not on the
// surface (the Host only checks that every shadowed node is present, as a set). When a
// turn inside that span is physically deleted and later restored, the saved source list
// no longer covers the reinserted nodes; the rewriter has to widen it without dropping
// those extra citations, or the Host refuses to fold the archive.
function makeArchiveWithCompaction() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dml-host-compact-'));
  const flat = [];
  let seq = preamble.length;
  for (let n = 1; n <= 4; n++) {
    const evs = messageEvents(seq, n);
    seq += evs.length;
    flat.push(...evs);
  }
  const surface = flat.filter((e) => e.surfaceOp === 'append').map((e) => e.seq);
  // an earlier event that is not on the surface (turn/start is not surface-eligible)
  const extra = flat.find((e) => e.type === 'turn/start' && e.data.turn === 1).seq;
  const summary = {
    type: 'user/message', seq: -1, time: 4,
    surfaceOp: { op: 'replace', startSeq: surface[0], endSeq: surface[surface.length - 1] },
    sourceEventSeqs: [extra, ...surface],
    data: { role: 'user', id: 'compaction-1', content: [{ type: 'text', text: 'COMPACTED-1' }] },
  };
  const stepEnd4 = flat.findIndex((e) => e.type === 'step/end' && e.data.turn === 4);
  flat.splice(stepEnd4, 0, summary);
  const map = new Map(flat.map((e, i) => [e.seq, preamble.length + i]));
  for (const e of flat) {
    e.seq = map.get(e.seq);
    if (Array.isArray(e.sourceEventSeqs)) e.sourceEventSeqs = e.sourceEventSeqs.map((s) => map.get(s));
    if (e.surfaceOp && typeof e.surfaceOp === 'object') {
      e.surfaceOp.startSeq = map.get(e.surfaceOp.startSeq);
      e.surfaceOp.endSeq = map.get(e.surfaceOp.endSeq);
    }
  }
  const chunks = [];
  let cur = [];
  for (const e of flat) {
    if (e.type === 'turn/start') { if (cur.length) chunks.push(cur); cur = [e]; } else cur.push(e);
  }
  if (cur.length) chunks.push(cur);
  const turnLines = chunks.map((c) => c.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(P.buildBlocks(JSON.stringify(header), preamble.map((e) => JSON.stringify(e)), turnLines).map(P.zframe)));
  return { dir, file, s: { id: header.id, file }, originalText: P.decodeAllStrict(file) };
}

test('a compaction replacement keeps its extra source citations across delete and restore', () => {
  const x = makeArchiveWithCompaction();
  try {
    const parsed0 = P.parseArchiveEvents(x.originalText);
    const turn = parsed0.turns.find((t) => t.n === 2);
    const rec = { n: 2, time: turn.time, lines: turn.events.map((e) => JSON.stringify(e)) };
    const extraSeq = [...parsed0.preamble, ...parsed0.turns.flatMap((t) => t.events)]
      .find((e) => e.type === 'turn/start' && e.data.turn === 1).seq;
    const summaryOf = (text) => {
      const parsed = P.parseArchiveEvents(text);
      return [...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)]
        .find((e) => e.type === 'user/message' && e.data.id === 'compaction-1');
    };

    assert.equal(P.rewriteArchive(x.s, { removeTurns: [2], restore: [] }).ok, true);
    const afterDelete = P.decodeAllStrict(x.file);
    const delSummary = summaryOf(afterDelete);
    assert.equal(delSummary.sourceEventSeqs.includes(extraSeq), true, 'non-surface citation survives the delete');
    assert.equal(delSummary.sourceEventSeqs.length, 1 + 12, 'deleted turn contributes no sources');

    // The restored archive must pass the same strict validation the rewrite performs
    // with repair disabled, and restore must be lossless for this shape.
    assert.equal(P.rewriteArchive(x.s, { removeTurns: [], restore: [rec] }).ok, true);
    const afterRestore = P.decodeAllStrict(x.file);
    const restored = P.parseArchiveEvents(afterRestore);
    const all = [...restored.preamble, ...restored.turns.flatMap((t) => t.events)];
    P.validateSurface(all);
    assert.equal(summaryOf(afterRestore).sourceEventSeqs.includes(extraSeq), true);
    assert.equal(summaryOf(afterRestore).sourceEventSeqs.length, 1 + 16);
    assert.equal(afterRestore, x.originalText, 'delete + restore returns the original bytes');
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
