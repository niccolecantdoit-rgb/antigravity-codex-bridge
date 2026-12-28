#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server for the `codex-bridge` Antigravity plugin.
 *
 * Exposes local OpenAI Codex CLI workflows to Antigravity and Orchestrator
 * (Planner + Executor) with full JSONL logs persisted to disk and compact
 * structured summaries returned to keep Antigravity context usage low.
 */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { executeCodex, readSavedLog, runDoctor } from './codex-runner.mjs'
import {
  DEFAULT_SETTINGS,
  discoverCodexMetadata,
  getSettingsPath,
  loadSettings,
  resetSettings,
  saveSettings
} from './config-store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const SERVER_VERSION = '1.1.0'
const SETTINGS_URI = 'ui://codex-bridge/settings.html'
const SETTINGS_HTML_PATH = process.env.CODEX_BRIDGE_SETTINGS_HTML || join(PLUGIN_ROOT, 'ui', 'settings-app.html')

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
    name: 'codex_open_settings',
    title: 'Codex Bridge',
    description:
      'Open the Codex Bridge Settings UI panel in Antigravity (side pane or full-page sidebar) to configure default/per-mode models, reasoning effort, timeouts, and prompt templates.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    _meta: {
      ui: { resourceUri: SETTINGS_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex Bridge', hideFloatingComposer: true },
          { type: 'global', title: 'Codex Bridge' }
        ]
      }
    }
  },
  {
    name: 'codex_ui_get_config',
    description: 'App-only tool: read current Codex Bridge settings, defaults, discovered Codex models, and CLI status.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    _meta: {
      ui: { visibility: ['app'] }
    }
  },
  {
    name: 'codex_ui_save_config',
    description: 'App-only tool: validate and persist Codex Bridge settings to settings.json.',
    inputSchema: {
      type: 'object',
      properties: {
        config: {
          type: 'object',
          description: 'Settings object to save.'
        }
      },
      required: ['config'],
      additionalProperties: false
    },
    _meta: {
      ui: { visibility: ['app'] }
    }
  },
  {
    name: 'codex_ui_reset_config',
    description: 'App-only tool: reset all, model, or prompt settings to defaults.',
    inputSchema: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['all', 'models', 'prompts'],
          description: 'Which section to reset (default "all").'
        }
      },
      additionalProperties: false
    },
    _meta: {
      ui: { visibility: ['app'] }
    }
  },
  {
    name: 'codex_ui_probe',
    description: 'App-only tool: run a fast read-only Codex connectivity probe.',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Optional model override for the probe.'
        }
      },
      additionalProperties: false
    },
    _meta: {
      ui: { visibility: ['app'] }
    }
  },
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

function settingsResourceDescriptor() {
  return {
    uri: SETTINGS_URI,
    name: 'Codex Bridge Settings',
    description: 'Configuration panel for Codex Bridge models, reasoning effort, timeouts, and prompt templates.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false }
    }
  }
}

async function buildUiPayload() {
  const config = loadSettings(PLUGIN_ROOT)
  const discovered = discoverCodexMetadata()
  const doctor = await runDoctor({ probe: false, pluginRoot: PLUGIN_ROOT })
  return {
    config,
    defaults: DEFAULT_SETTINGS,
    discovered,
    doctor,
    settings_path: getSettingsPath(PLUGIN_ROOT)
  }
}

async function handleToolCall(name, args = {}) {
  try {
    switch (name) {
      case 'codex_open_settings': {
        const payload = await buildUiPayload()
        const modelLabel = payload.config.default_model || payload.discovered.config_default_model || '(codex default)'
        const cliStatus = payload.doctor.found ? payload.doctor.version || 'connected' : 'not found'
        return {
          content: [
            {
              type: 'text',
              text: `Codex Bridge Settings ready. CLI: ${cliStatus} | Default model: ${modelLabel} | Settings: ${payload.settings_path}`
            }
          ],
          structuredContent: payload
        }
      }
      case 'codex_ui_get_config': {
        const payload = await buildUiPayload()
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload
        }
      }
      case 'codex_ui_save_config': {
        const { settings, settings_path } = saveSettings(PLUGIN_ROOT, args.config || {})
        const result = { ok: true, config: settings, settings_path }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result
        }
      }
      case 'codex_ui_reset_config': {
        const section = ['all', 'models', 'prompts'].includes(args.section) ? args.section : 'all'
        const { settings, settings_path } = resetSettings(PLUGIN_ROOT, section)
        const result = { ok: true, section, config: settings, settings_path }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result
        }
      }
      case 'codex_ui_probe': {
        const res = await runDoctor({
          probe: true,
          model: args.model || undefined,
          pluginRoot: PLUGIN_ROOT
        })
        return {
          ...(res.found && res.probe_ok ? {} : { isError: true }),
          content: [{ type: 'text', text: JSON.stringify(res) }],
          structuredContent: res
        }
      }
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
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false }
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
      case 'resources/list': {
        sendResult(id, { resources: [settingsResourceDescriptor()] })
        return
      }
      case 'resources/read': {
        const uri = params?.uri
        if (uri !== SETTINGS_URI) {
          sendError(id, -32602, `Unknown resource URI: ${uri}`)
          return
        }
        let html
        try {
          html = await readFile(SETTINGS_HTML_PATH, 'utf8')
        } catch (err) {
          html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Codex Bridge 设置</title></head><body style="font-family:system-ui,sans-serif;padding:24px;"><h2>Settings UI bundle missing</h2><p>Expected: <code>${SETTINGS_HTML_PATH}</code></p><p>${String(err?.message ?? err)}</p></body></html>`
        }
        sendResult(id, {
          contents: [
            {
              uri: SETTINGS_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: settingsResourceDescriptor()._meta
            }
          ]
        })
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
