---
name: codex-bridge
description: Delegate heavy multi-file implementation, debugging, architecture analysis, and code review to the local OpenAI Codex CLI via the codex-bridge MCP server to save Antigravity tokens. Use when setting up/checking Codex connectivity, offloading large refactors or test loops, resuming Codex sessions, or reviewing diffs with Codex.
---

# Codex Bridge Delegation Guide

Use the `codex-bridge` MCP tools to route heavy work through the local Codex CLI while keeping Antigravity's context window small. Full Codex JSONL transcripts are persisted to disk; only compact structured summaries are returned.

## Tools

| Tool | Sandbox / Scope | Best For |
| :--- | :--- | :--- |
| `codex_doctor` | Read-only check | First-run discovery, CLI version, config presence, optional live `probe: true` |
| `codex_analyze` | `read-only` | Deep multi-file research, architecture overview, root-cause tracing (Planner-safe) |
| `codex_run` | `workspace-write` (default) or `read-only` | Multi-file edits, refactoring, test writing, build-test-fix loops |
| `codex_resume` | Existing session | Follow-up tweaks or fixes using `session_id` (or `"last"`) without repeating context |
| `codex_review` | Git review | Reviewing uncommitted changes, a `--base` branch diff, or a `--commit` SHA |
| `codex_read_log` | Plugin log dir only | Inspecting tailed/filtered slices of a saved run log after a failure |

## Prompt Templates

### `codex_run` (Implementation / Refactor / Debug Loop)
Keep the prompt self-contained and tell Codex to return a concise final summary:
```text
Goal: <one-sentence outcome>
Scope: <directories/files to edit; what NOT to touch>
Requirements:
- <concrete requirement 1>
- <concrete requirement 2>
Verification:
- Run `<exact test/build command>` and fix any failures caused by your changes.
Final response: Summarize changes made, files edited, and verification output in <=10 bullets.
```

### `codex_analyze` (Read-Only Investigation)
```text
Question: <specific question or bug symptom>
Focus: <areas/entrypoints to inspect>
Final response: Return key findings with exact file paths, root cause/architecture summary, and recommended next steps in <=12 bullets. Do not modify files.
```

### `codex_resume` (Follow-Up)
```text
<specific follow-up change or fix request>. Re-run `<verification command>` and reply with a brief bullet summary.
```

## Key Parameters

- `cwd`: Absolute path to the target repository or directory (defaults to server cwd). Always pass the workspace root explicitly when working inside a project.
- `model` / `profile`: Optional Codex overrides passed as `-m` / `-p` when a task needs a specific model or profile from `~/.codex/config.toml`.
- `timeoutSec`: Defaults to `300` for `codex_run`/`codex_resume`, `180` for `codex_analyze`/`codex_review` (clamped `10..1800`).
- `maxOutputChars`: Caps the returned `summary` length (default `6000`, clamped `500..24000`).
- `ephemeral`: Set `true` for one-off `codex_analyze` calls that do not need session persistence.

## Troubleshooting

- **CLI not found**: Set `CODEX_BIN` env var or install with `npm i -g @openai/codex`.
- **Auth / `Not logged in`**: `codex login status` may report `Not logged in` even when using a custom provider in `~/.codex/config.toml` or `OPENAI_API_KEY`. Run `codex_doctor` with `probe: true` to test real execution.
- **Large failures**: Inspect `error_tail` first; only call `codex_read_log` with `filter: "errors"` or `"commands"` and a small `tailLines` (e.g. `40`) if needed.
- **Portability**: Copy the entire `codex-bridge/` directory into `~/.gemini/config/plugins/codex-bridge/` (global) or `<repo>/.agents/plugins/codex-bridge/` (project-scoped) on any machine with Node.js >= 18 and Codex CLI installed. No `npm install` required.
