// dsh-turn-recycle v2.2.3
// 单轮可还原删除 + 跨会话记忆。
//
// 设计前提（对着 DSH 0.2.1-rc.5 宿主源码核过）：
// 1. 轮次身份 = turn/start 事件里的 data.turn（宿主自己的轮号），网页端用 data-chat-turn。
// 2. 宿主没有公开的“删一轮”API，且会话写入持有内核锁。运行中的会话绝不该改归档文件。
//    网页端删除 = 立刻隐藏 + 落一条 pending；物理重写默认不自动执行，必须显式
//    session_apply_pending / tools/apply-pending，或工作区 .session-rewrite-enabled 才在会话关闭后执行。
// 3. 归档格式：多帧 zstd；第一帧正好一行 header；每帧落在 JSONL 记录边界；seq 从 0 连续、
//    turn 从 1 连续；读取用结构化帧扫描，坏帧报错，绝不静默丢事件。
import { readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, existsSync, renameSync, copyFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import * as path from 'node:path';
import * as zlib from 'node:zlib';

const PLUGIN = 'dsh-turn-recycle';
const DEFAULT_FILE = 'MEMORY.md';
const DETAILS_FILE = 'MEMORY-details.md';
const EDITS_FILE = '.session-edits.json';
const INJECT_CAP = 3000;
const PENDING_MIN_AGE_MS = 30000;   // 启动时只处理 30 秒以前的排队操作，避免插件热重载误改

const seen = new Map();
let currentSessionId = '';
let currentWorkspace = '';
let startupFlushed = false;

const ws = (agent) => agent?.session?.header?.cwd || process.cwd();
const memPath = (agent, file) => path.join(ws(agent), file || DEFAULT_FILE);
const clamp = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };

// 宿主写出来的帧：带校验和、不带 content size（FHD 0x04）。显式保持同一形状，避免宿主扫描器挑刺。
const ZFRAME = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1, [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } };
const zframe = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), ZFRAME);

