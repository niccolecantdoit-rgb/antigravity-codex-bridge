import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { composePrompt, loadSettings } from './config-store.mjs'

const IS_WIN = process.platform === 'win32'
const INSTALL_GUIDANCE = 'Install OpenAI Codex CLI (`npm i -g @openai/codex`) or set CODEX_BIN to its path.'
const MAX_DIFF_STAT_CHARS = 2000
const MAX_CHANGED_FILES = 50
const MAX_ERROR_TAIL_CHARS = 2000
const MAX_LOG_READ_CHARS = 12000

/**
 * Resolve the plugin data directory. Uses CODEX_BRIDGE_DATA_DIR when set and
 * expanded (not a raw `${PLUGIN_DATA}` template), else `<pluginRoot>/.data`.
 */
export function getDataDir(pluginRoot) {
  const raw = (process.env.CODEX_BRIDGE_DATA_DIR || '').trim()
  if (raw && !raw.includes('${')) {
    return resolve(raw)
  }
  return join(pluginRoot, '.data')
}

/** Return the plugin log directory, creating it if needed. */
export function getLogsDir(pluginRoot) {
  const dir = join(getDataDir(pluginRoot), 'logs')
  mkdirSync(dir, { recursive: true })
  return dir
}

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isExistingDir(dirPath) {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function candidateSearchDirs() {
  const envPath = process.env.PATH || process.env.Path || ''
  const sep = IS_WIN ? ';' : ':'
  const dirs = envPath.split(sep).map((d) => d.trim()).filter(Boolean)
  const home = os.homedir()
  const fallbacks = IS_WIN
    ? [
        process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : '',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'npm') : ''
      ]
    : [
        join(home, '.local', 'bin'),
        join(home, '.npm-global', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin'
      ]

  const seen = new Set()
  const result = []
  for (const d of [...dirs, ...fallbacks]) {
    if (!d) continue
    const key = IS_WIN ? d.toLowerCase() : d
    if (seen.has(key)) continue
    seen.add(key)
    result.push(d)
  }
  return result
}

function buildInvocationFromPath(filePath) {
  const ext = extname(filePath).toLowerCase()
  const parent = dirname(filePath)

  // Direct JS entrypoint (e.g., CODEX_BIN=/path/to/codex.js)
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return {
      found: true,
      command: process.execPath,
      prefixArgs: [filePath],
      displayPath: filePath,
      mode: 'node-script',
      shell: false
    }
  }

  if (IS_WIN && (ext === '.cmd' || ext === '.bat' || ext === '.ps1' || ext === '')) {
    const siblingJs = join(parent, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
    if (isExistingFile(siblingJs)) {
      return {
        found: true,
        command: process.execPath,
        prefixArgs: [siblingJs],
        displayPath: siblingJs,
        mode: 'node-script',
        shell: false
      }
    }
    if (ext === '.cmd' || ext === '.bat') {
      return {
        found: true,
        command: filePath,
        prefixArgs: [],
        displayPath: filePath,
        mode: 'shell-wrapper',
        shell: true
      }
    }
  }

  return {
    found: true,
    command: filePath,
    prefixArgs: [],
    displayPath: filePath,
    mode: 'binary',
    shell: false
  }
}

/** Locate the local OpenAI Codex CLI executable cross-platform. */
export function resolveCodexInvocation() {
  const envBin = (process.env.CODEX_BIN || '').trim()
  if (envBin) {
    if (isExistingFile(envBin)) {
      return buildInvocationFromPath(resolve(envBin))
    }
    return {
      found: false,
      reason: `CODEX_BIN points to a missing file: ${envBin}`,
      guidance: INSTALL_GUIDANCE
    }
  }

  const names = IS_WIN ? ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'] : ['codex']
  for (const dir of candidateSearchDirs()) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExistingFile(candidate)) {
        return buildInvocationFromPath(candidate)
      }
    }
  }

  return {
    found: false,
    reason: 'OpenAI Codex CLI (`codex`) was not found in PATH or common install locations.',
    guidance: INSTALL_GUIDANCE
  }
}

function clampInt(val, fallback, min, max) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function truncateText(text, maxChars) {
  const str = String(text ?? '')
  if (str.length <= maxChars) return { text: str, truncated: false }
  return {
    text: `${str.slice(0, maxChars)}\n... [truncated ${str.length - maxChars} chars]`,
    truncated: true
  }
}

