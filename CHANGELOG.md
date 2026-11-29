# Changelog

## 2.2.4
- **docs only; no runtime change.** README/README.zh now give the exact `version-exemptions`, `allow-version`, and `revoke-version` subcommands, verified against the installed 0.2.2-rc.5 CLI, and note that `dsh plugin --help` does not list them (it forwards to pnpm). The limits section now describes what a refused rewrite looks like to the user: the turn stays hidden in this plugin's view, the archive is left untouched, the operation stays queued, and the reason is in `<workspace>/.session-edits.error.json`.

## 2.2.3
- **fix: the physical rewrite corrupted `data.turn` on `tool/result` replacement events.** Those events re-state an earlier turn's result and carry the *replaced* turn in `data.turn`; the rewriter set `data.turn` to the event's containing turn, so the Host's `foldSurface` rejected the archive ("tool/result surface replacement may change only content") — after the rewritten file had been swapped in. Found by folding a real 94-turn archive and a rewritten copy through `@deepseek-ai/dsh-session` `0.2.1-rc.5` **and** `0.2.2-rc.5`. Turn references are now remapped through an old→new table, never blanket-renumbered.
- the rewriter now enforces the Host's tool/result replacement rule (exactly one shadowed node; only `message.content` may differ), so this class of damage is refused before the swap.
- **test fix**: the client fallback-timer test was a no-op — it flipped `hidden` on a copy of the sandbox document and asserted before the async scan had run. It now keeps document identity and waits for the scan to settle; a second test proves the assertions fail on a client without the hidden guard.
- **restore after a physical delete now works on compacted archives.** Deleting a turn filters its nodes out of a compaction replacement's `data.shadowedSeqs` / `sourceEventSeqs`; restoring re-inserts those nodes, and a repair pass widens the lists in surface order while keeping extra (non-surface) source citations. Verified on the same real 94-turn archive: delete turn 48 → restore reproduces the original file **byte for byte**, and `foldSurface` from `dsh-session` 0.2.1-rc.5 and 0.2.2-rc.5 both accept delete and restore. The repair only fires when the stored list is a lossless in-order subsequence of the current span; anything else still fails closed (`.session-edits.error.json`). Added a host-shaped fixture that pins this, and a mutation check showing the repair is required.
- docs: Host refusal behaviour when `engines.dsh` does not match (plugin row disabled + stderr warning, exact-version exemption) and a self-check command; 0.2.2 evidence scoped to the `foldSurface` cross-check. The exemption subcommands were verified against the installed CLI — `version-exemptions` returns JSON, `allow-version`/`revoke-version` print the documented usage — and the README notes they are absent from `dsh plugin --help` (which forwards to pnpm). Also documented what a refused rewrite looks like to the user: the turn stays hidden in this plugin's view, the archive is untouched, and the reason lands in `.session-edits.error.json`.

## 2.2.2
- **tests now ship in the npm package** (`files` includes `test/`), so `npm test` works from an installed copy, not only from a git checkout.
- the client selector-contract test no longer greps the source for the `setInterval(...)` line; it injects a fake timer, runs `apply()`, and asserts the observed behaviour — a ≥5s fallback that skips hidden tabs and scans when visible. Reformatting `client.js` no longer fails the test.
- `lib/client.js` `__test` export carries a comment marking it as the contract test's entry point, so it is not mistaken for dead code and deleted.
- README/README.zh: recorded the real-archive run (2026-11-29, Host `0.2.1-rc.5`, a local 94-turn archive with 40 `compaction/*` events passed `npm run test:real`, read-only).
- the deprecated `@opsingularity/dsh-memory-local` message now says the package is retired but stays published (no unpublish planned) instead of promising removal.

## 2.2.1
- **version guard actually works now.** The DSH range moved from the ignored `dsh.engines.dsh` to top-level `engines.dsh` (`>=0.2.1-rc.5 <0.3.0-0`), which the Host reads at install and profile startup (it compares with `includePrerelease`). Previously the manifest declared no constraint the Host could see, so a mismatched Host was accepted silently.
- `engines.dsh` now has an upper bound: the archive format is undocumented, so 0.3.x is refused rather than risking a rewrite against a changed format. `<0.3.0-0` also rejects 0.3.0 prereleases.
- **client**: the 2-second polling timer became a 5-second fallback that is skipped while the tab is hidden; `MutationObserver` remains the reactive path. Added a `visibilitychange` rescan when the tab comes back.
- **tests**: new selector-contract test for `lib/client.js` (`data-chat-turn` / `data-conversation-session` parsing, module-loader id, scan cadence); new host-shaped archive test covering tool calls/results, step bookkeeping and `surfaceOp` replacements; opt-in `DSH_TEST_ARCHIVE=<path> npm run test:real` validates the strict reader against a real archive read-only.
- **docs**: corrected the rename note — `@opsingularity/dsh-memory-local` is deprecated (not unpublished), and the unscoped npm name belongs to an unrelated project; added an "Upgrading from 2.1.x" section (plugin id, routes, state dir, what survives).
- compatibility re-checked against DSH `0.2.2-rc.5` (current npm `latest`) as well as `0.2.1-rc.5`.