// ---------- 多帧 zstd：结构化扫描（与宿主 dsh-session-persistence-jsonl/zstd 同算法） ----------
const ZSTD_MAGIC = 4247762216;
function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid frame magic at byte ' + offset);
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset); offset += 1;
    if ((descriptor & 24) !== 0) throw new Error('reserved frame-header bit at byte ' + (offset - 1));
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3); offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error('reserved block type at byte ' + (offset - 3));
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}
// 严格解码：任何一帧缺失/损坏/跨记录都报错；第一帧必须正好一行 header。
function decodeAllStrict(file) {
  const buf = readFileSync(file);
  const { frames, tornStart } = scanZstdFrames(buf);
  if (!frames.length) throw new Error('empty or header-less session log');
  if (tornStart !== undefined) throw new Error('session log has an incomplete final zstd frame');
  const parts = [];
  for (const f of frames) {
    let part;
    try { part = zlib.zstdDecompressSync(buf.subarray(f.start, f.end)); }
    catch (e) { throw new Error('frame at byte ' + f.start + ' failed validation: ' + String(e && e.message || e)); }
    parts.push(part);
  }
  if (parts[0].length === 0 || parts[0].indexOf(10) !== parts[0].length - 1) {
    throw new Error('first frame is not exactly one header line');
  }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.length === 0 || p[p.length - 1] !== 10) throw new Error('frame ' + i + ' does not end on a JSONL record boundary');
  }
  return Buffer.concat(parts).toString('utf8');
}
function decodeHead(file, n = 60) {
  try {
    const buf = readFileSync(file);
    const { frames } = scanZstdFrames(buf);
    let text = '';
    for (let i = 0; i < Math.min(n, frames.length); i++) {
      const f = frames[i];
      try { text += zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8'); } catch { break; }
    }
    return text;
  } catch { return ''; }
}

// ---------- 会话目录 ----------
function dshHome() { return process.env.DSH_HOME || path.join(homedir(), '.dsh'); }
function sessionsRoot() {
  if (process.env.DSH_MEMORY_SESSIONS_DIR) return process.env.DSH_MEMORY_SESSIONS_DIR;
  return path.join(dshHome(), 'sessions');
}
function listSessionDirs({ topLevel = false } = {}) {
  const root = sessionsRoot();
  const out = [];
  if (!existsSync(root)) return out;
  for (const wsDir of readdirSync(root, { withFileTypes: true })) {
    if (!wsDir.isDirectory()) continue;
    const p = path.join(root, wsDir.name);
    let subs = []; try { subs = readdirSync(p, { withFileTypes: true }); } catch { continue; }
    for (const s of subs) {
      if (!s.isDirectory()) continue;
      if (topLevel && !s.name.startsWith('session-')) continue; // 顶层会话；子代理/派生会话不混进历史列表
      const f = path.join(p, s.name, 'session.v4.jsonl.zstd');
      try { const st = statSync(f); out.push({ id: s.name, file: f, mtime: st.mtimeMs, size: st.size }); } catch {}
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// ---------- 事件流 → 轮次（n = 宿主 data.turn） ----------
const textOf = (m) => (m && m.content ? m.content.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join(' ') : '').replace(/\s+/g, ' ').trim();

function splitTurns(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  const preamble = [];
  const turns = [];
  let cur = null;
  const seenN = new Set();
  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { throw new Error('invalid JSONL record'); }
    if (o.type === 'turn/start') {
      const n = o.data && Number.isSafeInteger(o.data.turn) ? o.data.turn : turns.length + 1;
      if (seenN.has(n)) throw new Error('duplicate turn number ' + n);
      seenN.add(n);
      cur = {
        n,
        startSeq: typeof o.seq === 'number' ? o.seq : -1,
        lastSeq: typeof o.seq === 'number' ? o.seq : -1,
        time: o.time,
        user: '',
        assistant: '',
        lines: [line],
        closed: false,
      };
      turns.push(cur);
      continue;
    }
    if (!cur) { preamble.push(line); continue; }
    cur.lines.push(line);
    if (typeof o.seq === 'number') cur.lastSeq = o.seq;
    if (o.type === 'user/message') { const t = textOf(o.data); if (t && !cur.user) cur.user = t; }
    else if (o.type === 'assistant/message') { const t = textOf(o.data && o.data.message); if (t) cur.assistant = cur.assistant ? cur.assistant + ' ' + t : t; }
    else if (o.type === 'turn/end') cur.closed = true;
  }
  for (let i = 1; i < turns.length; i++) {
    if (!(turns[i].n > turns[i - 1].n)) throw new Error('turn numbers are not strictly increasing (' + turns[i - 1].n + ' → ' + turns[i].n + ')');
  }
  return { preamble, turns };
}

// ---------- 隐藏 / 排队（按会话 + 宿主轮号，永不按位置） ----------
function editsPathIn(workspace) { return path.join(workspace, EDITS_FILE); }
function loadEditsIn(workspace) {
  try { return JSON.parse(readFileSync(editsPathIn(workspace), 'utf8')); } catch { return {}; }
}
function saveEditsIn(workspace, data) {
  try { writeFileSync(editsPathIn(workspace), JSON.stringify(data, null, 2), 'utf8'); } catch {}
}
function loadEdits(agent) { return loadEditsIn(ws(agent)); }
function saveEdits(agent, data) { saveEditsIn(ws(agent), data); }
function hiddenSetIn(workspace, id) {
  const e = loadEditsIn(workspace)[id];
  return new Set(Array.isArray(e && e.hidden) ? e.hidden.filter((n) => Number.isSafeInteger(n)) : []);
}
function addHidden(workspace, id, nos) {
  if (!workspace || !id || !nos || !nos.length) return;
  const data = loadEditsIn(workspace);
  const cur = data[id] || { hidden: [] };
  cur.hidden = [...new Set([...(cur.hidden || []), ...nos])].sort((x, y) => x - y);
  cur.updatedAt = new Date().toISOString();
  data[id] = cur;
  saveEditsIn(workspace, data);
}
function clearHidden(workspace, id, nos) {
  if (!nos || !nos.length) return;
  const data = loadEditsIn(workspace);
  const cur = data[id];
  if (!cur) return;
  cur.hidden = (Array.isArray(cur.hidden) ? cur.hidden : []).filter((n) => !nos.includes(n));
  if (cur.hidden.length) data[id] = cur; else delete data[id];
  saveEditsIn(workspace, data);
}
function pendingOps(workspace, sessionId) {
  const data = loadEditsIn(workspace);
  const list = data && data.pending && data.pending[sessionId];
  return Array.isArray(list) ? list : [];
}
function queueOp(workspace, sessionId, op) {
  const data = loadEditsIn(workspace);
  data.pending = data.pending || {};
  const list = Array.isArray(data.pending[sessionId]) ? data.pending[sessionId] : [];
  const key = JSON.stringify({ kind: op.kind, id: op.id ?? null, turns: op.turns ?? null });
  const dup = list.find((x) => JSON.stringify({ kind: x.kind, id: x.id ?? null, turns: x.turns ?? null }) === key);
  if (!dup) list.push(Object.assign({ at: new Date().toISOString() }, op));
  data.pending[sessionId] = list;
  saveEditsIn(workspace, data);
  return list.length;
}
function removePending(workspace, sessionId, predicate) {
  const data = loadEditsIn(workspace);
  const list = data && data.pending && data.pending[sessionId];
  if (!Array.isArray(list)) return;
  data.pending[sessionId] = list.filter((op) => !predicate(op));
  if (!data.pending[sessionId].length) delete data.pending[sessionId];
  saveEditsIn(workspace, data);
}
function clearPendingFor(workspace, sessionId) {
  const data = loadEditsIn(workspace);
  if (data && data.pending) { delete data.pending[sessionId]; saveEditsIn(workspace, data); }
}

// ---------- cwd 索引（供路由按 sessionId 反查工作区） ----------
function cwdIndexPath() { return path.join(dshHome(), 'dsh-turn-recycle', 'cwd-index.json'); }
function loadCwdIndex() { try { return JSON.parse(readFileSync(cwdIndexPath(), 'utf8')); } catch { return {}; } }
function rememberCwd(sid, cwd) {
  if (!sid || !cwd) return;
  try {
    const idx = loadCwdIndex();
    if (idx[sid] === cwd) return;
    idx[sid] = cwd;
    mkdirSync(path.dirname(cwdIndexPath()), { recursive: true });
    writeFileSync(cwdIndexPath(), JSON.stringify(idx, null, 2), 'utf8');
  } catch {}
}
function readSessionHeader(s) {
  try {
    const txt = decodeHead(s.file, 1);
    const line = txt.split('\n').find(Boolean);
    return line ? JSON.parse(line) : null;
  } catch { return null; }
}
// 会话 header 里的 cwd 是权威来源；打开老对话但没发消息时 pre-step 不会跑，
// 不能依赖 currentWorkspace / cwd-index，否则会 workspace unknown。
function sessionWorkspace(s, agent) {
  const h = readSessionHeader(s);
  if (h && typeof h.cwd === 'string' && h.cwd.trim() && existsSync(h.cwd)) return h.cwd;
  const idx = loadCwdIndex()[s.id];
  if (idx && existsSync(idx)) return idx;
  const cwd = ws(agent);
  if (cwd && existsSync(cwd)) return cwd;
  const roots = workspaceRoots().filter((r) => existsSync(r));
  return roots.length ? roots[0] : '';
}
function workspaceForSession(s, agent) {
  return sessionWorkspace(s, agent);
}
function findRecycleEntry(id, agent) {
  const roots = new Set([ws(agent), ...workspaceRoots()].filter(Boolean));
  for (const w of roots) {
    const rec = listRecycle(w).find((r) => r.id === String(id));
    if (rec) return { workspace: w, rec };
  }
  return null;
}
function allRecycleEntries(agent) {
  const roots = new Set([ws(agent), ...workspaceRoots()].filter(Boolean));
  const out = [];
  for (const w of roots) for (const r of listRecycle(w)) out.push(Object.assign({ __workspace: w }, r));
  out.sort((a, b) => String(b.recycledAt).localeCompare(String(a.recycledAt)));
  return out;
}
function workspaceRoots() {
  const out = new Set();
  try {
    const wf = path.join(dshHome(), 'storages', 'workspace.json');
    const j = JSON.parse(readFileSync(wf, 'utf8'));
    for (const w of Object.values((j && j.tables && j.tables.workspaces) || {})) if (w && w.path) out.add(w.path);
  } catch {}
  try { for (const v of Object.values(loadCwdIndex())) if (v) out.add(v); } catch {}
  try { out.add(process.cwd()); } catch {}
  return [...out];
}

// ---------- 回收站 ----------
function recycleDir(workspace) { return path.join(workspace, '.session-recycle'); }
function listRecycle(workspace) {
  const d = recycleDir(workspace);
  if (!existsSync(d)) return [];
  const out = [];
  for (const f of readdirSync(d)) {
    if (!f.endsWith('.json')) continue;
    try { out.push(JSON.parse(readFileSync(path.join(d, f), 'utf8'))); } catch {}
  }
  out.sort((a, b) => String(b.recycledAt).localeCompare(String(a.recycledAt)));
  return out;
}
function saveRecycle(workspace, rec) {
  const d = recycleDir(workspace);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, rec.id + '.json'), JSON.stringify(rec, null, 2), 'utf8');
}
function deleteRecycle(workspace, id) {
  try { unlinkSync(path.join(recycleDir(workspace), id + '.json')); } catch {}
}

// ---------- 重写归档（重编号重建） ----------
// 宿主 v4 硬约束：
//   1. 每个事件的 seq 必须从 0 开始连续（SessionLogScanner: seq gap 直接拒绝）
//   2. turn/start 的 data.turn 必须从 1 开始连续（Relationships: nextTurn）
//   3. step 在每个 turn 内从 1 连续
//   4. sourceEventSeqs / surfaceOp / headerSeq / messageSeqs 必须指向更早的 seq
// 所以删中间轮不是“删几行”，而是把保留事件重新编号，并同步所有引用。
function parseArchiveEvents(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  if (!lines.length) throw new Error('empty session archive');
  const headerLine = lines[0];
  let header;
  try { header = JSON.parse(headerLine); } catch { throw new Error('session header is not JSON'); }
  if (!header || header.type !== 'session' || header.version !== 4) throw new Error('not a v4 session header');
  if (header.isSeeded) throw new Error('seeded/inherited 会话暂不支持逐轮重写');
  const events = lines.slice(1).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error('event row ' + i + ' is not JSON'); }
  });
  for (let i = 0; i < events.length; i++) {
    if (events[i].seq !== i) throw new Error('源归档 seq 不连续（第 ' + i + ' 行是 ' + events[i].seq + '），无法安全重写');
  }
  const preamble = [];
  const turns = [];
  let cur = null;
  for (const ev of events) {
    if (ev.type === 'turn/start') {
      const n = ev.data && ev.data.turn;
      if (!Number.isSafeInteger(n) || n < 1) throw new Error('turn/start lacks numeric data.turn');
      cur = { n, time: ev.time, events: [ev] };
      turns.push(cur);
    } else if (!cur) preamble.push(ev);
    else cur.events.push(ev);
  }
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].n !== i + 1) throw new Error('源归档 turn 不连续（#' + (i + 1) + ' 是 ' + turns[i].n + '），无法安全重写');
  }
  return { headerLine, header, preamble, turns };
}
function parseRecordTurn(rec) {
  if (!rec || !Array.isArray(rec.lines)) throw new Error('recycle record has no lines');
  const events = rec.lines.map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error('recycle record line ' + i + ' is not JSON'); }
  });
  if (!events.length || events[0].type !== 'turn/start') throw new Error('recycle record does not start with turn/start');
  return { n: rec.n, time: rec.time ?? events[0].time, events };
}
function expandSeqList(value) {
  const out = [];
  for (const entry of value) {
    if (Array.isArray(entry)) {
      const [a, b] = entry;
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b < a) throw new Error('invalid seq range');
      for (let i = a; i <= b; i++) out.push(i);
    } else if (Number.isSafeInteger(entry)) out.push(entry);
    else throw new Error('invalid seq reference');
  }
  return out;
}
function mapSeqList(value, lookup, policy, label) {
  const out = [];
  for (const n of expandSeqList(value)) {
    const m = lookup(n);
    if (m === undefined) {
      if (policy === 'drop') continue;
      throw new Error(label + ' references deleted or missing seq ' + n);
    }
    out.push(m);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
function transformEvent(ev, newSeq, turnCtx, lookup) {
  const out = JSON.parse(JSON.stringify(ev));
  out.seq = newSeq;
  if (out.data && typeof out.data === 'object' && !Array.isArray(out.data)) {
    // data.turn 是「这一事件所说的轮号」，不一定是它所在那一轮的轮号：
    // tool/result 之类的 surface 替换事件会重申更早一轮的结果（data.turn 指向被替换的那一轮），
    // 宿主 assertToolResultRewrite 要求除 message.content 外与原事件逐字段相同。
    // 所以只能按旧轮号查表重映射，不能统一改成所在轮。
    if (typeof out.data.turn === 'number') {
      let mappedTurn;
      if (turnCtx.own && out.data.turn === turnCtx.own.oldN) mappedTurn = turnCtx.own.newN;
      else mappedTurn = turnCtx.map.get(out.data.turn);
      if (mappedTurn !== undefined) out.data.turn = mappedTurn;
    }
    if (Array.isArray(out.data.messageSeqs)) {
      const mapped = mapSeqList(out.data.messageSeqs, lookup, 'drop', out.type + '.messageSeqs');
      if (mapped.length) out.data.messageSeqs = mapped; else delete out.data.messageSeqs;
    }
    if (typeof out.data.headerSeq === 'number') {
      const m = lookup(out.data.headerSeq);
      if (m === undefined) throw new Error(out.type + '.headerSeq references missing seq ' + out.data.headerSeq);
      out.data.headerSeq = m;
    }
    if (typeof out.data.throughSeq === 'number') {
      // 交付标记：throughSeq 必须指向更早的事件；被删了就退到新标记的前一个事件
      const m = lookup(out.data.throughSeq);
      out.data.throughSeq = m === undefined ? Math.max(0, newSeq - 1) : m;
      if (out.data.throughSeq >= newSeq) out.data.throughSeq = Math.max(0, newSeq - 1);
    }
  }
  const originalSources = out.sourceEventSeqs !== undefined ? expandSeqList(out.sourceEventSeqs) : [];
  const keptPairs = [];
  for (const old of originalSources) {
    const m = lookup(old);
    if (m !== undefined) keptPairs.push({ old, new: m });
  }
  const uniqueKeep = (arr) => { const seen = new Set(); const out = []; for (const x of arr) if (!seen.has(x)) { seen.add(x); out.push(x); } return out; };
  // source/shadowed 的顺序是 **surface 顺序**，不是 seq 大小顺序；绝不能再排序。
  const mappedSources = uniqueKeep(keptPairs.map((p) => p.new));
  if (out.surfaceOp && typeof out.surfaceOp === 'object') {
    const origStart = out.surfaceOp.startSeq;
    const origEnd = out.surfaceOp.endSeq;
    let newStart = typeof origStart === 'number' ? lookup(origStart) : undefined;
    let newEnd = typeof origEnd === 'number' ? lookup(origEnd) : undefined;
    const inRange = keptPairs.filter((p) =>
      (typeof origStart !== 'number' || p.old >= origStart) &&
      (typeof origEnd !== 'number' || p.old <= origEnd));
    if (newStart === undefined && inRange.length) newStart = inRange[0].new;
    if (newEnd === undefined && inRange.length) newEnd = inRange[inRange.length - 1].new;
    if (newStart === undefined || newEnd === undefined) {
      // 被替换的整段都删掉了：降级为普通 append，保留摘要/替换内容
      out.surfaceOp = 'append';
      delete out.sourceEventSeqs;
    } else {
      out.surfaceOp.startSeq = newStart;
      out.surfaceOp.endSeq = newEnd;
      if (mappedSources.length) out.sourceEventSeqs = mappedSources; else delete out.sourceEventSeqs;
    }
  } else if (out.sourceEventSeqs !== undefined) {
    // tool/result 等普通替换引用：被删掉的目标去掉即可
    if (mappedSources.length) out.sourceEventSeqs = mappedSources; else delete out.sourceEventSeqs;
  }
  // compaction/prune / compaction/summary 的 data.shadowedSeqs + shadowedRange：
  // 宿主要求 shadowedSeqs 精确等于当前 surface 的一段连续切片，且 **顺序也必须一致**。
  if (out.data && typeof out.data === 'object' && !Array.isArray(out.data) && Array.isArray(out.data.shadowedSeqs)) {
    const kept = [];
    for (const old of expandSeqList(out.data.shadowedSeqs)) {
      const m = lookup(old);
      if (m !== undefined) kept.push(m);
    }
    const news = uniqueKeep(kept);
    out.data.shadowedSeqs = news;
    if (out.data.shadowedRange && typeof out.data.shadowedRange === 'object') {
      let start = typeof out.data.shadowedRange.start === 'number' ? lookup(out.data.shadowedRange.start) : undefined;
      let end = typeof out.data.shadowedRange.end === 'number' ? lookup(out.data.shadowedRange.end) : undefined;
      if (start === undefined && news.length) start = news[0];
      if (end === undefined && news.length) end = news[news.length - 1];
      if (start === undefined) start = Math.max(0, newSeq - 1);
      if (end === undefined) end = start;
      if (start >= newSeq) start = Math.max(0, newSeq - 1);
      if (end >= newSeq) end = Math.max(0, newSeq - 1);
      out.data.shadowedRange.start = start;
      out.data.shadowedRange.end = end;
    }
  }
  return out;
}
// 与宿主 Relationships.foldSurface 同构：replacement 的 start/end 必须在当前 surface 上，
// 且被移除的 surface 节点必须都在 sourceEventSeqs 里。tool/result 替换还要满足宿主的
// assertToolResultRewrite：除 message.content 外，data 必须与被替换事件逐字段相同。
function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
}
function withoutToolContent(data) {
  const rest = Object.assign({}, data || {});
  rest.message = Object.assign({}, (data && data.message) || {}, { content: null });
  return rest;
}
function validateSurface(events, { repair = false } = {}) {
  const SURFACE = new Set(['user/message', 'assistant/message', 'tool/result', 'system/message', 'developer/message']);
  const surface = [];
  let protectedHead;
  for (const ev of events) {
    if (ev.data && Array.isArray(ev.data.shadowedSeqs) && ev.data.shadowedRange) {
      const start = surface.indexOf(ev.data.shadowedRange.start);
      const end = surface.indexOf(ev.data.shadowedRange.end);
      const expected = start < 0 || end < start ? [] : surface.slice(start, end + 1);
      if (expected.length !== ev.data.shadowedSeqs.length || expected.some((seq, i) => seq !== ev.data.shadowedSeqs[i])) {
        // 还原轮次后，compaction 的 shadowed 列表会比当时的 span 少几个节点（删除时被过滤掉，
        // 还原记录里没有这份信息）。只要现有列表是当前 span 的**保序子序列**，补全就是无损的：
        // 删除时两者相等（不变），还原时差集正好是刚插回来的节点。
        let p = 0;
        for (const seq of expected) if (p < ev.data.shadowedSeqs.length && ev.data.shadowedSeqs[p] === seq) p += 1;
        if (repair && p === ev.data.shadowedSeqs.length) {
          ev.data.shadowedSeqs = expected;
        } else {
          throw new Error(ev.type + ' seq ' + ev.seq + ' shadowedSeqs do not name an exact current surface span (range ' + JSON.stringify(ev.data.shadowedRange) + ', expected ' + expected.length + ' [' + expected.slice(0, 6).join(',') + '…], got ' + ev.data.shadowedSeqs.length + ' [' + ev.data.shadowedSeqs.slice(0, 6).join(',') + '…], surface ' + surface.length + ')');
        }
      }
    }
    if (!SURFACE.has(ev.type)) continue;
    if (ev.surfaceOp === undefined) continue;
    if (ev.surfaceOp === 'append') {
      if (ev.type === 'system/message' && surface.length > 0 && protectedHead === undefined) throw new Error('system/message requires a protected first surface head');
      if (ev.type === 'system/message' && surface.length === 0) protectedHead = ev.seq;
      surface.push(ev.seq);
      continue;
    }
    if (typeof ev.surfaceOp !== 'object') continue;
    const first = surface.indexOf(ev.surfaceOp.startSeq);
    const last = surface.indexOf(ev.surfaceOp.endSeq);
    if (first < 0 || last < 0 || last < first) throw new Error(ev.type + ' replacement range is not on the current surface');
    const removed = surface.slice(first, last + 1);
    const sources = ev.sourceEventSeqs !== undefined ? expandSeqList(ev.sourceEventSeqs) : [];
    if (repair) {
      // 宿主对 sourceEventSeqs 只做集合语义（必须覆盖全部被遮蔽节点，允许多余的源）。
      // 还原插入的节点会漏在原列表之外；补齐时保留原有额外源。缺失节点按 surface
      // 顺序插到第一个「在 span 里排得更靠后」的已有源之前，既有顺序不动。
      const missing = removed.filter((seq) => !sources.includes(seq));
      if (missing.length > 0) {
        const rank = new Map(removed.map((seq, i) => [seq, i]));
        for (const seq of missing) {
          const at = sources.findIndex((other) => rank.has(other) && rank.get(other) > rank.get(seq));
          if (at < 0) sources.push(seq); else sources.splice(at, 0, seq);
        }
        ev.sourceEventSeqs = sources.slice();
      }
    }
    if (removed.some((seq) => !sources.includes(seq))) throw new Error(ev.type + ' seq ' + ev.seq + ' replacement sourceEventSeqs omit a shadowed surface node');
    if (ev.type === 'tool/result') {
      if (removed.length !== 1) throw new Error('tool/result replacement must shadow exactly one current node');
      const original = events[removed[0]];
      if (!original || original.type !== 'tool/result') throw new Error('tool/result replacement must target a current tool/result');
      if (!jsonEqual(withoutToolContent(original.data), withoutToolContent(ev.data))) throw new Error('tool/result replacement may change only message.content');
    }
    if (protectedHead !== undefined && removed.includes(protectedHead)) {
      if (ev.type !== 'system/message' || removed.length !== 1) throw new Error('surface replacement cannot shadow the protected system head');
      protectedHead = ev.seq;
    }
    surface.splice(first, removed.length, ev.seq);
  }
}
// 与宿主 Relationships 的 turn/step 检查同构，外加 seq 连续和引用方向检查
function validateArchiveEvents(events) {
  let seq = 0, nextTurn = 1, turn = null, step = null, nextStep = 1;
  for (const ev of events) {
    if (ev.seq !== seq) throw new Error('renumbered seq gap at ' + seq + ' (got ' + ev.seq + ')');
    seq += 1;
    switch (ev.type) {
      case 'turn/start':
        if (turn !== null || !ev.data || ev.data.turn !== nextTurn) throw new Error('turn/start does not open expected turn ' + nextTurn);
        turn = nextTurn; step = null; nextStep = 1;
        break;
      case 'turn/end':
        if (turn === null || !ev.data || ev.data.turn !== turn || step !== null) throw new Error('turn/end does not match the open turn');
        turn = null; nextTurn += 1;
        break;
      case 'step/start':
        if (turn === null || step !== null || !ev.data || ev.data.turn !== turn || ev.data.step !== nextStep) throw new Error('step/start does not match the open turn and next step');
        step = nextStep;
        break;
      case 'step/end':
        if (turn === null || step === null || !ev.data || ev.data.turn !== turn || ev.data.step !== step) throw new Error('step/end does not match the open step');
        step = null; nextStep += 1;
        break;
    }
  }
  if (turn !== null) throw new Error('archive ends inside an open turn');
  for (const ev of events) {
    const earlier = (n, what) => { if (!Number.isSafeInteger(n) || n >= ev.seq) throw new Error(ev.type + ' ' + what + ' must reference an earlier seq'); };
    if (ev.sourceEventSeqs !== undefined) for (const n of expandSeqList(ev.sourceEventSeqs)) earlier(n, 'sourceEventSeqs');
    if (ev.data && typeof ev.data === 'object' && !Array.isArray(ev.data)) {
      if (typeof ev.data.headerSeq === 'number') earlier(ev.data.headerSeq, 'headerSeq');
      if (typeof ev.data.throughSeq === 'number') earlier(ev.data.throughSeq, 'throughSeq');
      if (Array.isArray(ev.data.messageSeqs)) for (const n of ev.data.messageSeqs) earlier(n, 'messageSeqs');
    }
    if (ev.surfaceOp) for (const key of ['startSeq', 'endSeq']) if (typeof ev.surfaceOp[key] === 'number') earlier(ev.surfaceOp[key], 'surfaceOp.' + key);
  }
}
function buildBlocks(headerLine, preamble, turnLines) {
  const blocks = [headerLine + '\n'];                       // 第 0 帧：只有 header 一行
  if (preamble.length) blocks.push(preamble.join('\n') + '\n');
  for (const t of turnLines) blocks.push(t);
  return blocks;
}
function rewriteArchive(s, { removeTurns, restore }) {
  const text = decodeAllStrict(s.file);
  const parsed = parseArchiveEvents(text);
  const remove = new Set(removeTurns || []);

  // 保留轮次 + 还原块（按 turn/start 的 time 插入，重编号后 n 不再可靠）
  let finalTurns = parsed.turns
    .filter((t) => !remove.has(t.n))
    .map((t) => ({ time: t.time, n: t.n, events: t.events, inserted: false }));
  const inserts = [];
  for (const rec of (restore || [])) {
    if (!rec) continue;
    let block;
    try { block = parseRecordTurn(rec); } catch (e) { throw new Error('回收站记录无效：' + e.message); }
    // 同一 time 已在归档里：已经还原过，跳过
    if (finalTurns.some((t) => t.time === block.time)) continue;
    inserts.push({ time: block.time, n: block.n, events: block.events, inserted: true });
  }
  inserts.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
  for (const ins of inserts) {
    let at = finalTurns.findIndex((t) => typeof ins.time === 'number' && typeof t.time === 'number' && t.time > ins.time);
    if (at < 0) at = finalTurns.length;
    finalTurns.splice(at, 0, ins);
  }
  finalTurns.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));

  // 旧轮号 -> 新轮号（还原块里的事件按自己的旧轮号查不到，由 turnCtx.own 兜底）
  const turnIndex = new Map(finalTurns.map((t, i) => [t, i + 1]));
  const globalTurnMap = new Map();
  for (const t of finalTurns) if (!t.inserted) globalTurnMap.set(t.n, turnIndex.get(t));

  // 第一遍：给所有保留事件分配新 seq，建立 oldSeq -> newSeq
  const assignments = [];
  let nextSeq = 0;
  const globalMap = new Map();
  for (const ev of parsed.preamble) { globalMap.set(ev.seq, nextSeq); assignments.push({ ev, seq: nextSeq, turnCtx: { map: globalTurnMap, own: null }, map: globalMap, inserted: false }); nextSeq += 1; }
  const insertedMaps = new Map();
  for (let i = 0; i < finalTurns.length; i++) {
    const t = finalTurns[i];
    const local = t.inserted ? new Map() : null;
    if (local) insertedMaps.set(t, local);
    const turnCtx = { map: globalTurnMap, own: t.inserted ? { oldN: t.n, newN: i + 1 } : null };
    for (const ev of t.events) {
      if (!t.inserted) globalMap.set(ev.seq, nextSeq);
      else local.set(ev.seq, nextSeq);
      assignments.push({ ev, seq: nextSeq, turnCtx, map: t.inserted ? { local, global: globalMap } : { global: globalMap }, inserted: t.inserted });
      nextSeq += 1;
    }
  }
  const lookupFor = (m) => (n) => (m.local && m.local.has(n) ? m.local.get(n) : m.global.get(n));
  const outPreamble = [];
  const outTurns = [];
  let idx = 0;
  for (const ev of parsed.preamble) { outPreamble.push(transformEvent(ev, assignments[idx].seq, assignments[idx].turnCtx, lookupFor(assignments[idx].map))); idx += 1; }
  for (const t of finalTurns) {
    const lines = [];
    for (const ev of t.events) { lines.push(transformEvent(ev, assignments[idx].seq, assignments[idx].turnCtx, lookupFor(assignments[idx].map))); idx += 1; }
    outTurns.push(lines);
  }
  const allEvents = [...outPreamble, ...outTurns.flat()];
  validateArchiveEvents(allEvents);
  validateSurface(allEvents, { repair: true });

  const turnTexts = outTurns.map((lines) => lines.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const preambleLines = outPreamble.map((e) => JSON.stringify(e));
  const blocks = buildBlocks(parsed.headerLine, preambleLines, turnTexts);
  const expected = parsed.headerLine + '\n' + (preambleLines.length ? preambleLines.join('\n') + '\n' : '') + turnTexts.join('');
  const bak = s.file + '.bak-' + Date.now();
  copyFileSync(s.file, bak);
  const tmp = s.file + '.tmp';
  try {
    writeFileSync(tmp, Buffer.concat(blocks.map(zframe)));
    const check = decodeAllStrict(tmp);
    if (check !== expected) throw new Error('re-decoded content differs from expected');
    const reparsed = parseArchiveEvents(check);
    const reparsedEvents = [...reparsed.preamble, ...reparsed.turns.flatMap((t) => t.events)];
    validateArchiveEvents(reparsedEvents);
    validateSurface(reparsedEvents);
    renameSync(tmp, s.file);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    return { ok: false, msg: String(e && e.message || e), bak: path.basename(bak) };
  }
  return { ok: true, bak: path.basename(bak), before: parsed.turns.length, after: finalTurns.length };
}