function tailText(text, maxChars) {
  const str = String(text ?? '').trim()
  if (str.length <= maxChars) return str
  return `... [leading chars truncated]\n${str.slice(-maxChars)}`
}

function killProcessTree(child) {
  if (!child?.pid || child.exitCode !== null) return
  try {
    if (IS_WIN) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.unref()
    } else {
      child.kill('SIGTERM')
      const timer = setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 2000)
      timer.unref()
    }
  } catch {
    try {
      child.kill()
    } catch {
      // ignore
    }
  }
}

function spawnCapture({ command, args, cwd, stdinText, timeoutMs, shell = false }) {
  return new Promise((resolvePromise) => {
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let timer = null

    let child
    try {
      child = spawn(command, args, {
        cwd,
        shell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (err) {
      resolvePromise({
        exitCode: -1,
        stdout: '',
        stderr: String(err?.message ?? err),
        timedOut: false,
        durationMs: Date.now() - startedAt,
        spawnError: String(err?.message ?? err)
      })
      return
    }

    const finish = (exitCode, spawnError) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolvePromise({
        exitCode: typeof exitCode === 'number' ? exitCode : -1,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
        spawnError: spawnError || null
      })
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })

    child.on('error', (err) => finish(-1, String(err?.message ?? err)))
    child.on('close', (code) => finish(code))

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, timeoutMs)
    }

    try {
      if (stdinText !== undefined && stdinText !== null) {
        child.stdin?.write(stdinText, 'utf8')
      }
      child.stdin?.end()
    } catch {
      // process may have exited before stdin finished
    }
  })
}

async function runGit(args, cwd, timeoutMs = 10000) {
  const res = await spawnCapture({ command: 'git', args, cwd, timeoutMs })
  if (res.exitCode !== 0 || res.spawnError || res.timedOut) return null
  return res.stdout
}

function parsePorcelainPaths(output) {
  if (!output) return []
  const files = []
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line || line.length < 4) continue
    const pathPart = line.slice(3).trim()
    if (pathPart) files.push(pathPart)
  }
  return files
}

function parseJsonlEvents(stdout) {
  let sessionId = null
  let lastMessage = ''
  let usage = null
  let commandsRun = 0
  let fileChangeEvents = 0
  const warnings = []
  const rawLines = []

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    rawLines.push(line)
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }

    if (ev?.type === 'thread.started' && ev.thread_id) {
      sessionId = String(ev.thread_id)
    } else if (ev?.type === 'item.completed' && ev.item) {
      const item = ev.item
      if (item.type === 'agent_message' && typeof item.text === 'string') {
        lastMessage = item.text
      } else if (item.type === 'error' && item.message) {
        warnings.push(String(item.message))
      } else if (item.type === 'command_execution') {
        commandsRun += 1
      } else if (item.type === 'file_change') {
        fileChangeEvents += 1
      }
    } else if (ev?.type === 'error' && ev.message) {
      warnings.push(String(ev.message))
    } else if (ev?.type === 'turn.completed' && ev.usage) {
      usage = {
        input_tokens: ev.usage.input_tokens ?? 0,
        cached_input_tokens: ev.usage.cached_input_tokens ?? 0,
        output_tokens: ev.usage.output_tokens ?? 0,
        reasoning_output_tokens: ev.usage.reasoning_output_tokens ?? 0
      }
    }
  }

  return {
    sessionId,
    lastMessage,
    usage,
    commandsRun,
    fileChangeEvents,
    warnings: warnings.slice(0, 10),
    lineCount: rawLines.length
  }
}

function getCodexHome() {
  const custom = (process.env.CODEX_HOME || '').trim()
  return custom ? resolve(custom) : join(os.homedir(), '.codex')
}

