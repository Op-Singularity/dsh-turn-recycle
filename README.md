# dsh-memory-local

Cross-conversation memory for [DeepSeek Harness](https://github.com/deepseek-ai/dsh). Every new session starts already knowing what the last one settled — and the history is searchable, not dumped.

No service. No API key. No cloud. Plain JS inside the harness process (so it is not affected by Windows Smart App Control, which blocks unsigned helper binaries).

## What it does

| | |
|---|---|
| Auto-inject | At the first step of every session, injects `MEMORY.md` from the workspace (once per session, and again only if the file changed). Capped at 3000 chars. |
| `memory_read` | Read `MEMORY.md` (hot index) or `MEMORY-details.md` (long-form notes). |
| `memory_append` | Append a timestamped line to either file. |
| `session_list` | List past sessions (id, last activity, size, title) — new first. |
| `session_search` | Full-text search across all past sessions, max 5 hits with snippets. |
| `session_read` | Read the last N turns of one session (skips hidden turns). |
| `session_turns` | List a session's Q&A turns: index, time, first line of the user message and of the reply, hidden flag. |
| `session_show` | Expand specific turns (`3` / `2,5` / `4-7`), 600 chars each. |
| `session_hide` | Non-destructively hide turns — affects only this plugin's views; the archive is untouched. |

## Why it saves tokens

- The injected file is a **hot index**, not an archive: keep `MEMORY.md` around 1 KB (~400 tokens) and move detail into `MEMORY-details.md`, which is only read on demand.
- Session history is read from the harness's own archive (`~/.dsh/sessions/**/session.v4.jsonl.zstd`) **on request**, with hard caps: 8 rows / 5 hits / 20 turns, snippets truncated.
- Only `user` / `assistant` turns are returned; tool output and system prompts (≈95% of a stored session) are dropped.

A naively written memory plugin injects everything every turn. This one pays ~400 tokens per session and nothing else until you ask.

## Install

```bash
dsh plugin --profile desktop add dsh-memory-local
```

Then restart the harness. Tools appear as `memory_read`, `memory_append`, `session_list`, `session_search`, `session_read`.

## Usage

Create `MEMORY.md` in the workspace root — that file is what gets injected. Typically:

```markdown
# MEMORY.md — hot index
## Environment
- ...
## Active projects
- ...
## Todo
- ...
> Details live in MEMORY-details.md
```

Then just talk. Say "remember: ..." and the agent calls `memory_append`; say "what did we decide last time?" and it calls `session_search`.

## In-chat delete (Web UI, Qwen-style)

The plugin appends a `🗑` button **into the message's own action row, immediately after the native copy button**.

It does **not** guess by message text. DSH already renders, on every flow item, `data-chat-turn` (the Host's own turn number), and `data-conversation-session` on the conversation root. The button reads those two attributes:

- the right session, even after switching conversations;
- the right turn, even when two questions have identical text;
- no dependency on `/current`, no global "latest session" guess.

`🗑` opens a confirm dialog with an optional checkbox:

- default — delete just this Q&A;
- checked — also delete every later turn (truncate, like 千问). The server expands "later" from the archive, not only from what the DOM has loaded.

**What happens now**: the turn leaves the view immediately and the content goes to `.session-recycle/`. The physical archive is **not** rewritten while the Host is using it. It is applied when the session is disposed (closed / the app quits) or by an explicit `session_apply_pending` from another conversation. It is **never** applied at DSH startup: the Host auto-opens the last conversation immediately, and a startup rewrite races with it — that was the v2.0.0 incident where the conversation reopened empty.

Until the session is closed/reopened, DSH's own model context for that open session still contains the deleted turn. New sessions never see it; after closing/reopening the session it is gone from context too.

## Restore

The ♻ button at the bottom-right lists the recycle records for the current session. Restore:

- if the physical delete has not run yet, the queued delete is simply cancelled and the record is removed;
- otherwise a restore is queued and inserted at the original Host turn number when the session is disposed. Event sequence numbers are checked for reuse first; a tail turn whose numbers were reused by new content is refused rather than corrupting the log.

## Safety model

This plugin **edits session archives**, so it is built around not losing data:

1. **Deleting is restorable by default.** A UI delete records the turn into `.session-recycle/*.json` and hides it; this package ships no irreversible delete tool.
2. **Nothing is rewritten while the Host has the conversation open.** The archive is rewritten only after the session is disposed, or by the offline tool once DSH has fully exited. `/current` is retired (410) and nothing writes on startup — DSH reopens the last session immediately, and racing it turns the conversation into an empty shell.
3. **Every rewrite is backed up and verified.** A `.bak-<ts>` copy is made; the new file is built in a temp file and swapped in only after a strict re-decode matches the expected text *and* the Host's own invariants (contiguous `seq`, contiguous `turn`, one record per zstd frame, legal shadowed spans). Any mismatch leaves the original untouched.
4. **No Host code is patched.** The web UI layer is additive: it reads `data-conversation-session` / `data-chat-turn` and clones the native copy button. If DSH changes its DOM the worst case is that the button does not appear — the Host keeps working.

## Deleting a single Q&A (tools)

`session_turns` lists Host turn numbers (the same numbers the UI shows), then:

```
session_recycle({ session: "session-…", turns: "7" })   # just turn 7
session_recycle({ session: "session-…", from: "7" })    # turn 7 and everything after it
```

`session_pending` shows the queue, `session_apply_pending` flushes one closed session, and `recycle_list` / `recycle_restore` bring a turn back at its original number.

Rewriting keeps the original file untouched until a strict re-decode of the temp file equals the expected text **and** the turn-number sequence exactly; only then is it swapped in, with a `.bak-<ts>` copy. The archive is re-framed one zstd frame per turn.

What deletion cannot remove: copies of the text that later events already captured — `agent/inbox/spliced` context snapshots, `compaction/summary` condensations, and quotes inside later user messages. The turn itself is gone; the echoes stay.

## Notes / limits

- The archive reader decodes **multi-frame zstd** with the host's structural frame scanner (not a magic-byte split); the first frame must be exactly the header, every frame must end on a record, and `seq` / `turn` must be contiguous.
- `session_search` reads sessions newest-first and stops at the hit cap, but it must decompress each scanned session — a large history costs a second or two.
- Injection is per session id, keyed on `size:mtimeMs`, so editing `MEMORY.md` mid-session re-injects once.
- **`/api/dsh-memory-local/current` is retired** (HTTP 410). The v2 client does not call it; it reads `data-conversation-session` / `data-chat-turn` from the Host's DOM. Do not use an empty `/current` as a diagnostic for "no current session".
- `tools/apply-pending.mjs` refuses to run while `DeepSeek Harness.exe` is running; quit DSH first. `tools/prune-backups.mjs` keeps the newest two backups plus the largest one per session and is dry-run by default (`--apply` to delete).

## License

MIT