// ---------- 删除 / 还原 ----------
function collectTargets(s, wantTurns, from) {
  const text = decodeAllStrict(s.file);
  const { turns } = splitTurns(text);
  const want = from !== undefined ? turns.filter((t) => t.n >= from) : turns.filter((t) => wantTurns.includes(t.n));
  return { turns, want };
}
function doRecycle(workspace, s, { turns: wantTurns = [], from } = {}) {
  let parsed;
  try { parsed = collectTargets(s, wantTurns, from); }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  const { turns, want } = parsed;
  if (!want.length) return { ok: false, error: '没有匹配的轮次（会话现有 ' + turns.length + ' 轮）' };
  const present = new Set(turns.map((t) => t.n));
  const missing = want.filter((t) => !present.has(t.n)).map((t) => t.n);
  const requested = [...new Set(want.map((t) => t.n))];

  // 已经在排队里的轮次不再重复建记录，避免“回收站里两条同名记录”
  const pending = pendingOps(workspace, s.id);
  const covered = new Set();
  for (const op of pending) if (op.kind === 'recycle' && Array.isArray(op.turns)) for (const n of op.turns) covered.add(n);
  // 历史记录里可能有 pending 被清掉、但回收站记录还在的情况；只要归档里还有这一轮，就算已覆盖
  for (const rec of listRecycle(workspace)) {
    if (rec.sessionId !== s.id) continue;
    for (const t of rec.turns || []) if (present.has(t.n)) covered.add(t.n);
  }
  const targets = want.filter((t) => !covered.has(t.n));
  if (!targets.length) {
    const existing = pending.find((op) => op.kind === 'recycle' && Array.isArray(op.turns) && requested.every((n) => op.turns.includes(n)));
    if (existing) {
      addHidden(workspace, s.id, requested);
      return { ok: true, id: existing.id, deferred: true, effective: 'next-start', dedup: true, dropped: requested, turns: turns.length, missing };
    }
    // 旧事故的残留：回收站记录在、pending 被清掉了，而且轮次还在归档里。重新排队，否则永远删不掉。
    const rec = listRecycle(workspace).find((r) => r.sessionId === s.id && requested.every((n) => (r.turns || []).some((t) => t.n === n)));
    if (rec) {
      addHidden(workspace, s.id, requested);
      queueOp(workspace, s.id, { kind: 'recycle', id: rec.id, turns: (rec.turns || []).map((t) => t.n) });
      return { ok: true, id: rec.id, deferred: true, effective: 'next-start', requeued: true, dropped: requested, turns: turns.length, missing };
    }
    return { ok: false, error: '这些轮次已在回收站记录里，但没有可排队的删除操作；请关闭该会话后再试' };
  }
  const rec = {
    id: 'rc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    sessionId: s.id,
    recycledAt: new Date().toISOString(),
    turns: targets.map((t) => ({
      n: t.n,
      startSeq: t.startSeq,
      lastSeq: t.lastSeq,
      time: t.time,
      user: t.user,
      assistant: t.assistant,
      lines: t.lines,
    })),
  };
  saveRecycle(workspace, rec);
  const nos = targets.map((t) => t.n);
  addHidden(workspace, s.id, nos);
  queueOp(workspace, s.id, { kind: 'recycle', id: rec.id, turns: nos });
  return { ok: true, id: rec.id, deferred: true, effective: 'next-start', dropped: nos, turns: turns.length, missing };
}
function doRestore(workspace, s, rec) {
  let parsed;
  try { parsed = collectTargets(s, [], undefined); }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  const byN = new Map(parsed.turns.map((t) => [t.n, t]));
  const sameTurn = (rt) => {
    const cur = byN.get(rt.n);
    if (!cur) return false;
    if (rt.startSeq >= 0 && cur.startSeq !== rt.startSeq) return false;
    return true;
  };
  const conflict = rec.turns.filter((rt) => byN.has(rt.n) && !sameTurn(rt));
  if (conflict.length) {
    return { ok: false, error: 'turn ' + conflict.map((t) => t.n).join(',') + ': 轮号已被新轮次复用，无法原位还原（记录保留在回收站）' };
  }
  const stillThere = rec.turns.filter(sameTurn);
  clearHidden(workspace, s.id, rec.turns.map((t) => t.n));
  if (stillThere.length === rec.turns.length) {
    // 还没物理删：直接取消这条删除，回收站记录作废
    removePending(workspace, s.id, (op) => op.kind === 'recycle' && op.id === rec.id);
    deleteRecycle(workspace, rec.id);
    return { ok: true, canceled: true, restored: stillThere.map((t) => t.n) };
  }
  queueOp(workspace, s.id, { kind: 'restore', id: rec.id });
  return { ok: true, deferred: true, effective: 'next-start', restored: rec.turns.map((t) => t.n) };
}