/** Check local Codex CLI availability, version, config presence, and optional live probe. */
export async function runDoctor({ probe = false, model, cwd, pluginRoot } = {}) {
  const invocation = resolveCodexInvocation()
  const codexHome = getCodexHome()
  const configPath = join(codexHome, 'config.toml')
  const hasConfigToml = isExistingFile(configPath)
  const hasOpenAiApiKey = Boolean((process.env.OPENAI_API_KEY || '').trim())
  const dataDir = getDataDir(pluginRoot)
  const logsDir = getLogsDir(pluginRoot)

  if (!invocation.found) {
    return {
      found: false,
      reason: invocation.reason,
      guidance: invocation.guidance,
      codex_home: codexHome,
      has_config_toml: hasConfigToml,
      has_openai_api_key: hasOpenAiApiKey,
      data_dir: dataDir,
      logs_dir: logsDir
    }
  }

  const versionRes = await spawnCapture({
    command: invocation.command,
    args: [...invocation.prefixArgs, '--version'],
    cwd: os.tmpdir(),
    timeoutMs: 15000,
    shell: invocation.shell
  })

  const loginRes = await spawnCapture({
    command: invocation.command,
    args: [...invocation.prefixArgs, 'login', 'status'],
    cwd: os.tmpdir(),
    timeoutMs: 15000,
    shell: invocation.shell
  })

  const version = (versionRes.stdout || versionRes.stderr).trim() || null
  const loginStatus = (loginRes.stdout || loginRes.stderr).trim() || 'unknown'

  const report = {
    found: true,
    invocation_mode: invocation.mode,
    display_path: invocation.displayPath,
    version,
    login_status: loginStatus,
    codex_home: codexHome,
    has_config_toml: hasConfigToml,
    has_openai_api_key: hasOpenAiApiKey,
    auth_note:
      loginStatus.toLowerCase().includes('not logged in') && (hasConfigToml || hasOpenAiApiKey)
        ? 'Custom provider in config.toml or OPENAI_API_KEY may still work; pass probe: true to verify real execution.'
        : undefined,
    data_dir: dataDir,
    logs_dir: logsDir
  }

  if (probe) {
    const settings = loadSettings(pluginRoot)
    const probeRes = await executeCodex({
      mode: 'analyze',
      prompt: 'Reply with exactly: OK',
      cwd: cwd && isExistingDir(cwd) ? cwd : os.tmpdir(),
      model: model || settings.default_model || undefined,
      ephemeral: true,
      timeoutSec: 60,
      maxOutputChars: 500,
      skipPromptTemplates: true,
      pluginRoot
    })
    report.probe_ok = probeRes.ok
    report.probe_latency_ms = probeRes.duration_ms
    report.probe_reply = probeRes.summary.trim()
    report.probe_model = probeRes.applied_config?.model || '(codex default)'
    if (!probeRes.ok) {
      report.probe_error = probeRes.error_tail || probeRes.warnings?.[0] || 'Probe failed'
    }
    if (probeRes.warnings?.length) {
      report.probe_warnings = probeRes.warnings
    }
  }

  return report
}

/**
 * Execute Codex CLI in analyze / run / resume / review mode, persist full
 * JSONL/stderr logs to disk, and return a compact summary object.
 */
