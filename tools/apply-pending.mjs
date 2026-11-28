// 在 DSH **完全关闭**时，把工作区 .session-edits.json 里排队的删除/还原一次性落到归档。
// 用法（DSH 退出后）：
//   node tools/apply-pending.mjs <workspace>   (e.g. the folder that holds .session-edits.json)
//
// 为什么需要它：宿主运行时不能安全重写正在用的会话；启动时自动重写又会和宿主打开会话抢文件。
// 所以网页端删除先排队，退出 DSH 后由这个脚本安全地一次写完。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { __internals as P } from '../index.js';

const workspace = process.argv[2] || process.cwd();
const force = process.argv.includes('--force');
const exclude = process.argv.slice(3)
  .filter((a) => a.startsWith('--exclude='))
  .map((a) => a.slice('--exclude='.length))
  .filter(Boolean);

function dshRunning() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
      return /DeepSeek Harness\.exe/i.test(out);
    }
    execFileSync('pgrep', ['-f', 'DeepSeek Harness'], { stdio: 'ignore' });
    return true;
  } catch { return null; }   // 无法确认 → null（fail-closed，见下）
}
const running = dshRunning();
if (!force && running !== false) {
  if (running === true) {
    console.log('检测到 DSH 正在运行。本脚本会重写会话归档，必须在 DSH 完全退出后运行。');
  } else {
    console.log('无法确认 DSH 是否在运行（tasklist 被拒绝或不可用）。');
    console.log('本脚本会重写会话归档，因此不确定时就拒绝执行。');
  }
  console.log('请先完全退出 DSH 后重试；确需在运行时强制继续，加 --force（不推荐，可能损坏归档）。');
  process.exit(2);
}
if (force) console.log('警告：--force 已启用，正在 DSH 可能运行的情况下重写归档。');

const editsFile = path.join(workspace, '.session-edits.json');
let data = {};
try { data = JSON.parse(fs.readFileSync(editsFile, 'utf8')); } catch {}
const sids = Object.keys((data && data.pending) || {});
if (!sids.length) {
  console.log('没有排队的删除/还原操作。');
  process.exit(0);
}
let failed = 0;
for (const sid of sids) {
  if (exclude.some((x) => sid.includes(x))) { console.log(sid.slice(0, 16), '跳过（--exclude 命中）'); continue; }
  const s = P.listSessionDirs().find((x) => x.id === sid);
  if (!s) { console.log(sid.slice(0, 16), '跳过：会话文件不存在'); continue; }
  let before = '?';
  try { before = P.splitTurns(P.decodeAllStrict(s.file)).turns.length; } catch (e) { console.log(sid.slice(0, 16), '读取失败：', e.message); failed++; continue; }
  const r = P.flushPendingFor(workspace, sid, { force: true });
  if (r.ok) {
    console.log(sid.slice(0, 16), 'turns', before, '→', r.after, '| removed:', (r.removed || []).join(',') || '-', '| restored:', (r.restored || []).join(',') || '-');
  } else {
    console.log(sid.slice(0, 16), '失败：', r.error);
    failed++;
  }
}
process.exit(failed ? 1 : 0);
