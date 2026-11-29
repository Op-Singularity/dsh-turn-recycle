# Security & data handling

This plugin reads and rewrites DeepSeek Harness session archives on your own machine. There is no network access, no telemetry, no account, and no API key.

## What it reads

- `<workspace>/MEMORY.md` and `<workspace>/MEMORY-details.md` (your own notes; injected into the session).
- `~/.dsh/sessions/**/session.v4.jsonl.zstd` — the Host's session archives, read-only for listing/search, and rewritten only for a delete you requested.
- `<workspace>/.session-edits.json` (the pending queue) and `<workspace>/.session-recycle/*.json` (the recycle bin).
- `~/.dsh/dsh-turn-recycle/*` — a small per-session workspace index and this plugin's diagnostics log.

## What it writes

- `MEMORY.md` / `MEMORY-details.md` when you ask it to remember something.
- `.session-edits.json`, `.session-recycle/*.json` when you delete a turn.
- A session archive, only after you delete a turn **and** the session is closed (or DSH has exited). Every rewrite first copies the file to `session.v4.jsonl.zstd.bak-<ts>` and is verified against the Host's own invariants before it replaces the original.

## Prompt-injection surface

`MEMORY.md` is injected at the first step as a **user-role** message, together with its absolute path. Anything in that file is therefore treated by the model as user instructions. Only point a workspace at notes you trust; a shared or third-party `MEMORY.md` can carry prompt injection. Set `DSH_MEMORY_NO_INJECT=1` to disable injection entirely.

## Destructive operations

There is exactly one: turning a deleted turn's queue entry into a real archive rewrite. It is **off by default**: a UI delete only hides the turn and writes a restorable recycle record. A rewrite happens only when you explicitly run `session_apply_pending` / `tools/apply-pending`, or when you opt in by creating `.session-rewrite-enabled` in the workspace (or setting `DSH_MEMORY_AUTO_REWRITE=1`) and the session is disposed.

Every automatic/explicit rewrite is refused unless the session is not open in the Host (`agents` registry) and is not the live session; the offline tool additionally refuses while `DeepSeek Harness.exe` is running and **fails closed** when it cannot inspect the process (asks for `--force`).

DSH is a Developer Preview and the archive format is reverse-engineered for `session.v4` (tested on `0.2.1-rc.5`; for `0.2.2-rc.5`, its own `dsh-session` fold code accepts the original archive and rewritten copies after both a delete and a restore, but no 0.2.2-written archive has been exercised yet). The plugin refuses Host versions outside `>=0.2.1-rc.5 <0.3.0-0` via top-level `engines.dsh`. Back up `~/.dsh/sessions` before enabling physical rewrite; use the hide-only path for important sessions.

## Reporting

Open an issue with: what you ran, the plugin version, and the relevant lines from `~/.dsh/dsh-turn-recycle/*.json` (they contain session ids and turn numbers — scrub anything you consider private).
