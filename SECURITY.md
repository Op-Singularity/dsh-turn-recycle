# Security & data handling

This plugin reads and rewrites DeepSeek Harness session archives on your own machine. There is no network access, no telemetry, no account, and no API key.

## What it reads

- `<workspace>/MEMORY.md` and `<workspace>/MEMORY-details.md` (your own notes; injected into the session).
- `~/.dsh/sessions/**/session.v4.jsonl.zstd` — the Host's session archives, read-only for listing/search, and rewritten only for a delete you requested.
- `<workspace>/.session-edits.json` (the pending queue) and `<workspace>/.session-recycle/*.json` (the recycle bin).
- `~/.dsh/dsh-memory-local/*` — a small per-session workspace index and this plugin's diagnostics log.

## What it writes

- `MEMORY.md` / `MEMORY-details.md` when you ask it to remember something.
- `.session-edits.json`, `.session-recycle/*.json` when you delete a turn.
- A session archive, only after you delete a turn **and** the session is closed (or DSH has exited). Every rewrite first copies the file to `session.v4.jsonl.zstd.bak-<ts>` and is verified against the Host's own invariants before it replaces the original.

## Destructive operations

There is exactly one: turning a deleted turn's queue entry into a real archive rewrite. It is refused unless all hold — the session is not open in the Host (agents registry), it is not the live session, and `tools/apply-pending.mjs` confirms DSH is not running. That last check **fails closed**: if the process cannot be inspected, the tool refuses and asks for `--force`.

## Reporting

Open an issue with: what you ran, the plugin version, and the relevant lines from `~/.dsh/dsh-memory-local/*.json` (they contain session ids and turn numbers — scrub anything you consider private).
