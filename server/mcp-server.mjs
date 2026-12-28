#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server for the `codex-bridge` Antigravity plugin.
 *
 * Exposes local OpenAI Codex CLI workflows to Antigravity and Orchestrator
 * (Planner + Executor) with full JSONL logs persisted to disk and compact
 * structured summaries returned to keep Antigravity context usage low.
 */
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { executeCodex, readSavedLog, runDoctor } from './codex-runner.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const SERVER_VERSION = '1.0.0'

// Keep stdout strictly reserved for JSON-RPC 2.0 lines.
const logErr = (...args) => {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
  process.stderr.write(`[codex-bridge-mcp] ${line}\n`)
}
console.log = logErr
console.info = logErr
console.warn = logErr
console.debug = () => {}

const TOOLS = [
  {
    name: 'codex_doctor',
    description:
      'Check local OpenAI Codex CLI availability, resolved executable path, version, config presence, and login status. Set probe=true to run a minimal read-only live connectivity check.',
    inputSchema: {
      type: 'object',
      properties: {
        probe: {
          type: 'boolean',
          description: 'Run a quick read-only `codex exec` ping ("Reply with exactly: OK") to verify real execution.'
        },
        model: {
          type: 'string',
          description: 'Optional model override for the live probe.'
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory for the live probe (defaults to OS temp dir).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'codex_analyze',
    description:
      'Run a read-only Codex investigation (architecture exploration, root-cause tracing, multi-file analysis). Safe for Orchestrator Planner. Full transcript is logged to disk; returns a compact summary and session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'Clear investigation prompt. Ask Codex for a concise bullet summary with file paths.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target project directory.'
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (-m).'
        },
        profile: {
          type: 'string',
          description: 'Optional Codex config profile override (-p).'
        },
        ephemeral: {
          type: 'boolean',
          description: 'If true, run without persisting the Codex session to disk.'
        },
        timeout_sec: {
          type: 'number',
          description: 'Timeout in seconds (default 180, range 10-1800).'
        },
        max_output_chars: {
          type: 'number',
          description: 'Max characters in returned summary (default 6000, range 500-24000).'
        }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_run',
    description:
      'Delegate a heavy coding, refactoring, test-authoring, or iterative build-test-fix task to local Codex CLI (workspace-write sandbox by default). Full logs stay on disk; returns compact summary, changed_files, diff_stat, and session_id.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Self-contained task brief: goal, scope/constraints, exact verification commands, and request for a concise summary.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target project directory.'
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'read-only'],
          description: 'Sandbox mode (default "workspace-write").'
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (-m).'
        },
        profile: {
          type: 'string',
          description: 'Optional Codex config profile override (-p).'
        },
        add_dirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra writable directories passed via --add-dir.'
        },
        ephemeral: {
          type: 'boolean',
          description: 'If true, run without persisting the Codex session.'
        },
        timeout_sec: {
          type: 'number',
          description: 'Timeout in seconds (default 300, range 10-1800).'
        },
        max_output_chars: {
          type: 'number',
          description: 'Max characters in returned summary (default 6000, range 500-24000).'
        }
      },
      required: ['task'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_resume',
    description:
      'Continue an existing Codex session by session_id (or "last") with a follow-up instruction, avoiding re-sending full background context.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'Previous Codex session UUID, or "last" to resume the most recent session.'
        },
        instruction: {
          type: 'string',
          description: 'Follow-up instruction or refinement for Codex.'
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the working directory for the resumed session.'
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (-m).'
        },
        timeout_sec: {
          type: 'number',
          description: 'Timeout in seconds (default 300, range 10-1800).'
        },
        max_output_chars: {
          type: 'number',
          description: 'Max characters in returned summary (default 6000, range 500-24000).'
        }
      },
      required: ['session_id', 'instruction'],
      additionalProperties: false
    }
  },
  {
    name: 'codex_review',
    description:
      'Run `codex exec review` against uncommitted changes, a base branch diff, or a specific commit SHA and return a compact review summary. When custom `instructions` are supplied, scope flags are folded into the prompt because `codex exec review` forbids combining them.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Absolute path to the target Git repository.'
        },
        base_branch: {
          type: 'string',
          description: 'Optional base branch name to diff against (--base).'
        },
        commit_sha: {
          type: 'string',
          description: 'Optional commit SHA to review (--commit).'
        },
        instructions: {
          type: 'string',
          description: 'Optional custom review focus instructions.'
        },
        model: {
          type: 'string',
          description: 'Optional Codex model override (-m).'
        },
        timeout_sec: {
          type: 'number',
          description: 'Timeout in seconds (default 180, range 10-1800).'
        },
        max_output_chars: {
          type: 'number',
          description: 'Max characters in returned summary (default 6000, range 500-24000).'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'codex_read_log',
    description:
      'Read a filtered, tailed slice of a saved Codex run log file inside the codex-bridge logs directory (use only after a failure when error_tail is insufficient).',
    inputSchema: {
      type: 'object',
      properties: {
        log_path: {
          type: 'string',
          description: 'Absolute log_path returned by a Codex tool, or filename inside the plugin logs directory.'
        },
        tail_lines: {
          type: 'number',
          description: 'Number of trailing matching lines to return (default 80, range 1-300).'
        },
        filter: {
          type: 'string',
          enum: ['all', 'errors', 'commands', 'messages'],
          description: 'Event filter (default "all").'
        }
      },
      required: ['log_path'],
      additionalProperties: false
    }
  }
]

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