## 2.2.0
- **renamed** `dsh-memory-local` → `dsh-turn-recycle` (`@opsingularity/dsh-turn-recycle`). Repo, package name, plugin id, web-client module id, `/api/dsh-turn-recycle/*` routes, and the `~/.dsh/dsh-turn-recycle/` state dir all follow the new name.
- **reframed around the delete feature.** README/description/keywords now lead with restorable single-turn delete; the memory index is documented as a small add-on. The code is unchanged apart from the identifiers above.
- npm package name is now `@opsingularity/dsh-turn-recycle`; `dsh plugin add @opsingularity/dsh-turn-recycle`, or `github:Op-Singularity/dsh-turn-recycle#main`.
- marketplace category is `session` (was `memory`).

## 2.1.0
- **removed** `session_delete` (irreversible). Deleting is now restorable-only: turn → `.session-recycle/`, restore with `recycle_restore`.
- `package.json` `files` now ships `tools/` and `CHANGELOG.md`, so the offline helpers exist after install.
- `tools/apply-pending.mjs`: the DSH-running check now **fails closed** — if the process cannot be inspected it refuses (exit 2) instead of assuming DSH is stopped.
- README (en/zh) gained a **Safety model** section; added `SECURITY.md`.
- removed the hard-coded local path from the offline tool's usage comment.
- **physical rewrite is now opt-in**: UI delete is hide-only + restorable queue by default. Auto-rewrite on session dispose requires `.session-rewrite-enabled` in the workspace (or `DSH_MEMORY_AUTO_REWRITE=1`); explicit `session_apply_pending` / `tools/apply-pending` still work.
- install docs now use `github:Op-Singularity/dsh-memory-local#main`; warns that npm's `dsh-memory-local` is an unrelated package. Official link corrected to `deepseek-ai/deepseek-harness`.
- `tools/*.cmd` no longer hard-code the author's paths; they find DSH's bundled Node via `%LOCALAPPDATA%` (fallback `where node`).
- added fixture tests (`node --test`, Node's built-in runner) and GitHub Actions CI on Node 22/24; added `repository`/`homepage`/`bugs`/`engines`/`dsh.engines` metadata.
- documented the `MEMORY.md` user-role injection as a prompt-injection surface; `DSH_MEMORY_NO_INJECT=1` disables injection.

## 2.0.5
- **`/current` 正式废弃**：返回 410 + 说明，不再返回空 `sessionId`。v2 网页端不调用它；这样下一个维护者不会再把“空 current”误判为实例分裂或会话失效。
- **离线应用工具增加运行态保护**：`tools/apply-pending.mjs` 会检测 `DeepSeek Harness.exe` 是否在运行；在运行时默认拒绝（exit 2），必须完全退出 DSH，或显式 `--force`（不推荐）。
- `session_apply_pending` / `session_delete` 增加 agents 注册表检查：目标会话仍被宿主打开时直接拒绝，避免对打开中的会话重写。
- 新增 `tools/prune-backups.mjs` / `.cmd`：每个会话默认保留最近 2 个 `.bak-*` **加体积最大的一个**，其余删除；默认 dry-run，`--apply` 才执行，清单写 `~/.dsh/dsh-memory-local/backup-prune-*.json`。
- 本次已清理 d91 的 12 个旧备份（23MB），保留 41/42/35 轮三份；另把 `_uvcache`（28.3MB）移出工作区。

## 2.0.4
- **工作区解析改用会话 header 的 `cwd`**：打开老对话但不发消息时 pre-step 不跑，`currentWorkspace` 为空，旧逻辑会返回 `workspace unknown`；现在不依赖 pre-step。
- `tools/apply-pending.mjs` 支持 `--exclude=<session 片段>`，可在 DSH 关闭时只应用已关闭会话，跳过当前会话。
- 客户端新增 `inject` diag（每个新插入的垃圾桶回传 sid/n），配合已有的 delete-intent/delete-result。

## 2.0.3
- **支持带 compaction 的会话**：`compaction/prune` / `compaction/summary` 的 `data.shadowedSeqs` 与 `data.shadowedRange` 必须精确等于宿主当前 surface 的一段连续切片，且**顺序是 surface 顺序而不是 seq 大小顺序**。重编号时不再排序、不再用 min/max 重设范围：保留被删 source 之外的原顺序；端点被删时取剩余列表的首/尾；整段被删时降级为 append。
- `user/message` 等 replacement 的 `sourceEventSeqs` 去掉已删目标，端点按原 source 顺序回退，不排序。
- 用宿主 `sessionPersistence.open` 验证：57131436（88 轮、40 个 compaction）删一轮后的 87 轮副本宿主可正常打开。
- 网页端删除请求/结果写 `~/.dsh/dsh-memory-local/recycle-log.jsonl`；客户端 diag 增加 delete-intent/delete-result 和每个会话的 turns/copies/dels。

## 2.0.2
- **真正的根因：宿主强制 seq / turn 连续**。`SessionLogScanner` 要求每个事件的 `seq` 从 0 连续；`Relationships` 要求 `turn/start.data.turn` 从 1 连续、step 在每个 turn 内从 1 连续。只删掉中间轮的行会留下空洞，宿主判定归档损坏 → 侧边栏打开空会话。
- 重写器改为**重编号重建**：删除/还原后给所有保留事件重新分配 `seq`、给所有保留轮重新分配 `turn`，并同步 `sourceEventSeqs`、`surfaceOp.startSeq/endSeq`、`headerSeq`、`messageSeqs`、`session-log-deepseek/delivery-accepted.throughSeq` 等引用。
- 内置一个与宿主 `Relationships` 同构的校验器（turn/step 连续性、seq 连续、引用必须指向更早事件），写盘前跑一遍；失败就不替换原文件。
- 还原按 turn 的 `time` 定位，不依赖已失效的轮号。
- 真实 d91（42 轮）验证：删 12–20 → 33 轮，seq/turn 连续；9 条回收站记录还原后与原文件**逐字节一致**。

## 2.0.1
- **移除启动时自动重写**：DSH 启动会立刻恢复上次会话，插件 apply 与它几乎同时；启动清理重写归档会和宿主抢同一个文件，导致会话还在磁盘上但打开后是空的（2026-11-28 23:07 d91 事故）。现在排队操作只在 `session/disposed` / `agent/disposed`（会话关闭、退出 DSH）后应用，或由 `session_apply_pending` 显式应用。
- 新增 `session/disposed` 监听（payload 是 Session 本身），关闭会话/退出时安全落盘。
- 网页端：提问和回答两侧的复制按钮旁各插一个垃圾桶，点哪个删同一轮。
- 修复垃圾桶图标被 16×16 viewBox 裁切的问题（改为 24×24，线宽 1.8）。
- 客户端自诊断：`/api/dsh-memory-local/diag` 记录 apply/scan/错误，便于排查按钮不出现。

## 2.0.0
- **轮次身份改为宿主轮号**：`turn/start` 的 `data.turn`；网页端直接用 DSH 自己渲染的 `data-chat-turn` / `data-conversation-session`，删除按钮不再做任何文本匹配，重复提问也不会删错轮。
- **删除不再改正在使用的归档**：网页端删除 = 立即隐藏 + 在 `.session-edits.json` 排队；物理重写只在插件启动时（宿主尚未打开会话）或 `agent/disposed` 后执行。彻底避免“会话从列表消失 / 删除后消息又回来”。
- **一次重写应用整批排队操作**：按宿主轮号求并集，删除和还原在同一次快照里完成，不会因为编号漂移误删后面的轮。
- **还原按宿主轮号排序插入**，并检查事件序号区间是否被新内容复用；还原后的归档与删除前逐字节一致（在 42 轮真实会话副本上验证）。
- **严格读取**：结构化扫描 zstd 帧（照抄宿主算法），坏帧/跨记录/尾帧未完成一律报错，绝不静默丢事件；重写后做“解码文本完全相等 + 轮号序列完全相等”的双重校验。
- **启动清理旧事故残留**：回收站记录还在、pending 被清掉的轮次，重新点击删除会自动补排队；启动时也会处理一批。
- **性能**：客户端不再轮询 `/current` 解码整份归档，也不再做全页文本爬取；只按 `data-chat-turn` 做 O(轮数) 处理。切换会话会清空旧的隐藏标记。
- 新增工具 `session_pending` / `session_apply_pending`；`session_recycle` 支持 `from`（从某一轮起全删）。
- 收窄 `session_delete` 的触发条件（非当前、10 分钟无写入、开关文件），并拒绝“没有匹配轮次”的假成功。

## 1.10.3
- web client: turn rows are matched in DOM order with a used-set, so repeated user texts ("重启过了" twice in one conversation) no longer send the delete to the earlier turn
- web client: block resolution now returns the largest ancestor that holds only this turn instead of stopping at the first container that mentions another turn - the row you deleted actually disappears
## 1.10.2
- **real root cause of the vanished conversation**: the Host's log scanner requires the FIRST zstd frame to hold exactly one JSONL record - the session header (`assertIndependentHeaderFrame`: the first newline must be the last byte of the frame). A rewrite merged the whole preamble (header + permission/preset + sandbox/mode + approval/policy + agent-preset/selected + session/end-seed) into one frame, so listArtifacts caught the corruption, dropped the artifact, and the conversation disappeared from the list while the file stayed intact.
- rewrites now emit the header alone as frame 0 and the remaining preamble rows as the next frame, and the post-write verification rejects a log whose first frame is not exactly one header line
## 1.10.1
- **root cause of the vanished conversation**: the Host writes its session logs as zstd frames with a content checksum and no content size (frame-header byte 0x04). Node's default zstdCompressSync output is 0x60/0xa0 (single-segment + content size, no checksum), and the Host's log scanner refuses that shape - the whole session then drops out of the conversation list even though the file is intact.
- compress every rewritten block through zframe(), which requests both the checksum and the absence of a content size, so a rewritten log keeps the Host's own frame shape
- existing logs produced by 1.10.0 can be repaired by re-framing them the same way (see dsh-memory-local: no data was lost)
## 1.10.0
- **data-loss fix**: a session the Host is still using (the current session, or any archive written in the last 2 minutes) is never rewritten. Deleting a turn there only marks it hidden and queues the physical rewrite; the rewrite runs later, once the session has gone cold (flushPending skips live sessions, flushAllCold sweeps queued sessions on pre-step and turn-stopping).
- rewriting a live archive made the Host drop the whole conversation from the session list (~/.dsh/storages/workspace.json); that is why a conversation could vanish after deleting one turn
- deleting from a live session keeps turn numbers stable, so the same click can no longer land on a different turn
- hidden turns survive a page reload: /current and /turns return the server-side hidden list and the client seeds its hidden set from it
- hidden entries are cleared when the physical rewrite finally lands (or when a restore puts the turns back)

## 1.6.0
- the delete button now lives **inside the built-in action row, right next to the native copy button** (it inherits the copy button's class names)
- the old hover-floating toolbar is removed entirely
- matching uses both the question and the first 400 chars of the answer, so a button on the answer resolves to the same turn

## 1.4.0
- **web client**: Qwen-style in-chat delete — hover a question, toolbar with copy/delete, confirm dialog with an optional truncate-after checkbox
- deleting in the live session is deferred to the turn boundary (deferred:true) instead of refusing; restore is deferred the same way
- `/api/dsh-memory-local/current` returns the live session + turns so the client can match a hovered bubble to a turn without private DOM hooks

## 1.3.0
- **web client**: right-click menu in the chat — recycle a Q&A turn, or open the recycle bin
- host: recycle bin (`.session-recycle/*.json`) + `session_recycle` / `recycle_list` / `recycle_restore` tools
- host: five loopback HTTP routes for the client (`/api/dsh-memory-local/*`)
- host: per-session cwd index (`~/.dsh/dsh-memory-local/cwd-index.json`) so routes can resolve a workspace
- restore puts a turn back at its original position (verified turn count before swapping the file in)

## 1.2.2
- **safety**: `session_delete` is off by default and additionally requires an opt-in marker file `.session-delete-enabled` in the workspace

## 1.2.1
- **safety**: `session_delete` requires an explicit `session`

## 1.2.0
- add `session_turns` / `session_show` / `session_hide` / `session_delete`

## 1.1.0
- add `session_list` / `session_search` / `session_read`

## 1.0.0
- auto-inject `MEMORY.md`, `memory_read`, `memory_append`