// ---------- 启动 / 关闭时统一应用排队操作 ----------
function flushPendingFor(workspace, sid, { force = false, liveGuard = false } = {}) {
  const list = pendingOps(workspace, sid);
  if (!list.length) return { ok: true, done: 0 };
  const now = Date.now();
  const eligible = list.filter((op) => force || (op.at && now - Date.parse(op.at) >= PENDING_MIN_AGE_MS));
  if (!eligible.length) return { ok: true, done: 0, skipped: 'too-recent' };
  const s = listSessionDirs().find((x) => x.id === sid);
  if (!s) {
    clearPendingFor(workspace, sid);
    return { ok: true, done: 0, skipped: 'session-missing' };
  }
  // 显式应用时，如果宿主刚好在写这个文件，先别碰
  if (liveGuard && Date.now() - s.mtime < 5000) return { ok: true, done: 0, skipped: 'recently-written' };
  const removeSet = new Set();
  const restoreRecs = [];
  const restoreIds = new Set();
  for (const op of eligible) {
    if (op.kind === 'recycle') {
      const rec = listRecycle(workspace).find((r) => r.id === op.id);
      if (rec && rec.sessionId === sid) for (const t of rec.turns) removeSet.add(t.n);
      else if (Array.isArray(op.turns)) for (const n of op.turns) removeSet.add(n);
    } else if (op.kind === 'restore') {
      const rec = listRecycle(workspace).find((r) => r.id === op.id);
      if (rec && rec.sessionId === sid) { restoreRecs.push(...rec.turns); restoreIds.add(rec.id); }
    }
  }
  // 同一批里既删又还原：还原优先，把这一轮从删除集合里拿掉
  for (const r of restoreRecs) removeSet.delete(r.n);
  if (!removeSet.size && !restoreRecs.length) {
    // 记录已经不存在（例如已被手动清掉）：只清队列，不要再写一遍文件
    clearPendingFor(workspace, sid);
    return { ok: true, done: eligible.length, skipped: 'nothing-to-apply' };
  }
  let result;
  try { result = rewriteArchive(s, { removeTurns: [...removeSet], restore: restoreRecs }); }
  catch (e) {
    writeFileSync(path.join(workspace, '.session-edits.error.json'), JSON.stringify({ at: new Date().toISOString(), sessionId: sid, error: String(e && e.message || e) }, null, 2), 'utf8');
    return { ok: false, error: String(e && e.message || e) };
  }
  if (!result.ok) {
    writeFileSync(path.join(workspace, '.session-edits.error.json'), JSON.stringify({ at: new Date().toISOString(), sessionId: sid, error: result.msg }, null, 2), 'utf8');
    return { ok: false, error: result.msg };
  }
  clearHidden(workspace, sid, [...removeSet, ...restoreRecs.map((t) => t.n)]);
  for (const id of restoreIds) deleteRecycle(workspace, id);
  const remaining = list.filter((op) => !eligible.includes(op));
  const data = loadEditsIn(workspace);
  if (data.pending) {
    if (remaining.length) data.pending[sid] = remaining; else delete data.pending[sid];
    saveEditsIn(workspace, data);
  }
  return { ok: true, done: eligible.length, removed: [...removeSet], restored: [...restoreIds], after: result.after };
}
function flushAllPending({ force = false, liveGuard = false } = {}) {
  const seenWs = new Set();
  for (const w of workspaceRoots()) {
    if (!w || seenWs.has(w) || !existsSync(path.join(w, EDITS_FILE))) continue;
    seenWs.add(w);
    let data = {};
    try { data = JSON.parse(readFileSync(path.join(w, EDITS_FILE), 'utf8')); } catch { continue; }
    for (const sid of Object.keys((data && data.pending) || {})) {
      try { flushPendingFor(w, sid, { force, liveGuard }); } catch {}
    }
  }
}