function sendResult(id, result) {
  sendJson({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: '2.0', id, error: { code, message } })
}

function textResult(data, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
  }
}

async function handleToolCall(name, args = {}) {
  try {
    switch (name) {
      case 'codex_doctor': {
        const res = await runDoctor({
          probe: Boolean(args.probe),
          model: args.model,
          cwd: args.cwd,
          pluginRoot: PLUGIN_ROOT
        })
        const failed = !res.found || (args.probe && res.probe_ok === false)
        return textResult(res, failed)
      }
      case 'codex_analyze': {
        const res = await executeCodex({
          mode: 'analyze',
          prompt: args.question,
          cwd: args.cwd,
          model: args.model,
          profile: args.profile,
          ephemeral: Boolean(args.ephemeral),
          timeoutSec: args.timeout_sec,
          maxOutputChars: args.max_output_chars,
          pluginRoot: PLUGIN_ROOT
        })
        return textResult(res, !res.ok)
      }
      case 'codex_run': {
        const res = await executeCodex({
          mode: 'run',
          prompt: args.task,
          cwd: args.cwd,
          sandbox: args.sandbox,
          model: args.model,
          profile: args.profile,
          addDirs: args.add_dirs,
          ephemeral: Boolean(args.ephemeral),
          timeoutSec: args.timeout_sec,
          maxOutputChars: args.max_output_chars,
          pluginRoot: PLUGIN_ROOT
        })
        return textResult(res, !res.ok)
      }
      case 'codex_resume': {
        const res = await executeCodex({
          mode: 'resume',
          sessionId: args.session_id,
          prompt: args.instruction,
          cwd: args.cwd,
          model: args.model,
          timeoutSec: args.timeout_sec,
          maxOutputChars: args.max_output_chars,
          pluginRoot: PLUGIN_ROOT
        })
        return textResult(res, !res.ok)
      }
      case 'codex_review': {
        const res = await executeCodex({
          mode: 'review',
          prompt: args.instructions,
          cwd: args.cwd,
          baseBranch: args.base_branch,
          commitSha: args.commit_sha,
          model: args.model,
          timeoutSec: args.timeout_sec,
          maxOutputChars: args.max_output_chars,
          pluginRoot: PLUGIN_ROOT
        })
        return textResult(res, !res.ok)
      }
      case 'codex_read_log': {
        const res = await readSavedLog({
          logPath: args.log_path,
          tailLines: args.tail_lines,
          filter: args.filter,
          pluginRoot: PLUGIN_ROOT
        })
        return textResult(res, false)
      }
      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${name}` }]
        }
    }
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Error in ${name}: ${String(err?.message ?? err)}` }]
    }
  }
}

async function handleRequest(msg) {
  const { id, method, params } = msg
  if (id === undefined || id === null) {
    return
  }

  try {
    switch (method) {
      case 'initialize': {
        const clientVersion = params?.protocolVersion || '2025-03-26'
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: 'codex-bridge',
            version: SERVER_VERSION
          }
        })
        return
      }
      case 'ping':
        sendResult(id, {})
        return
      case 'tools/list':
        sendResult(id, { tools: TOOLS })
        return
      case 'tools/call': {
        const result = await handleToolCall(params?.name, params?.arguments)
        sendResult(id, result)
        return
      }
      default:
        sendError(id, -32601, `Method not found: ${method}`)
    }
  } catch (err) {
    sendError(id, -32603, String(err?.message ?? err))
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch (err) {
    logErr('Invalid JSON from stdin:', err?.message ?? String(err))
    return
  }
  handleRequest(msg).catch((err) => logErr('Unhandled error:', err?.message ?? String(err)))
})

function shutdown() {
  process.exit(0)
}

rl.on('close', shutdown)
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
