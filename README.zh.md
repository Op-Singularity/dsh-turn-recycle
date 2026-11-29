# dsh-memory-local

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的**跨对话记忆**：每个新会话开局就知道上次谈成了什么，历史还能按需检索——而不是把整份记录一股脑塞进上下文。

不依赖任何服务、不要 API key、不上云。纯 JS 跑在 harness 进程里（所以不受 Windows Smart App Control 拦截未签名 exe 的影响）。

## 能力

- **自动注入**：会话第一步把工作区的 `MEMORY.md` 注入上下文（每会话一次；文件变了再注入一次；上限 3000 字符）
- `memory_read`：读 `MEMORY.md`（热索引）或 `MEMORY-details.md`（细节库）
- `memory_append`：带时间戳追加一行
- `session_list` / `session_read` / `session_search` / `session_turns` / `session_show`：历史会话按需检索
- `session_hide`：非破坏隐藏
- `session_recycle` / `recycle_list` / `recycle_restore` / `session_pending` / `session_apply_pending`：单轮删除（**可还原**；本包不含不可逆删除；物理重写需显式 apply 或 `.session-rewrite-enabled`）
- 网页端：每条回答的复制按钮旁多一个 🗑；右下角 ♻ 回收站

## 删除语义（v2）

- 轮次身份用**宿主自己的轮号**（`turn/start` 的 `data.turn`；网页端读 `data-chat-turn`），不再按“第几轮”文本匹配。
- 网页端删除 = 立即隐藏 + 排队；**默认不做物理重写**。要物理删除，需显式 `session_apply_pending` / `tools/apply-pending`，或在工作区放 `.session-rewrite-enabled` 允许会话关闭时自动重写；**启动时绝不重写**，因为 DSH 启动会立刻打开上次会话，抢写会把它变成空对话。
- 还原：删除还没物理生效时直接取消；已生效则按原轮号插回，并检查事件序号是否已被新内容复用。
- 关闭/重开会话前，当前会话的宿主内存里仍持有被删轮的内容；之后从存档和后续上下文中消失。`agent/inbox/spliced` / `compaction/summary` 里的历史副本不会被清洗。
- `/current` 已废弃（410）；v2 客户端用 `data-conversation-session` / `data-chat-turn`，不要再拿空的 `/current` 判断会话状态。
- 离线 `tools/apply-pending.mjs` 会检测 DSH 进程，运行中默认拒绝；备份清理用 `tools/prune-backups.mjs`（默认 dry-run，保留最近 2 个 + 最大 1 个）。

## 安全模型

这个插件会**修改会话归档**，所以一切都围绕「不丢数据」设计：

1. **删除默认可还原且只隐藏**：网页端删除只把轮次写进 `.session-recycle/*.json` 并隐藏，本包不提供不可逆删除。物理重写是显式 opt-in：`session_apply_pending` / `tools/apply-pending`，或工作区 `.session-rewrite-enabled` 才允许关闭时自动重写。
2. **宿主打开着会话时绝不改写**：显式 apply 会拒绝当前会话和仍在 `agents` 注册表里的会话；离线工具在 DSH 运行时会拒绝，且检测不到进程时 fail-closed。`/current` 已退役（410），启动时不做任何改写。
3. **每次重写都备份 + 校验**：先留 `.bak-<时间戳>`，新文件在临时文件上构建，只有严格重解码等于预期文本**且**满足宿主不变量（`seq` 连续、`turn` 连续、每帧一条记录、surface/shadowed 区间合法）才替换；任何不一致都保留原文件。
4. **不改宿主代码**：网页端是附加层，读取 `data-conversation-session` / `data-chat-turn` 并克隆原生复制按钮；DSH 改版最坏结果是按钮不出现，不影响宿主功能。
5. **记忆注入是提示词面**：`MEMORY.md` 以 `user` 角色 + 绝对路径注入；只指向你信任的工作区，共享/外来 `MEMORY.md` 等于让模型把外部文本当用户指令。设置 `DSH_MEMORY_NO_INJECT=1` 可关闭注入。
6. **DSH 是 Developer Preview**：归档重写是逆向并只对 `0.2.1-rc.5` / `session.v4` 验证；宿主格式演进可能破坏。启用物理重写前备份 `~/.dsh/sessions`，重要会话优先用只隐藏路径。

## 为什么省 token

- 注入的是**热索引**（建议 ~1KB ≈ 400 tokens），细节放 `MEMORY-details.md`，只在需要时读
- 会话历史只在调用工具时读，且硬性截断（8 行 / 5 条 / 20 轮）
- 只返回 `user` / `assistant` 轮次，丢掉 tool 输出与 system prompt（约占存档 95%）

## 安装

> **不要安装 npm 上的 `dsh-memory-local`**：npm 同名包是另一个作者（`lishuangxi`）的项目。本插件发布名是 `op-singularity-dsh-memory-local`。

```bash
# npm（发布后）
dsh plugin --profile desktop add op-singularity-dsh-memory-local

# 或者直接从 GitHub 安装
dsh plugin --profile desktop add github:Op-Singularity/dsh-memory-local#main
```

需要可复现安装时把 `#main` 换成具体 commit：`#<sha>`。DSH 的“添加插件”对话框也接受 GitHub URL、tarball URL 或本地绝对路径。重启 DSH 后出现 13 个工具、网页端 🗑/♻。

## 实现要点

- 会话存档 `session.v4.jsonl.zstd` 是**多帧 zstd**；插件用结构化帧扫描（和宿主同算法）定位帧边界，逐帧解压，坏帧/跨记录/未完成尾帧一律报错。
- 重写硬约束：**第一帧只能正好一行 header**；每帧必须落在 JSONL 记录边界。content size / 单段帧格式不是硬要求（宿主扫描器接受）。
- 消息在事件流里：`user/message`（`data` 即消息）、`assistant/message`（`data.message`）、`session/title`（列表用）。
- 测试：`npm test`（Node 内置 test runner，删中间轮 / 还原逐字节 / 坏尾帧拒绝）；CI 在 `.github/workflows/ci.yml`（Node 22/24 + `npm pack --dry-run`）。
- 兼容性：仅对 DSH `0.2.1-rc.5` / `session.v4` 验证；宿主是 Developer Preview，格式变化时读取会拒绝而不是猜。

## License

MIT