export async function executeCodex({
  mode,
  prompt,
  cwd,
  sandbox,
  model,
  profile,
  sessionId,
  addDirs,
  baseBranch,
  commitSha,
  ephemeral = false,
  timeoutSec,
  maxOutputChars,
  skipPromptTemplates = false,
  pluginRoot
}) {
  const invocation = resolveCodexInvocation()
  if (!invocation.found) {
    return {
      ok: false,
      mode,
      exit_code: -1,
      timed_out: false,
      duration_ms: 0,
      session_id: null,
      summary: '',
      summary_truncated: false,
      changed_files: [],
      diff_stat: '',
      stats: { commands_run: 0, file_change_events: 0, usage: null },
      warnings: [],
      error_tail: `${invocation.reason} ${invocation.guidance}`,
      log_path: null
    }
  }

  const resolvedCwd = cwd ? resolve(cwd) : process.cwd()
  if (!isExistingDir(resolvedCwd)) {
    return {
      ok: false,
      mode,
      exit_code: -1,
      timed_out: false,
      duration_ms: 0,
      session_id: null,
      summary: '',
      summary_truncated: false,
      changed_files: [],
      diff_stat: '',
      stats: { commands_run: 0, file_change_events: 0, usage: null },
      warnings: [],
      error_tail: `Working directory does not exist or is not a directory: ${resolvedCwd}`,
      log_path: null
    }
  }

  const settings = loadSettings(pluginRoot)
  const explicitModel = typeof model === 'string' ? model.trim() : ''
  const explicitProfile = typeof profile === 'string' ? profile.trim() : ''
  const effectiveEffort = settings.reasoning_effort || ''
  let effectiveModel = ''
  let effectiveProfile = ''

  if (mode === 'analyze') {
    effectiveModel = explicitModel || settings.models.analyze || settings.default_model || ''
    effectiveProfile = explicitProfile || settings.profile || ''
  } else if (mode === 'run') {
    effectiveModel = explicitModel || settings.models.run || settings.default_model || ''
    effectiveProfile = explicitProfile || settings.profile || ''
  } else if (mode === 'review') {
    effectiveModel = explicitModel || settings.models.review || settings.default_model || ''
  } else if (mode === 'resume') {
    effectiveModel = explicitModel || ''
  }

  const defaultTimeout =
    mode === 'run'
      ? settings.timeouts.run_sec
      : mode === 'resume'
        ? settings.timeouts.run_sec
        : mode === 'review'
          ? settings.timeouts.review_sec
          : settings.timeouts.analyze_sec
  const effectiveTimeoutSec = clampInt(timeoutSec, defaultTimeout, 10, 1800)
  const effectiveMaxChars = clampInt(maxOutputChars, settings.max_output_chars || 6000, 500, 24000)

  const logsDir = getLogsDir(pluginRoot)
  const runId = randomBytes(4).toString('hex')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logPath = join(logsDir, `${stamp}-${mode}-${runId}.jsonl`)
  const lastMsgFile = join(os.tmpdir(), `codex-bridge-last-${stamp}-${runId}.txt`)

  const args = [...invocation.prefixArgs]
  let stdinText = ''
  const hasPrompt = typeof prompt === 'string' && prompt.trim().length > 0
  const pushEffortOverride = () => {
    if (effectiveEffort) {
      args.push('-c', `model_reasoning_effort="${effectiveEffort}"`)
    }
  }

  if (mode === 'analyze') {
    if (!hasPrompt) {
      return {
        ok: false,
        mode,
        exit_code: -1,
        timed_out: false,
        duration_ms: 0,
        session_id: null,
        summary: '',
        summary_truncated: false,
        changed_files: [],
        diff_stat: '',
        stats: { commands_run: 0, file_change_events: 0, usage: null },
        warnings: [],
        error_tail: 'prompt is required for codex_analyze.',
        log_path: null
      }
    }
    args.push('exec', '-s', 'read-only', '--json', '-o', lastMsgFile, '-C', resolvedCwd, '--skip-git-repo-check')
    if (ephemeral) args.push('--ephemeral')
    if (effectiveModel) args.push('-m', effectiveModel)
    if (effectiveProfile) args.push('-p', effectiveProfile)
    pushEffortOverride()
    args.push('-')
    stdinText = skipPromptTemplates
      ? prompt
      : composePrompt(prompt, settings.prompts.global_prefix, settings.prompts.analyze)
  } else if (mode === 'run') {
    if (!hasPrompt) {
      return {
        ok: false,
        mode,
        exit_code: -1,
        timed_out: false,
        duration_ms: 0,
        session_id: null,
        summary: '',
        summary_truncated: false,
        changed_files: [],
        diff_stat: '',
        stats: { commands_run: 0, file_change_events: 0, usage: null },
        warnings: [],
        error_tail: 'prompt is required for codex_run.',
        log_path: null
      }
    }
    const requestedSandbox = sandbox || settings.default_sandbox || 'workspace-write'
    const safeSandbox = requestedSandbox === 'read-only' ? 'read-only' : 'workspace-write'
    args.push('exec', '-s', safeSandbox, '--json', '-o', lastMsgFile, '-C', resolvedCwd, '--skip-git-repo-check')
    if (ephemeral) args.push('--ephemeral')
    if (effectiveModel) args.push('-m', effectiveModel)
    if (effectiveProfile) args.push('-p', effectiveProfile)
    pushEffortOverride()
    if (Array.isArray(addDirs)) {
      for (const dir of addDirs) {
        if (typeof dir === 'string' && dir.trim()) {
          args.push('--add-dir', resolve(resolvedCwd, dir.trim()))
        }
      }
    }
    args.push('-')
    stdinText = skipPromptTemplates
      ? prompt
      : composePrompt(prompt, settings.prompts.global_prefix, settings.prompts.run)
  } else if (mode === 'resume') {
    if (!hasPrompt) {
      return {
        ok: false,
        mode,
        exit_code: -1,
        timed_out: false,
        duration_ms: 0,
        session_id: null,
        summary: '',
        summary_truncated: false,
        changed_files: [],
        diff_stat: '',
        stats: { commands_run: 0, file_change_events: 0, usage: null },
        warnings: [],
        error_tail: 'instruction is required for codex_resume.',
        log_path: null
      }
    }
    const sid = String(sessionId || '').trim()
    if (!sid) {
      return {
        ok: false,
        mode,
        exit_code: -1,
        timed_out: false,
        duration_ms: 0,
        session_id: null,
        summary: '',
        summary_truncated: false,
        changed_files: [],
        diff_stat: '',
        stats: { commands_run: 0, file_change_events: 0, usage: null },
        warnings: [],
        error_tail: 'session_id (UUID or "last") is required for codex_resume.',
        log_path: null
      }
    }
    // `codex exec resume` does not accept -C or -s; cwd is set via spawn options.
    args.push('exec', 'resume', '--json', '-o', lastMsgFile, '--skip-git-repo-check')
    if (effectiveModel) args.push('-m', effectiveModel)
    pushEffortOverride()
    if (sid === 'last') {
      args.push('--last')
    } else {
      args.push(sid)
    }
    args.push('-')
    stdinText = skipPromptTemplates
      ? prompt
      : composePrompt(prompt, '', settings.prompts.resume)
  } else if (mode === 'review') {
    // `codex exec review` does not accept -C, -s, or -p; cwd is set via spawn options.
    // Also, in codex-cli, --uncommitted / --base / --commit cannot be combined with [PROMPT].
    args.push('exec', 'review', '--json', '-o', lastMsgFile, '--skip-git-repo-check')
    if (effectiveModel) args.push('-m', effectiveModel)
    pushEffortOverride()
    const cleanCommit = typeof commitSha === 'string' ? commitSha.trim() : ''
    const cleanBase = typeof baseBranch === 'string' ? baseBranch.trim() : ''
    const reviewTemplate = skipPromptTemplates ? '' : (settings.prompts.review || '').trim()
    const hasCustomReviewPrompt = hasPrompt || Boolean(reviewTemplate)
    if (hasCustomReviewPrompt) {
      const mergedPrompt = skipPromptTemplates
        ? prompt
        : composePrompt(
            hasPrompt ? prompt : 'Review the changes concisely.',
            settings.prompts.global_prefix,
            reviewTemplate
          )
      if (cleanCommit) {
        stdinText = `Review commit ${cleanCommit}.\n\n${mergedPrompt}`
      } else if (cleanBase) {
        stdinText = `Review changes against base branch ${cleanBase}.\n\n${mergedPrompt}`
      } else {
        stdinText = mergedPrompt
      }
      args.push('-')
    } else if (cleanCommit) {
      args.push('--commit', cleanCommit)
    } else if (cleanBase) {
      args.push('--base', cleanBase)
    } else {
      args.push('--uncommitted')
    }
  } else {
    throw new Error(`Unsupported Codex mode: ${mode}`)
  }

  // Capture git baseline before mutating modes.
  let isGitRepo = false
  let baselineFiles = new Set()
  if (mode === 'run' || mode === 'resume') {
    const preStatus = await runGit(['status', '--porcelain'], resolvedCwd)
    if (preStatus !== null) {
      isGitRepo = true
      baselineFiles = new Set(parsePorcelainPaths(preStatus))
    }
  }

  let runResult
  let lastMsgFallback = ''
  try {
    runResult = await spawnCapture({
      command: invocation.command,
      args,
      cwd: resolvedCwd,
      stdinText,
      timeoutMs: effectiveTimeoutSec * 1000,
      shell: invocation.shell
    })
    if (isExistingFile(lastMsgFile)) {
      try {
        lastMsgFallback = await readFile(lastMsgFile, 'utf8')
      } catch {
        // ignore
      }
    }
  } finally {
    if (isExistingFile(lastMsgFile)) {
      try {
        await unlink(lastMsgFile)
      } catch {
        // ignore
      }
    }
  }

  const parsed = parseJsonlEvents(runResult.stdout)

  // Save full JSONL stdout + stderr for on-demand inspection.
  try {
    const logChunks = []
    if (runResult.stdout) {
      logChunks.push(runResult.stdout.trimEnd())
    }
    if (runResult.stderr?.trim()) {
      logChunks.push(JSON.stringify({ type: 'bridge.stderr', text: runResult.stderr.trim() }))
    }
    await writeFile(logPath, `${logChunks.join('\n')}\n`, 'utf8')
  } catch {
    // Non-fatal: still return summary
  }

  let changedFiles = []
  let diffStat = ''
  if (isGitRepo) {
    const postStatus = await runGit(['status', '--porcelain'], resolvedCwd)
    if (postStatus !== null) {
      const allNow = parsePorcelainPaths(postStatus)
      const newlyChanged = allNow.filter((f) => !baselineFiles.has(f))
      const listToShow = newlyChanged.length > 0 ? newlyChanged : allNow
      changedFiles = listToShow.slice(0, MAX_CHANGED_FILES)
    }
    const diffOut = await runGit(['diff', '--stat'], resolvedCwd)
    if (diffOut) {
      diffStat = truncateText(diffOut.trim(), MAX_DIFF_STAT_CHARS).text
    }
  }

  const rawSummary = (parsed.lastMessage || lastMsgFallback || '').trim()
  const summaryObj = truncateText(rawSummary, effectiveMaxChars)
  const ok = !runResult.timedOut && !runResult.spawnError && runResult.exitCode === 0

  let errorTail = ''
  if (!ok) {
    if (runResult.timedOut) {
      errorTail = `Timed out after ${effectiveTimeoutSec}s. ${tailText(runResult.stderr || runResult.stdout, MAX_ERROR_TAIL_CHARS)}`
    } else if (runResult.spawnError) {
      errorTail = `Failed to spawn Codex: ${runResult.spawnError}`
    } else {
      errorTail = tailText(
        runResult.stderr || parsed.warnings.join('\n') || runResult.stdout,
        MAX_ERROR_TAIL_CHARS
      )
    }
  }

  return {
    ok,
    mode,
    exit_code: runResult.exitCode,
    timed_out: runResult.timedOut,
    duration_ms: runResult.durationMs,
    session_id: parsed.sessionId || (mode === 'resume' && sessionId !== 'last' ? sessionId : null),
    summary: summaryObj.text,
    summary_truncated: summaryObj.truncated,
    changed_files: changedFiles,
    diff_stat: diffStat,
    stats: {
      commands_run: parsed.commandsRun,
      file_change_events: parsed.fileChangeEvents,
      usage: parsed.usage
    },
    applied_config: {
      model: effectiveModel || '(codex default)',
      reasoning_effort: effectiveEffort || '(codex default)',
      profile: effectiveProfile || null
    },
    warnings: parsed.warnings,
    error_tail: errorTail || undefined,
    log_path: logPath
  }
}

