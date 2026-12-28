#!/usr/bin/env node
/**
 * End-to-end stdio smoke test for the `codex-bridge` MCP server.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = resolve(__dirname, 'mcp-server.mjs')

const tempRoot = mkdtempSync(join(os.tmpdir(), 'codex-bridge-smoke-'))
const dataDir = join(tempRoot, 'data')
const repoDir = join(tempRoot, 'repo')

function setupTempGitRepo() {
  execFileSync('git', ['init', repoDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'smoke@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Smoke Test'], { stdio: 'ignore' })
  writeFileSync(join(repoDir, 'math.js'), 'export function add(a, b) {\n  return a + b\n}\n', 'utf8')
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  writeFileSync(
    join(repoDir, 'math.js'),
    'export function add(a, b) {\n  return a + b\n}\nexport function mul(a, b) {\n  return a * b\n}\n',
    'utf8'
  )
}

function createMcpClient() {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, CODEX_BRIDGE_DATA_DIR: dataDir },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })

  const pending = new Map()
  let nextId = 1
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const msg = JSON.parse(trimmed)
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve: res, reject: rej } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) rej(new Error(JSON.stringify(msg.error)))
      else res(msg.result)
    }
  })

  return {
    request(method, params) {
      const id = nextId++
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    close() {
      child.stdin.end()
      return new Promise((res) => child.on('close', () => res(stderr)))
    }
  }
}

function parseToolJson(callResult) {
  const text = callResult?.content?.[0]?.text || ''
  return JSON.parse(text)
}

async function main() {
  setupTempGitRepo()
  const client = createMcpClient()
  try {
    console.log('1) initialize + ping + tools/list')
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' }
    })
    assert.equal(init.serverInfo.name, 'codex-bridge')
    client.notify('notifications/initialized', {})

    await client.request('ping', {})

    const list = await client.request('tools/list', {})
    const toolNames = list.tools.map((t) => t.name).sort()
    assert.deepEqual(toolNames, [
      'codex_analyze',
      'codex_doctor',
      'codex_read_log',
      'codex_resume',
      'codex_review',
      'codex_run'
    ])
    console.log('   OK tools:', toolNames.join(', '))

    console.log('2) codex_doctor')
    const doctorRes = await client.request('tools/call', { name: 'codex_doctor', arguments: { probe: false } })
    const doctor = parseToolJson(doctorRes)
    console.log('   doctor:', {
      found: doctor.found,
      invocation_mode: doctor.invocation_mode,
      version: doctor.version,
      login_status: doctor.login_status,
      has_config_toml: doctor.has_config_toml
    })
    assert.equal(doctor.found, true)
    assert.ok(String(doctor.version).includes('0.172.0'), `Unexpected version: ${doctor.version}`)

    console.log('3) codex_analyze (live read-only)')
    const analyzeRes = await client.request('tools/call', {
      name: 'codex_analyze',
      arguments: {
        cwd: repoDir,
        question: 'Read math.js and remember the secret token ORCH_SMOKE_742. Reply in one short line listing the exported function names.',
        timeout_sec: 120
      }
    })
    const analyze = parseToolJson(analyzeRes)
    console.log('   analyze:', {
      ok: analyze.ok,
      duration_ms: analyze.duration_ms,
      session_id: analyze.session_id,
      summary: analyze.summary,
      warnings: analyze.warnings,
      log_exists: analyze.log_path ? existsSync(analyze.log_path) : false
    })
    assert.equal(analyze.ok, true, `codex_analyze failed: ${JSON.stringify(analyze)}`)
    assert.ok(analyze.session_id, 'Missing session_id from codex_analyze')
    assert.ok(analyze.log_path && existsSync(analyze.log_path), 'Missing saved log file')

    console.log('4) codex_resume (using session_id)')
    const resumeRes = await client.request('tools/call', {
      name: 'codex_resume',
      arguments: {
        cwd: repoDir,
        session_id: analyze.session_id,
        instruction: 'What secret token did I ask you to remember in the previous turn? Reply with only that token.',
        timeout_sec: 120
      }
    })
    const resume = parseToolJson(resumeRes)
    console.log('   resume:', {
      ok: resume.ok,
      duration_ms: resume.duration_ms,
      session_id: resume.session_id,
      summary: resume.summary
    })
    assert.equal(resume.ok, true, `codex_resume failed: ${JSON.stringify(resume)}`)
    assert.ok(resume.summary.includes('ORCH_SMOKE_742'), `Resume lost context: ${resume.summary}`)

    console.log('5) codex_read_log (valid + path traversal rejection)')
    const logRes = await client.request('tools/call', {
      name: 'codex_read_log',
      arguments: { log_path: analyze.log_path, tail_lines: 20, filter: 'messages' }
    })
    assert.ok(!logRes.isError, `codex_read_log failed: ${JSON.stringify(logRes)}`)
    const logData = parseToolJson(logRes)
    assert.ok(logData.returned_lines >= 1, 'Expected at least 1 message line in log')

    const traversalRes = await client.request('tools/call', {
      name: 'codex_read_log',
      arguments: { log_path: '../../secret.txt', tail_lines: 10, filter: 'all' }
    })
    assert.equal(traversalRes.isError, true, 'Expected path traversal to be rejected')
    console.log('   OK log read + traversal rejected')

    console.log('6) codex_review (uncommitted, no custom prompt)')
    const reviewRes = await client.request('tools/call', {
      name: 'codex_review',
      arguments: {
        cwd: repoDir,
        timeout_sec: 120
      }
    })
    const review = parseToolJson(reviewRes)
    console.log('   review (no prompt):', {
      ok: review.ok,
      exit_code: review.exit_code,
      duration_ms: review.duration_ms,
      summary: review.summary.slice(0, 160),
      error_tail: review.error_tail
    })
    assert.equal(review.ok, true, `codex_review (no prompt) failed: ${JSON.stringify(review)}`)

    console.log('7) codex_review (uncommitted + custom instructions check)')
    const reviewPromptRes = await client.request('tools/call', {
      name: 'codex_review',
      arguments: {
        cwd: repoDir,
        instructions: 'Check if mul handles negative numbers properly. Reply briefly.',
        timeout_sec: 120
      }
    })
    const reviewPrompt = parseToolJson(reviewPromptRes)
    console.log('   review (with prompt):', {
      ok: reviewPrompt.ok,
      exit_code: reviewPrompt.exit_code,
      duration_ms: reviewPrompt.duration_ms,
      summary: reviewPrompt.summary.slice(0, 160),
      error_tail: reviewPrompt.error_tail
    })
    assert.equal(reviewPrompt.ok, true, `codex_review (with prompt) failed: ${JSON.stringify(reviewPrompt)}`)
  } finally {
    const stderr = await client.close()
    if (stderr.trim()) {
      console.log('   server stderr:', stderr.trim())
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
  console.log('ALL SMOKE CHECKS FINISHED')
}

main().catch((err) => {
  console.error('SMOKE TEST FAILED:', err)
  process.exit(1)
})