// ---------- 记忆注入 ----------
export const name = PLUGIN;
export const inject = ['agents'];

export function apply(ctx) {
  // 注意：v2.0.1 起**不再在启动时自动重写归档**。
  // DSH 启动时会立刻恢复/打开上次的会话；插件 apply 和它几乎同时，重写会和宿主抢同一个文件，
  // 结果就是会话还在磁盘上、但侧边栏打开后是空的（2026-11-28 23:07 事故）。
  // 排队操作只在会话被 dispose（关闭/退出）后应用，或由 session_apply_pending 显式应用。
  startupFlushed = true;

  // 宿主 agents 注册表里还有这个会话 = 它仍被打开，绝不能在此时重写归档。
  const agentIsOpen = (sid) => {
    try {
      const agents = ctx.get && ctx.get('agents');
      return !!(agents && typeof agents.get === 'function' && agents.get(sid));
    } catch { return false; }
  };
  // 默认只做“隐藏 + 排队”。关闭会话时自动物理重写是可选行为：
  // 工作区有 .session-rewrite-enabled，或显式设置 DSH_MEMORY_AUTO_REWRITE=1。
  // 离线 apply-pending / session_apply_pending 是显式动作，不受此开关限制。
  const autoRewriteEnabled = (workspace) =>
    process.env.DSH_MEMORY_AUTO_REWRITE === '1' ||
    !!(workspace && existsSync(path.join(workspace, '.session-rewrite-enabled')));

  ctx.on('agent/pre-step', async (args, next) => {
    const decision = await next();
    try {
      const sid = args?.agent?.session?.header?.id || '';
      const cwd = ws(args?.agent);
      if (sid) currentSessionId = sid;
      if (cwd) currentWorkspace = cwd;
      rememberCwd(sid, cwd);
      if (!decision || decision.kind !== 'enter') return decision;
      if (process.env.DSH_MEMORY_NO_INJECT === '1') return decision;
      const p = memPath(args?.agent);
      if (!existsSync(p)) return decision;
      const st = statSync(p);
      const stamp = st.size + ':' + st.mtimeMs;
      if (seen.get(sid) === stamp) return decision;
      const body = readFileSync(p, 'utf8');
      if (!body.trim()) return decision;
      seen.set(sid, stamp);
      const text = body.length > INJECT_CAP ? body.slice(0, INJECT_CAP) + '\n\n[已截断：完整用 memory_read；细节见 MEMORY-details.md]' : body;
      return { kind: 'enter', messages: [...(decision.messages || []), {
        id: randomUUID(), role: 'user',
        content: [{ type: 'text', text: '【跨会话记忆 · 自动注入自 ' + p + '】\n' + text }],
        source: { kind: 'plugin:' + PLUGIN, form: 'recall' },
      }] };
    } catch { return decision; }
  }, { prepend: true });

  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      const sid = agent?.session?.header?.id || '';
      const cwd = ws(agent);
      if (sid) currentSessionId = sid;
      if (cwd) currentWorkspace = cwd;
      if (sid && cwd) rememberCwd(sid, cwd);
    } catch {}
  });

  // 会话被宿主关闭 / agent 被释放：这是可以安全物理重写的时刻
  ctx.on('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent || payload;
      const sid = agent?.session?.header?.id || agent?.id || '';
      const cwd = agent?.session?.header?.cwd || '';
      if (!sid) return;
      seen.delete(sid);
      for (const w of new Set([cwd, ...workspaceRoots()].filter(Boolean))) {
        if (!autoRewriteEnabled(w)) continue; // 默认不在关闭时自动重写
        try { flushPendingFor(w, sid, { force: true }); } catch {}
      }
    } catch {}
  });

  // session/disposed 可能传 Session 对象，也可能传 session id 字符串（宿主两处都这么 emit）
  ctx.on('session/disposed', (payload) => {
    try {
      const sid = typeof payload === 'string' ? payload : (payload?.header?.id || payload?.id || '');
      const cwd = typeof payload === 'string' ? '' : (payload?.header?.cwd || '');
      if (!sid) return;
      seen.delete(sid);
      for (const w of new Set([cwd, ...workspaceRoots()].filter(Boolean))) {
        if (!autoRewriteEnabled(w)) continue; // 默认不在关闭时自动重写
        try { flushPendingFor(w, sid, { force: true }); } catch {}
      }
    } catch {}
  });

  ctx.inject(['tools'], (toolCtx) => {
    const reg = (spec) => { try { toolCtx.tools.register(spec); } catch {} };
    const outSpec = { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] };
    const findS = (want) => {
      const q = String(want || '').trim();
      if (!q) return null;
      const all = listSessionDirs();
      const exact = all.find((s) => s.id === q);
      if (exact) return exact;
      const hits = all.filter((s) => s.id.includes(q));
      return hits.length === 1 ? hits[0] : null;
    };

    reg({
      name: 'memory_read',
      description: '读工作区记忆文件：MEMORY.md（热索引）或 MEMORY-details.md（细节库）。',
      parameters: { type: 'object', properties: { file: { type: 'string' } } },
      output: outSpec,
      async execute(a, exec) {
        const f = a && a.file ? String(a.file) : DEFAULT_FILE;
        if (!['MEMORY.md', DETAILS_FILE].includes(f)) return 'allow only: MEMORY.md / ' + DETAILS_FILE;
        try { return readFileSync(memPath(exec?.agent, f), 'utf8'); } catch { return '(不存在)'; }
      },
    });
    reg({
      name: 'memory_append',
      description: '向记忆文件追加一行（带时间戳）。file 省略写 MEMORY.md。',
      parameters: { type: 'object', properties: { text: { type: 'string' }, file: { type: 'string' } }, required: ['text'] },
      output: outSpec,
      async execute(a, exec) {
        const f = a && a.file ? String(a.file) : DEFAULT_FILE;
        if (!['MEMORY.md', DETAILS_FILE].includes(f)) return 'allow only: MEMORY.md / ' + DETAILS_FILE;
        const body = String(a && a.text || '').trim();
        if (!body) return 'nothing to append';
        const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
        appendFileSync(memPath(exec?.agent, f), '\n- [' + stamp + '] ' + body + '\n', 'utf8');
        return 'appended';
      },
    });

    reg({
      name: 'session_list',
      description: '列出历史会话（新→旧）：id、时间、大小、标题。默认 8 条。',
      parameters: { type: 'object', properties: { limit: { type: 'string' } } },
      output: outSpec,
      async execute(a) {
        const n = Math.min(Math.max(parseInt(String(a && a.limit || '8'), 10) || 8, 1), 20);
        return listSessionDirs({ topLevel: true }).slice(0, n).map((s) => {
          let head = '';
          try {
            const txt = decodeHead(s.file, 60);
            for (const line of txt.split('\n')) {
              if (!line) continue;
              let o; try { o = JSON.parse(line); } catch { continue; }
              if (o.type === 'session/title' && o.data && o.data.title) { head = String(o.data.title); break; }
            }
          } catch {}
          return s.id.replace('session-', '').slice(0, 8) + ' | ' + new Date(s.mtime).toISOString().slice(5, 16).replace('T', ' ') + ' | ' + (s.size / 1048576).toFixed(1) + 'MB | ' + clamp(head, 60);
        }).join('\n') || '(没有历史会话)';
      },
    });

    reg({
      name: 'session_turns',
      description: '列出一个会话的所有问答轮次（宿主轮号 + 时间 + 用户首句 + 助手首句 + 是否已隐藏）。轮号与网页端 data-chat-turn 一致。',
      parameters: { type: 'object', properties: { session: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' } } },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session) || listSessionDirs({ topLevel: true }).find((x) => x.id !== exec?.agent?.session?.header?.id) || null;
        if (!s) return '(没找到会话)';
        let turns;
        try { turns = splitTurns(decodeAllStrict(s.file)).turns; } catch (e) { return '(读取失败: ' + String(e && e.message || e) + ')'; }
        const hid = hiddenSetIn(workspaceForSession(s, exec?.agent), s.id);
        const maxN = turns.length ? turns[turns.length - 1].n : 0;
        const from = parseInt(String(a && a.from || '1'), 10) || 1;
        const to = parseInt(String(a && a.to || String(maxN)), 10) || maxN;
        const rows = turns.filter((t) => t.n >= from && t.n <= to).map((t) =>
          String(t.n).padStart(3) + (hid.has(t.n) ? '[隐藏]' : '      ') + ' ' + (t.time ? new Date(t.time).toISOString().slice(5, 16).replace('T', ' ') : '   ?   ') +
          ' U: ' + clamp(t.user, 50) + ' | A: ' + clamp(t.assistant, 50));
        return 'session ' + s.id.replace('session-', '').slice(0, 8) + ' turns=' + turns.length + '\n' + rows.join('\n');
      },
    });

    reg({
      name: 'session_show',
      description: '展开某个会话的指定轮次（按宿主轮号，形如 "3" / "2,5" / "4-7"），每轮截断 600 字。',
      parameters: { type: 'object', properties: { session: { type: 'string' }, turns: { type: 'string' } }, required: ['turns'] },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session) || listSessionDirs({ topLevel: true }).find((x) => x.id !== exec?.agent?.session?.header?.id) || null;
        if (!s) return '(没找到会话)';
        const want = parseTurnArgs(a);
        if (!want.length) return 'need turns like "3" or "2,5" or "4-7"';
        let turns;
        try { turns = splitTurns(decodeAllStrict(s.file)).turns; } catch (e) { return '(读取失败: ' + String(e && e.message || e) + ')'; }
        const picked = turns.filter((t) => want.includes(t.n));
        if (!picked.length) return '(没有匹配的轮次，会话共 ' + turns.length + ' 轮)';
        return picked.map((t) => '── turn ' + t.n + ' ──\nU: ' + clamp(t.user, 600) + '\nA: ' + clamp(t.assistant, 600)).join('\n\n');
      },
    });

    reg({
      name: 'session_hide',
      description: '非破坏性地隐藏某些轮次（只影响本插件视图，不改归档）。按宿主轮号，形如 "3" / "2,5" / "4-7"。',
      parameters: { type: 'object', properties: { session: { type: 'string' }, turns: { type: 'string' }, note: { type: 'string' } }, required: ['turns'] },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session) || listSessionDirs({ topLevel: true }).find((x) => x.id !== exec?.agent?.session?.header?.id) || null;
        if (!s) return '(没找到会话)';
        const want = parseTurnArgs(a);
        if (!want.length) return 'need turns';
        const workspace = workspaceForSession(s, exec?.agent);
        addHidden(workspace, s.id, want);
        if (a && a.note) {
          const data = loadEditsIn(workspace);
          const cur = data[s.id] || { hidden: [] };
          cur.note = String(a.note);
          cur.updatedAt = new Date().toISOString();
          data[s.id] = cur;
          saveEditsIn(workspace, data);
        }
        return 'hidden turn(s) ' + want.join(',') + ' of session ' + s.id.slice(0, 16);
      },
    });

    reg({
      name: 'session_recycle',
      description: '把指定轮次移入回收站（可还原）。按宿主轮号；或用 from 表示“从这一轮起（含）全部”。删除会立即在网页端隐藏；默认只排队，物理重写需要显式 session_apply_pending / tools/apply-pending，或工作区存在 .session-rewrite-enabled 才会在会话关闭后自动执行。',
      parameters: { type: 'object', properties: { session: { type: 'string' }, turns: { type: 'string' }, from: { type: 'string' } }, required: ['session'] },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session);
        if (!s) return 'refused: 必须显式指定一个能唯一定位的 session id（先 session_list）';
        const workspace = workspaceForSession(s, exec?.agent);
        const from = a && a.from !== undefined ? parseInt(String(a.from), 10) : undefined;
        const r = doRecycle(workspace, s, { turns: parseTurnArgs(a), from: Number.isFinite(from) ? from : undefined });
        if (!r.ok) return r.error || 'failed';
        if (r.id && !r.dedup) return 'queued recycle turn(s) ' + r.dropped.join(',') + ' → ' + r.id + ' | 默认仅排队；显式 session_apply_pending/apply-pending，或工作区存在 .session-rewrite-enabled 时才会物理重写';
        return 'already queued turn(s) ' + r.dropped.join(',');
      },
    });

    reg({
      name: 'recycle_list',
      description: '列出回收站里的条目（会话、轮次、时间、首句）。',
      parameters: { type: 'object', properties: {} },
      output: outSpec,
      async execute(_a, exec) {
        const items = allRecycleEntries(exec?.agent);
        if (!items.length) return '(回收站是空的)';
        return items.slice(0, 20).map((r) => r.id + ' | ' + r.sessionId.replace('session-', '').slice(0, 8) + ' | ' + String(r.recycledAt).slice(0, 16).replace('T', ' ') + ' | turn ' + r.turns.map((t) => t.n).join(',') + ' | ' + String(r.turns[0] && r.turns[0].user || '').slice(0, 50)).join('\n');
      },
    });

    reg({
      name: 'recycle_restore',
      description: '从回收站还原某条目。若删除还没物理生效，会直接取消；否则排队，物理插回同样需要显式 apply 或 .session-rewrite-enabled。',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      output: outSpec,
      async execute(a, exec) {
        const found = findRecycleEntry(a && a.id, exec?.agent);
        if (!found) return '(回收站里没有 ' + String(a && a.id || '') + ')';
        const workspace = found.workspace;
        const rec = found.rec;
        const s = listSessionDirs().find((x) => x.id === rec.sessionId);
        if (!s) return '(原会话文件不存在了: ' + rec.sessionId + ')';
        const r = doRestore(workspace, s, rec);
        if (!r.ok) return r.error || 'restore failed';
        if (r.canceled) return '已取消这次删除，轮次本来就在归档里: ' + r.restored.join(',');
        return 'queued restore ' + rec.id + '（显式 apply 后生效；启用 .session-rewrite-enabled 时会在会话关闭后自动执行）';
      },
    });

    reg({
      name: 'session_pending',
      description: '查看排队中的删除/还原操作（按会话）。',
      parameters: { type: 'object', properties: { session: { type: 'string' } } },
      output: outSpec,
      async execute(a, exec) {
        const roots = new Set([ws(exec?.agent), ...workspaceRoots()].filter(Boolean));
        const rows = [];
        for (const w of roots) {
          const data = loadEditsIn(w);
          const pending = (data && data.pending) || {};
          for (const sid of Object.keys(pending)) {
            if (a && a.session && sid !== a.session) continue;
            rows.push(sid.slice(0, 16) + ': ' + pending[sid].map((op) => op.kind + (op.turns ? '(' + op.turns.join(',') + ')' : '') + '@' + String(op.at).slice(11, 19)).join(' | '));
          }
        }
        return rows.join('\n') || '(没有排队操作)';
      },
    });

    reg({
      name: 'session_apply_pending',
      description: '立即应用某个会话的排队操作。只在会话不是当前会话、且 1 分钟无写入时允许；当前会话请先关闭。',
      parameters: { type: 'object', properties: { session: { type: 'string' } }, required: ['session'] },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session);
        if (!s) return '(没找到会话)';
        const cur = exec?.agent?.session?.header?.id || '';
        if (s.id === cur) return 'refused: 当前会话正在被宿主使用；先关闭该会话再应用';
        if (agentIsOpen(s.id)) return 'refused: 该会话仍被宿主打开（agents 注册表里还在）；先关闭再应用';
        if (Date.now() - s.mtime < 60000) return 'refused: 该会话 1 分钟内还有写入';
        const r = flushPendingFor(workspaceForSession(s, exec?.agent), s.id, { force: true });
        return r.ok ? 'applied ' + (r.done || 0) + ' op(s), turns now ' + (r.after ?? '?') : 'failed: ' + (r.error || '');
      },
    });


    reg({
      name: 'session_read',
      description: '读某个历史会话最后几轮（跳过隐藏轮次）。',
      parameters: { type: 'object', properties: { session: { type: 'string' }, last: { type: 'string' } } },
      output: outSpec,
      async execute(a, exec) {
        const s = findS(a && a.session) || listSessionDirs({ topLevel: true }).find((x) => x.id !== exec?.agent?.session?.header?.id) || null;
        if (!s) return '(没找到会话)';
        const n = Math.min(Math.max(parseInt(String(a && a.last || '6'), 10) || 6, 1), 20);
        const hid = hiddenSetIn(workspaceForSession(s, exec?.agent), s.id);
        let turns;
        try { turns = splitTurns(decodeAllStrict(s.file)).turns; } catch (e) { return '(读取失败: ' + String(e && e.message || e) + ')'; }
        const visible = turns.filter((t) => !hid.has(t.n));
        return 'session ' + s.id.replace('session-', '').slice(0, 8) + ' | ' + new Date(s.mtime).toISOString().slice(5, 16).replace('T', ' ') + (hid.size ? ' | 隐藏 ' + hid.size + ' 轮' : '') + '\n' +
          visible.slice(-n).map((t) => '── turn ' + t.n + ' ──\nU: ' + clamp(t.user, 220) + '\nA: ' + clamp(t.assistant, 220)).join('\n');
      },
    });

    reg({
      name: 'session_search',
      description: '跨会话全文搜索（跳过隐藏轮次），最多 5 条命中。',
      parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'string' } }, required: ['query'] },
      output: outSpec,
      async execute(a, exec) {
        const q = String(a && a.query || '').trim().toLowerCase();
        if (q.length < 2) return 'query too short';
        const max = Math.min(Math.max(parseInt(String(a && a.limit || '5'), 10) || 5, 1), 10);
        const hits = [];
        for (const s of listSessionDirs({ topLevel: true })) {
          if (hits.length >= max) break;
          const hid = hiddenSetIn(workspaceForSession(s, exec?.agent), s.id);
          let turns = [];
          try { turns = splitTurns(decodeAllStrict(s.file)).turns.filter((t) => !hid.has(t.n)); } catch { continue; }
          for (let i = turns.length - 1; i >= 0 && hits.length < max; i--) {
            const t = turns[i];
            const body = (t.user + ' ' + t.assistant);
            const at = body.toLowerCase().indexOf(q);
            if (at < 0) continue;
            const from = Math.max(0, at - 60);
            hits.push(s.id.replace('session-', '').slice(0, 8) + ' #' + t.n + ' | ...' + body.slice(from, from + 150) + '...');
          }
        }
        return hits.length ? hits.join('\n') : '(没有命中)';
      },
    });
  });

  // ---------- 宿主持久化诊断（直接问宿主为什么拒绝/读不到） ----------
  ctx.inject(['webServer', 'sessionPersistence'], (scoped) => {
    const w = scoped.webServer;
    const sp = scoped.sessionPersistence;
    if (!w || !sp || typeof w.register !== 'function') return;
    const send = (res, code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch {} };
    const q = (req, k) => { try { return new URL(req.url, 'http://127.0.0.1').searchParams.get(k) || ''; } catch { return ''; } };
    const diag = async (sid) => {
      const out = { sid };
      try {
        const list = await sp.list();
        out.listCount = Array.isArray(list) ? list.length : null;
        out.listHas = Array.isArray(list) ? list.some((x) => (x.header && x.header.id) === sid || x.id === sid) : null;
        out.listSample = Array.isArray(list) ? list.slice(0, 5).map((x) => (x.header && x.header.id) || x.id) : null;
      } catch (e) { out.listError = String((e && e.stack) || e); }
      try {
        const st = await sp.stat(sid);
        out.stat = st ? { id: st.header && st.header.id, sizeBytes: st.sizeBytes, revision: st.revision } : null;
      } catch (e) { out.statError = String((e && e.stack) || e); }
      try {
        const h = await sp.open(sid, 'read');
        let events = null;
        try { if (typeof h.snapshotEvents === 'function') events = h.snapshotEvents().length; else if (Array.isArray(h.events)) events = h.events.length; } catch {}
        out.open = { headerId: h && h.header && h.header.id, events, keys: h ? Object.keys(h).slice(0, 30) : null };
        try { if (typeof h.close === 'function') await h.close(); else if (typeof h.dispose === 'function') await h.dispose(); } catch {}
      } catch (e) { out.openError = String((e && e.stack) || e); }
      return out;
    };
    try {
      w.register({ kind: 'exact', path: '/api/dsh-turn-recycle/host-diag', handler: async (req, res) => {
        const sid = q(req, 'session');
        if (!sid) return send(res, 400, { ok: false, error: 'need session' });
        const out = await diag(sid);
        send(res, 200, { ok: true, diag: out });
      } });
    } catch (e) {}
  });

  // ---------- HTTP 路由（网页端） ----------
  ctx.inject(['webServer'], (scoped) => {
    const w = scoped && scoped.webServer;
    if (!w || typeof w.register !== 'function') return;
    const send = (res, code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch {} };
    const readBody = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); });
    const q = (req, k) => { try { return new URL(req.url, 'http://127.0.0.1').searchParams.get(k) || ''; } catch { return ''; } };
    const findS = (sid) => {
      const want = String(sid || '').trim();
      if (!want) return null;
      const all = listSessionDirs();
      const exact = all.find((x) => x.id === want);
      if (exact) return exact;
      const hits = all.filter((x) => x.id.includes(want));
      return hits.length === 1 ? hits[0] : null;
    };
    const reg = (r) => { try { w.register(r); } catch {} };
    const logEdit = (obj) => {
      try {
        const d = path.join(dshHome(), 'dsh-turn-recycle');
        mkdirSync(d, { recursive: true });
        const f = path.join(d, 'recycle-log.jsonl');
        appendFileSync(f, JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj)).slice(0, 4000) + '\n', 'utf8');
        const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
        if (lines.length > 200) writeFileSync(f, lines.slice(-200).join('\n') + '\n', 'utf8');
      } catch {}
    };

    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/sessions', handler: async (req, res) => {
      const idx = loadCwdIndex();
      send(res, 200, { ok: true, sessions: listSessionDirs({ topLevel: true }).map((s) => ({ id: s.id, short: s.id.replace('session-', '').slice(0, 8), mtime: s.mtime, size: s.size, cwd: idx[s.id] || null })) });
    } });

    // 当前会话的隐藏轮号：客户端按 data-chat-turn 直接隐藏
    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/hidden', handler: async (req, res) => {
      const s = findS(q(req, 'session'));
      if (!s) return send(res, 404, { ok: false, error: 'no such session' });
      const cwd = sessionWorkspace(s);
      send(res, 200, { ok: true, session: s.id, hidden: cwd ? [...hiddenSetIn(cwd, s.id)] : [] });
    } });

    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/turns', handler: async (req, res) => {
      const s = findS(q(req, 'session'));
      if (!s) return send(res, 404, { ok: false, error: 'no such session' });
      const cwd = sessionWorkspace(s);
      const hid = cwd ? hiddenSetIn(cwd, s.id) : new Set();
      let turns;
      try { turns = splitTurns(decodeAllStrict(s.file)).turns; } catch (e) { return send(res, 500, { ok: false, error: String(e && e.message || e) }); }
      send(res, 200, { ok: true, cwd: cwd || null, hidden: [...hid], turns: turns.map((t) => ({ n: t.n, time: t.time, user: t.user.slice(0, 100), assistant: t.assistant.slice(0, 100) })) });
    } });

    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/recycle', handler: async (req, res) => {
      if (req.method !== 'POST') return send(res, 405, { ok: false });
      const b = await readBody(req);
      const s = findS(b.session);
      if (!s) {
        logEdit({ kind: 'recycle', ok: false, error: 'no such session', body: b });
        return send(res, 404, { ok: false, error: 'no such session' });
      }
      const cwd = sessionWorkspace(s);
      if (!cwd) {
        logEdit({ kind: 'recycle', ok: false, error: 'workspace unknown', session: s.id, body: b });
        return send(res, 400, { ok: false, error: 'workspace unknown for this session' });
      }
      const from = b.from !== undefined ? parseInt(String(b.from), 10) : undefined;
      const r = doRecycle(cwd, s, { turns: parseTurnArgs({ turns: String(b.turns || '') }), from: Number.isFinite(from) ? from : undefined });
      logEdit({ kind: 'recycle', ok: r.ok, session: s.id, body: b, dropped: r.dropped || null, deferred: r.deferred || false, error: r.error || r.msg || null });
      send(res, r.ok ? 200 : 400, r);
    } });

    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/recycle-list', handler: async (req, res) => {
      const s = findS(q(req, 'session'));
      const cwd = s ? (sessionWorkspace(s)) : null;
      const items = cwd ? listRecycle(cwd).filter((r) => !s || r.sessionId === s.id).map((r) => ({ id: r.id, at: r.recycledAt, turns: r.turns.map((t) => t.n), user: String((r.turns[0] && r.turns[0].user) || '').slice(0, 80) })) : [];
      send(res, 200, { ok: true, items });
    } });

    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/recycle-restore', handler: async (req, res) => {
      if (req.method !== 'POST') return send(res, 405, { ok: false });
      const b = await readBody(req);
      const s = findS(b.session);
      if (!s) return send(res, 404, { ok: false, error: 'no such session' });
      const cwd = sessionWorkspace(s);
      if (!cwd) return send(res, 400, { ok: false, error: 'workspace unknown' });
      const rec = listRecycle(cwd).find((r) => r.id === String(b.id || ''));
      if (!rec) return send(res, 404, { ok: false, error: 'no such recycle entry' });
      if (rec.sessionId !== s.id) return send(res, 400, { ok: false, error: 'recycle entry belongs to another session' });
      const r = doRestore(cwd, s, rec);
      send(res, r.ok ? 200 : 400, r);
    } });

    // /current 在 v2 已废弃：网页端不再靠它，服务器也无法知道 UI 当前显示哪个会话。
    // 用 410 + 说明，避免下一个维护者把它当“当前会话探针”（v2.0.0 曾因此误导诊断）。
    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/current', handler: async (req, res) => {
      send(res, 410, {
        ok: false,
        deprecated: true,
        error: '/current is retired in v2; use data-conversation-session / data-chat-turn in the client, or GET /turns?session=<id>',
        sessionId: null,
        turns: [],
        hidden: [],
      });
    } });

    // 客户端自诊断：浏览器侧把“看到了什么”发回来，排查“按钮不出现”这类问题
    reg({ kind: 'exact', path: '/api/dsh-turn-recycle/diag', handler: async (req, res) => {
      const dir = path.join(dshHome(), 'dsh-turn-recycle');
      const f = path.join(dir, 'client-diag.jsonl');
      if (req.method === 'GET') {
        let entries = [];
        try { entries = readFileSync(f, 'utf8').split('\n').filter(Boolean).slice(-40).map((l) => { try { return JSON.parse(l); } catch { return l; } }); } catch {}
        return send(res, 200, { ok: true, entries });
      }
      if (req.method !== 'POST') return send(res, 405, { ok: false });
      const b = await readBody(req);
      try {
        mkdirSync(dir, { recursive: true });
        const line = JSON.stringify(Object.assign({ at: new Date().toISOString() }, b)).slice(0, 6000) + '\n';
        appendFileSync(f, line, 'utf8');
        const lines = readFileSync(f, 'utf8').split('\n').filter(Boolean);
        if (lines.length > 200) writeFileSync(f, lines.slice(-200).join('\n') + '\n', 'utf8');
      } catch {}
      send(res, 200, { ok: true });
    } });
  });
}

function parseTurnArgs(a) {
  const raw = String((a && a.turns) || '').trim();
  if (!raw) return [];
  const out = new Set();
  for (const part of raw.split(',')) {
    const m = part.trim().match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) { for (let i = +m[1]; i <= +m[2]; i++) out.add(i); continue; }
    const n = parseInt(part.trim(), 10);
    if (Number.isFinite(n) && n > 0) out.add(n);
  }
  return [...out].sort((x, y) => x - y);
}

export default { name, inject, apply };

// 供 tools/apply-pending.mjs 在 DSH 完全关闭时离线应用排队操作（不参与宿主加载）
export const __internals = {
  flushPendingFor,
  flushAllPending,
  listSessionDirs,
  listRecycle,
  pendingOps,
  hiddenSetIn,
  decodeAllStrict,
  splitTurns,
  rewriteArchive,
  parseArchiveEvents,
  validateArchiveEvents,
  validateSurface,
  parseRecordTurn,
  buildBlocks,
  zframe,
};