/** Read a tailed/filtered slice of a saved Codex run log inside the plugin logs directory. */
export async function readSavedLog({ logPath, tailLines = 80, filter = 'all', pluginRoot }) {
  const logsDir = resolve(getLogsDir(pluginRoot))
  if (!logPath || typeof logPath !== 'string') {
    throw new Error('log_path is required.')
  }

  const candidate = isAbsolute(logPath) ? resolve(logPath) : resolve(logsDir, logPath)
  const rel = relative(logsDir, candidate)
  const escapes = rel.startsWith('..') || isAbsolute(rel) || rel === ''
  if (escapes) {
    throw new Error('Access denied: log_path must reside inside the codex-bridge logs directory.')
  }

  if (!isExistingFile(candidate)) {
    throw new Error(`Log file not found: ${candidate}`)
  }

  const content = await readFile(candidate, 'utf8')
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const limit = clampInt(tailLines, 80, 1, 300)
  const mode = ['all', 'errors', 'commands', 'messages'].includes(filter) ? filter : 'all'

  const filtered = []
  for (const line of lines) {
    if (mode === 'all') {
      filtered.push(line)
      continue
    }
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      if (mode === 'errors' && /error|fail|exception/i.test(line)) {
        filtered.push(line)
      }
      continue
    }
    const itemType = ev?.item?.type
    if (mode === 'errors') {
      if (ev?.type === 'error' || ev?.type === 'bridge.stderr' || itemType === 'error') {
        filtered.push(line)
      } else if (itemType === 'command_execution' && ev.item.exit_code && ev.item.exit_code !== 0) {
        filtered.push(line)
      }
    } else if (mode === 'commands') {
      if (itemType === 'command_execution') filtered.push(line)
    } else if (mode === 'messages') {
      if (itemType === 'agent_message') filtered.push(line)
    }
  }

  const sliced = filtered.slice(-limit)
  const joined = sliced.join('\n')
  const capped = truncateText(joined, MAX_LOG_READ_CHARS)

  return {
    log_path: candidate,
    filter: mode,
    total_lines: lines.length,
    matched_lines: filtered.length,
    returned_lines: sliced.length,
    truncated: capped.truncated,
    content: capped.text
  }
}
