# Codex Bridge Routing Rules

When `codex-bridge` MCP tools (`codex_doctor`, `codex_analyze`, `codex_run`, `codex_resume`, `codex_review`, `codex_read_log`) are available, use them to offload heavy multi-file work to the local OpenAI Codex CLI and keep Antigravity context compact.

## First-Run Auto-Connect

- Before the first delegated Codex call in a conversation (or if a call fails), run `codex_doctor` once (set `probe: false` for fast check, `probe: true` if auth/connectivity is uncertain).
- If Codex CLI is missing or misconfigured, report the `reason`/`guidance` concisely and continue locally without retrying in a loop.

## When NOT to Offload

- Trivial 1-2 file edits, single-file reads, quick symbol lookups, or direct Q&A: handle directly in Antigravity to avoid subprocess overhead.

## Orchestrator Planner (Read-Only)

- Use `codex_analyze` when deep exploration across >5 unfamiliar files or complex root-cause tracing would bloat planning context.
- In execution plans, explicitly designate heavy multi-file implementation, refactoring, test suite authoring, or iterative build-test-fix loops for the Executor to delegate via `codex_run`.

## Orchestrator Executor

- Delegate multi-file edits, large refactors, test authoring, and iterative debug-fix loops to `codex_run` with a crisp task brief: goal, scope/constraints, and exact verification commands.
- Use `codex_resume` with the returned `session_id` for follow-up fixes or refinements instead of re-sending full background context.
- Use `codex_review` for an independent review of uncommitted changes, a branch diff, or a commit before finishing significant changes.
- Rely on the compact `summary`, `changed_files`, and `diff_stat` returned by Codex instead of re-reading every edited file. Spot-check only key files or diffs when needed.
- Call `codex_read_log` only when a Codex run fails and `error_tail` is insufficient to diagnose the failure.
