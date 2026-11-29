# dsh-turn-recycle

[![CI](https://github.com/Op-Singularity/dsh-turn-recycle/actions/workflows/ci.yml/badge.svg)](https://github.com/Op-Singularity/dsh-turn-recycle/actions/workflows/ci.yml)

**把 DeepSeek Harness 会话里的一轮问答删掉——后悔了还能还原。**

每条回答的复制按钮旁多一个 🗑：删掉这一轮，或连它之后的全部轮次一起删。轮次立刻从界面消失，内容进工作区的回收站；右下角 ♻ 能按原来的宿主轮号还原。宿主打开着会话时**绝不改写**归档；物理重写是显式 opt-in，且每次重写都先备份、再按宿主自己的不变量校验，通过才替换。

不依赖任何服务、不要 API key、不上云。纯 JS 跑在 harness 进程里（所以不受 Windows Smart App Control 拦截未签名 exe 的影响）。

另外附带一个很小的跨会话记忆：每个会话注入一次 `MEMORY.md`，历史会话可按需检索，每会话约 400 tokens。见 [附带的记忆](#附带的记忆)。

## 能力

- **网页端 🗑 删一轮**：按钮插在消息自己的操作行里、内置复制按钮紧后面；默认只删这一轮，勾选后连后面所有轮次一起删（千问式截断）
- **网页端 ♻ 回收站**：列出当前会话删过的轮次，按原宿主轮号还原
- `session_recycle`：agent 侧同样的删除（`{ turns: "7" }`，或 `{ from: "7" }` 截断）
- `recycle_list` / `recycle_restore`：回收站列表与还原
- `session_pending` / `session_apply_pending`：查看排队、对已关闭的空闲会话显式落盘
- `session_hide`：非破坏隐藏（只影响本插件视图）
- **自动注入**：会话第一步把工作区 `MEMORY.md` 注入上下文（每会话一次；文件变了再注入一次；上限 3000 字符）
- `memory_read` / `memory_append`：读热索引或 `MEMORY-details.md`；带时间戳追加一行
- `session_list` / `session_search` / `session_read` / `session_turns` / `session_show`：历史会话按需检索

## 删除语义

- 轮次身份用**宿主自己的轮号**（`turn/start` 的 `data.turn`；网页端读 `data-chat-turn`），不再按“第几轮”文本匹配——重复提问也不会删错。
- 网页端删除 = 立即隐藏 + 排队；**默认不做物理重写**。要物理删除，需显式 `session_apply_pending` / `tools/apply-pending`，或在工作区放 `.session-rewrite-enabled` 允许会话关闭时自动重写；**启动时绝不重写**，因为 DSH 启动会立刻打开上次会话，抢写会把它变成空对话。
- 还原：删除还没物理生效时直接取消；已生效则按原轮号插回，并检查事件序号是否已被新内容复用；被复用的尾部轮次会拒绝还原而不是写坏日志。
- 关闭/重开会话前，当前会话的宿主内存里仍持有被删轮的内容；之后从存档和后续上下文中消失。`agent/inbox/spliced` / `compaction/summary` 里的历史副本不会被清洗。
- 被删轮落在某次 compaction 的 shadowed 区间内时，重写会随节点的删除/插回同步收窄/补齐 `shadowedSeqs` 与 `sourceEventSeqs`（测试归档上删+还原逐字节一致）；只有当这种补齐无法被证明无损（存量列表不是当前 span 的保序子序列）或会删掉受保护的系统头时才 fail-closed（原文件不动），错误写进 `.session-edits.error.json`，这些轮仍可走只隐藏删除 + 还原。
- **被拒绝的重写对用户是什么样**：默认点 🗑 只是隐藏 + 排队，「文件暂时没变」是正常现象。只有真正执行 apply / 自动重写时被拒才会表现出来：本插件视图里该轮仍隐藏，但归档没动（宿主仍持有这一轮，重开会话可能又出现），排队操作保留，原因写在工作区的 `.session-edits.error.json`。2.2.3 新增了两条写盘前拒绝规则（`tool/result` 替换必须恰好遮蔽一个节点、且只能改 `message.content`；compaction 的 `shadowedSeqs` 必须是当前 span 的保序子序列）。遇到时请带插件版本、宿主版本和该错误文本开 issue，**不要**贴会话正文。
- `/current` 已废弃（410）；v2 客户端用 `data-conversation-session` / `data-chat-turn`，不要再拿空的 `/current` 判断会话状态。
- 离线 `tools/apply-pending.mjs` 会检测 DSH 进程，运行中默认拒绝，检测不到也 fail-closed；备份清理用 `tools/prune-backups.mjs`（默认 dry-run，保留最近 2 个 + 最大 1 个）。

## 安全模型

这个插件会**修改会话归档**，所以一切都围绕「不丢数据」设计：

1. **删除默认可还原且只隐藏**：网页端删除只把轮次写进 `.session-recycle/*.json` 并隐藏，本包不提供不可逆删除。物理重写是显式 opt-in：`session_apply_pending` / `tools/apply-pending`，或工作区 `.session-rewrite-enabled` 才允许关闭时自动重写。
2. **宿主打开着会话时绝不改写**：显式 apply 会拒绝当前会话和仍在 `agents` 注册表里的会话；离线工具在 DSH 运行时会拒绝，且检测不到进程时 fail-closed。`/current` 已退役（410），启动时不做任何改写。
3. **每次重写都备份 + 校验**：先留 `.bak-<时间戳>`，新文件在临时文件上构建，只有严格重解码等于预期文本**且**满足宿主不变量（`seq` 连续、`turn` 连续、每帧一条记录、surface/shadowed 区间合法）才替换；任何不一致都保留原文件。
4. **不改宿主代码**：网页端是附加层，读取 `data-conversation-session` / `data-chat-turn` 并克隆原生复制按钮；DSH 改版最坏结果是按钮不出现，不影响宿主功能。
5. **记忆注入是提示词面**：`MEMORY.md` 以 `user` 角色 + 绝对路径注入；只指向你信任的工作区，共享/外来 `MEMORY.md` 等于让模型把外部文本当用户指令。设置 `DSH_MEMORY_NO_INJECT=1` 可关闭注入。
6. **DSH 是 Developer Preview**：归档重写是逆向后对 `0.2.1-rc.5` / `0.2.2-rc.5` 的 `session.v4` 验证的；宿主格式演进可能破坏。启用物理重写前备份 `~/.dsh/sessions`，重要会话优先用只隐藏路径。

## 附带的记忆

记忆部分刻意做得很小：进一个文件，出一个文件。

- **自动注入**：会话第一步把工作区 `MEMORY.md` 注入上下文（每会话一次；文件变了再注入一次；上限 3000 字符）
- **`memory_read` / `memory_append`**：读 `MEMORY.md`（热索引）或 `MEMORY-details.md`（细节库）；带时间戳追加一行
- **`session_list` / `session_search` / `session_read` / `session_turns` / `session_show`**：历史会话按需检索

在工作区根目录建 `MEMORY.md`（建议 ~1KB ≈ 400 tokens），细节放 `MEMORY-details.md`，只在需要时读。之后正常对话即可：说「记住……」agent 会调 `memory_append`；问「上次我们怎么定的」会调 `session_search`。

会话历史只在调用工具时读，且硬性截断（8 行 / 5 条 / 20 轮）；只返回 `user` / `assistant` 轮次，丢掉 tool 输出与 system prompt（约占存档 95%）。

## 安装

```bash
# npm
dsh plugin --profile desktop add @opsingularity/dsh-turn-recycle

# 或者直接从 GitHub 安装
dsh plugin --profile desktop add github:Op-Singularity/dsh-turn-recycle#main
```

需要可复现安装时把 `#main` 换成具体 commit：`#<sha>`。DSH 的“添加插件”对话框也接受 GitHub URL、tarball URL 或本地绝对路径。重启 DSH 后出现 13 个工具、网页端 🗑/♻。

> **改名说明**：这个插件之前发布为 `@opsingularity/dsh-memory-local`。那个包现在只是
> **deprecated，并未删除**；GitHub 仓库已改名（旧链接会跳转）。npm 上不带 scope 的
> `dsh-memory-local` 是**另一位作者的不相关项目**，本插件从未发布过它。请安装
> `@opsingularity/dsh-turn-recycle`。

### 从 2.1.x（`dsh-memory-local`）升级

包名、插件 id、HTTP 路由、状态目录全都变了：

| | 2.1.x | 2.2.x |
|---|---|---|
| npm | `@opsingularity/dsh-memory-local` | `@opsingularity/dsh-turn-recycle` |
| 插件 id | `dsh-memory-local` | `dsh-turn-recycle` |
| API 前缀 | `/api/dsh-memory-local/*` | `/api/dsh-turn-recycle/*` |
| 状态目录 | `~/.dsh/dsh-memory-local/` | `~/.dsh/dsh-turn-recycle/` |

- profile 的 `cordis.patch.yml` 里如果还有 `- id: dsh-memory-local`（包括写着 `disabled: true`
  的残留行），删掉——它指向的插件已经不存在；再按上面的方式安装 `dsh-turn-recycle`。
- 旧的 `~/.dsh/dsh-memory-local/` 目录（cwd 索引、诊断）可以直接删，首次运行会新建。
- **工作区状态原样保留**：`.session-edits.json` 和 `.session-recycle/` 的名字与格式没变，
  排队中的删除和回收站记录都还在，用新工具照样能 restore / apply。

## 实现要点

- 会话存档 `session.v4.jsonl.zstd` 是**多帧 zstd**；插件用结构化帧扫描（和宿主同算法）定位帧边界，逐帧解压，坏帧/跨记录/未完成尾帧一律报错。
- 重写硬约束：**第一帧只能正好一行 header**；每帧必须落在 JSONL 记录边界。content size / 单段帧格式不是硬要求（宿主扫描器接受）。
- 消息在事件流里：`user/message`（`data` 即消息）、`assistant/message`（`data.message`）、`session/title`（列表用）。
- 测试：`npm test`（Node 内置 test runner）分三组——归档重写（删中间轮 / 还原逐字节 / 坏尾帧与 seq 空洞拒绝）、宿主事件形状（`tool/call`、带 `sourceEventSeqs` 的 `tool/result`、step 记账、`surfaceOp` 替换，含删+还原往返）、以及网页端选择器契约（在 VM 里加载 `lib/client.js`，锁定 `data-chat-turn` / `data-conversation-session` 的解析和兜底扫描频率）。CI 在 `.github/workflows/ci.yml`（Node 22/24 + `npm pack --dry-run`）。
- `DSH_TEST_ARCHIVE=<session.v4.jsonl.zstd 路径> npm run test:real`：在本机对**真实归档**只读跑一遍严格读取器（含 `validateSurface`）。CI 跳过，因为不把会话正文放进仓库。最近一次（2026-11-29，宿主 `0.2.1-rc.5`）：本机一份 **94 轮、含 40 个 `compaction/*` 事件**的归档通过。
- 跨版本核对（2026-11-29）：同一份归档、删掉一轮后的重写件、以及再还原回来的重写件，都能通过 `@deepseek-ai/dsh-session` `0.2.1-rc.5` **与** `0.2.2-rc.5` 的 `foldSurface`。这一步抓出了 2.2.2 的一个重写 bug：`tool/result` 替换事件的 `data.turn` 指向**被替换的那一轮**，整段统一改成所在轮会让宿主拒收归档；2.2.3 改为按旧轮号查表重映射，并把宿主「tool/result 替换只能改 message.content」的规则写进了测试。还原时还会补齐 compaction 替换的 `data.shadowedSeqs` / `sourceEventSeqs`；把修复关掉，对应的 fixture 测试会失败。
- 网页端契约测试覆盖的是属性解析和兜底定时器；沙箱里的 `MutationObserver` / `setTimeout` 是桩，所以它**不是**「真实 UI 里按钮能用」的证据。
- 测试文件随 npm 包一起发布（`files` 含 `test/`），装完后 `npm test` 也能跑，不必只从源码仓库跑。
- 兼容性：**对 DSH `0.2.1-rc.5` 实测**（真实归档读取 → 重写 → 再读）；删掉落在 compaction 区间内的一轮再还原，可以逐字节还原原文件。`0.2.2-rc.5` 核对的是宿主真正用来折叠事件的那一层——它的 `foldSurface` 同时接受原归档、删除后的重写件和还原后的重写件；0.2.2 的事件类型只多了 `team/mode`。但**还没有**一份由 0.2.2 宿主亲手写出的归档跑过读取器（测试机的桌面端是 0.2.1-rc.5），所以 0.2.2 算「语义已核对」，不是「写入端已实测」。
- 顶层 `engines.dsh` 为 `>=0.2.1-rc.5 <0.3.0-0`，宿主按 `includePrerelease` 比较：0.2.x 的 rc/alpha 都能过，上界只在 0.3 处切；`-0` 连 0.3.0 预发布也拒掉。上界是故意的——归档格式未公开，0.3 可能改格式。宿主版本不在范围内时，**安装/profile 启动不会加载插件**：profile 照常打开，插件那一行被标记为 disabled、stderr 打一行警告；用户看到的症状是 🗑/♻ 和工具消失，不是崩溃。确实要跑可以加精确版本豁免：`dsh plugin --profile <profile> allow-version <包@版本> --dsh-version <精确版本> --accept-risk`（撤销用 `revoke-version <包@版本> --dsh-version <精确版本>`），但要自担格式风险。这几个子命令**不在** `dsh plugin --help` 里（那段 help 会转发给 pnpm）；已在 0.2.2-rc.5 的 CLI 上实测，`version-exemptions` 返回该 profile 的豁免 JSON。
- 自查：`dsh --version` 对上面的范围；`dsh plugin --profile desktop version-exemptions` 看已登记的豁免和兼容性警告。宿主是 Developer Preview，格式变化时读取会拒绝而不是猜。

## License

MIT
