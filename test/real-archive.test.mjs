// Opt-in check against a real Host archive (read-only; nothing is written or copied).
//
//   DSH_TEST_ARCHIVE="$HOME/.dsh/sessions/<id>/session.v4.jsonl.zstd" npm test
//
// CI cannot run this: the fixture would be transcript data, which does not belong in
// a public repository. Run it locally after a DSH upgrade to see the strict reader
// accept (or explicitly refuse) the current archive format before enabling any rewrite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { __internals as P } from '../index.js';

const archive = process.env.DSH_TEST_ARCHIVE;

test('strict reader accepts a real Host archive', { skip: archive ? false : 'set DSH_TEST_ARCHIVE to a session.v4.jsonl.zstd file' }, () => {
  const before = fs.statSync(archive);
  const text = P.decodeAllStrict(archive);
  const parsed = P.parseArchiveEvents(text);
  P.validateArchiveEvents([...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)]);
  P.validateSurface([...parsed.preamble, ...parsed.turns.flatMap((t) => t.events)]);
  assert.equal(fs.statSync(archive).size, before.size, 'the archive must not be modified');
  assert.ok(text.startsWith('{"type":"session"'), 'first line is the session header');
  assert.ok(parsed.turns.length >= 1, 'at least one turn parsed');
  assert.equal(parsed.turns[0].n, 1, 'turns start at 1');
  for (const t of parsed.turns) for (const e of t.events) assert.ok(Number.isSafeInteger(e.seq));
});
