// 清理会话目录里过量的 .bak-* 重写备份：每个会话默认保留最近 2 个 + 体积最大的 1 个
// （最大的通常是删除前最完整的归档，保留它比只留最近 2 个更安全）。
// 默认 dry-run；加 --apply 才删除。只动 session.v4.jsonl.zstd.bak-*，不碰当前文件/回收站/其他备份。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const keepArg = args.find((a) => a.startsWith('--keep='));
const keep = Math.max(1, Number(keepArg ? keepArg.slice(7) : 2) || 2);
const keepLargest = !args.includes('--no-largest');

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const root = process.env.DSH_MEMORY_SESSIONS_DIR || path.join(dshHome, 'sessions');
if (!fs.existsSync(root)) { console.log('sessions root not found:', root); process.exit(1); }

const manifest = { at: new Date().toISOString(), apply, keep, keepLargest, sessions: [] };
let totalFreed = 0, totalDeleted = 0;
for (const ws of fs.readdirSync(root, { withFileTypes: true })) {
  if (!ws.isDirectory()) continue;
  const wsDir = path.join(root, ws.name);
  for (const s of fs.readdirSync(wsDir, { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    const dir = path.join(wsDir, s.name);
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => /^session\.v4\.jsonl\.zstd\.bak-\d+$/.test(f)); } catch { continue; }
    if (!names.length) continue;
    const files = names.map((name) => {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      const ts = Number(name.split('.bak-')[1]) || st.mtimeMs;
      return { name, path: p, size: st.size, ts };
    });
    files.sort((a, b) => b.ts - a.ts);
    const keepSet = new Set(files.slice(0, keep).map((f) => f.name));
    if (keepLargest) {
      const largest = files.slice().sort((a, b) => b.size - a.size || b.ts - a.ts)[0];
      if (largest) keepSet.add(largest.name);
    }
    const deleted = files.filter((f) => !keepSet.has(f.name));
    const kept = files.filter((f) => keepSet.has(f.name));
    if (!deleted.length) continue;
    const freed = deleted.reduce((n, f) => n + f.size, 0);
    totalFreed += freed; totalDeleted += deleted.length;
    manifest.sessions.push({ session: s.name, kept: kept.map((f) => ({ name: f.name, size: f.size })), deleted: deleted.map((f) => ({ name: f.name, size: f.size })) });
    console.log(s.name.slice(0, 24), 'keep', kept.map((f) => f.name.split('.bak-')[1]).join(','), '| delete', deleted.length, 'files', (freed / 1048576).toFixed(1) + 'MB');
    if (apply) for (const f of deleted) { try { fs.rmSync(f.path, { force: true }); } catch (e) { console.log('  delete failed', f.name, e.message); } }
  }
}
if (!manifest.sessions.length) { console.log('没有可清理的 .bak-* 备份。'); process.exit(0); }
const logDir = path.join(dshHome, 'dsh-turn-recycle');
fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'backup-prune-' + Date.now() + '.json');
fs.writeFileSync(logFile, JSON.stringify(manifest, null, 2), 'utf8');
console.log(`\n${apply ? '已删除' : '将删除'} ${totalDeleted} 个备份，${(totalFreed / 1048576).toFixed(1)}MB；清单：${logFile}`);
if (!apply) console.log('这是 dry-run；确认后加 --apply。');
