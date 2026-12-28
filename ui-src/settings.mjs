import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps'

const EFFORT_OPTIONS = [
  { value: '', label: '默认' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' }
]

const FALLBACK_DEFAULTS = {
  version: 1,
  default_model: '',
  models: { analyze: '', run: '', review: '' },
  reasoning_effort: '',
  profile: '',
  default_sandbox: 'workspace-write',
  timeouts: { analyze_sec: 180, run_sec: 300, review_sec: 180 },
  max_output_chars: 6000,
  prompts: {
    global_prefix: '',
    analyze:
      'Keep your final answer concise (<=12 bullets) with exact file paths, root causes, and concrete next steps. Do not modify any files.',
    run:
      'Focus strictly on the requested scope. Run relevant verification checks and summarize changes, edited files, and test outcomes concisely.',
    review: '',
    resume: ''
  }
}

const state = {
  app: null,
  connected: false,
  activeTab: 'models',
  defaults: structuredClone(FALLBACK_DEFAULTS),
  saved: structuredClone(FALLBACK_DEFAULTS),
  draft: structuredClone(FALLBACK_DEFAULTS),
  discovered: {
    config_default_model: '',
    config_reasoning_effort: '',
    profiles: [],
    suggested_models: []
  },
  doctor: null,
  dirty: false,
  saving: false,
  probing: false,
  resetConfirmTimer: null,
  resetConfirmArmed: false,
  statusMsg: '加载中…',
  statusTone: 'neutral',
  probeMsg: '',
  probeTone: ''
}

const $ = (id) => document.getElementById(id)

function cloneObj(v) {
  return JSON.parse(JSON.stringify(v))
}

function isEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function syncThemeDom(theme) {
  if (!theme) return
  document.documentElement.dataset.theme = theme
}

function applyHostContext(ctx) {
  if (!ctx) return
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme)
    syncThemeDom(ctx.theme)
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables)
  }
}

// Accessibility: polite live-region announcer + aria-invalid syncing
let announcerEl = null
let announceTimer = null
const flaggedInvalid = new WeakSet()

function ensureAnnouncer() {
  if (announcerEl) return announcerEl
  announcerEl = document.createElement('div')
  announcerEl.setAttribute('aria-live', 'polite')
  announcerEl.className = 'visually-hidden'
  document.body.appendChild(announcerEl)
  return announcerEl
}

function announce(text) {
  const el = ensureAnnouncer()
  clearTimeout(announceTimer)
  el.textContent = ''
  announceTimer = setTimeout(() => {
    el.textContent = text
  }, 250)
}

function linkError(input, shown) {
  const errId = input?.dataset?.error
  if (!errId) return
  const ids = (input.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errId)
  if (shown) ids.push(errId)
  if (ids.length) input.setAttribute('aria-describedby', ids.join(' '))
  else input.removeAttribute('aria-describedby')
}

function syncFieldAria(el, shouldAnnounce = false) {
  if (!el?.matches?.('input, select, textarea')) return
  let invalid = false
  try {
    invalid = el.matches(':user-invalid')
  } catch {
    invalid = !el.validity.valid
  }
  if (invalid) {
    el.setAttribute('aria-invalid', 'true')
    el.classList.add('user-invalid-fallback')
    linkError(el, true)
    flaggedInvalid.add(el)
    if (shouldAnnounce && el.dataset.error) {
      const errNode = document.getElementById(el.dataset.error)
      if (errNode) announce(errNode.textContent.trim())
    }
  } else if (flaggedInvalid.has(el) || el.getAttribute('aria-invalid') !== 'true') {
    el.setAttribute('aria-invalid', 'false')
    el.classList.remove('user-invalid-fallback')
    linkError(el, false)
    flaggedInvalid.delete(el)
  }
}

function buildShell() {
  const root = document.getElementById('root')
  root.innerHTML = `
    <div class="app-shell">
      <header class="top-header">
        <div class="header-inner">
          <div class="header-row">
            <div class="brand-group">
              <h1 class="brand-title">Codex Bridge</h1>
              <span id="status-pill" class="status-pill" title="本机 Codex CLI 状态">
                <span id="status-dot" class="status-dot"></span>
                <span id="status-pill-text">检测中…</span>
              </span>
            </div>
            <button id="btn-probe" type="button" class="btn btn-ghost">测试连通</button>
          </div>
          <nav class="tab-bar" role="tablist" aria-label="配置分类">
            <button id="tab-models" class="tab-btn" type="button" role="tab" aria-selected="true" aria-controls="panel-models">模型配置</button>
            <button id="tab-prompts" class="tab-btn" type="button" role="tab" aria-selected="false" aria-controls="panel-prompts">提示词</button>
          </nav>
        </div>
      </header>

      <main class="main-content">
        <div class="main-inner">
          <div id="probe-banner" class="probe-banner" role="status">
            <span id="probe-text" class="probe-text"></span>
            <button id="btn-dismiss-probe" type="button" class="banner-dismiss" aria-label="关闭提示">&times;</button>
          </div>

          <form id="settings-form" novalidate>
            <datalist id="model-datalist"></datalist>
            <datalist id="profile-datalist"></datalist>

            <section id="panel-models" class="tab-panel" role="tabpanel" aria-labelledby="tab-models">
              <div class="section">
                <div class="section-head">
                  <label class="section-title" for="field-default-model">默认模型</label>
                  <button id="btn-clear-default-model" type="button" class="micro-btn">留空跟随 CLI</button>
                </div>
                <span id="hint-default-model" class="field-hint"></span>
                <input
                  id="field-default-model"
                  class="input is-mono"
                  type="text"
                  list="model-datalist"
                  placeholder="留空则跟随 ~/.codex/config.toml"
                  aria-describedby="hint-default-model"
                />
                <div id="model-chips" class="chip-row" aria-label="快捷模型选择"></div>
              </div>

              <div class="section">
                <div class="section-head">
                  <h2 class="section-title">按场景覆盖模型</h2>
                </div>
                <span class="field-hint">留空时自动继承上方默认模型；<code>resume</code> 会保持原会话模型（除非调用方显式指定）。</span>
                <div class="override-list">
                  <div class="override-row">
                    <label class="override-label" for="field-model-analyze">
                      <strong>只读分析</strong>
                      <span>codex_analyze</span>
                    </label>
                    <input id="field-model-analyze" class="input is-mono" type="text" list="model-datalist" placeholder="继承默认模型" />
                  </div>
                  <div class="override-row">
                    <label class="override-label" for="field-model-run">
                      <strong>代码执行</strong>
                      <span>codex_run</span>
                    </label>
                    <input id="field-model-run" class="input is-mono" type="text" list="model-datalist" placeholder="继承默认模型" />
                  </div>
                  <div class="override-row">
                    <label class="override-label" for="field-model-review">
                      <strong>代码审查</strong>
                      <span>codex_review</span>
                    </label>
                    <input id="field-model-review" class="input is-mono" type="text" list="model-datalist" placeholder="继承默认模型" />
                  </div>
                </div>
              </div>

              <div class="section">
                <div class="section-head">
                  <h2 class="section-title">推理强度</h2>
                </div>
                <span id="hint-effort" class="field-hint">通过 <code>-c model_reasoning_effort=...</code> 覆盖默认推理强度。</span>
                <div id="effort-group" class="segmented" role="radiogroup" aria-label="推理强度" aria-describedby="hint-effort">
                  ${EFFORT_OPTIONS.map(
                    (opt) => `
                    <label class="seg-option">
                      <input type="radio" name="reasoning_effort" value="${opt.value}" />
                      <span>${opt.label}</span>
                    </label>`
                  ).join('')}
                </div>
              </div>

              <details id="advanced-details" class="advanced-details">
                <summary>高级运行参数</summary>
                <div class="advanced-grid">
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-profile">Config Profile</label>
                    <span class="field-hint-sm">对应 <code>-p &lt;name&gt;</code>，仅用于 analyze / run</span>
                    <input id="field-profile" class="input is-mono" type="text" list="profile-datalist" placeholder="留空不使用 profile" />
                  </div>
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-sandbox">默认沙箱</label>
                    <span class="field-hint-sm">仅影响 <code>codex_run</code></span>
                    <select id="field-sandbox" class="select">
                      <option value="workspace-write">workspace-write（工作区可写）</option>
                      <option value="read-only">read-only（只读）</option>
                    </select>
                  </div>
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-timeout-analyze">只读分析超时（秒）</label>
                    <span id="hint-to-analyze" class="field-hint-sm">范围 10 – 1800</span>
                    <input id="field-timeout-analyze" class="input is-mono" type="number" min="10" max="1800" step="10" required aria-describedby="hint-to-analyze" data-error="err-to-analyze" />
                    <div id="err-to-analyze" class="error-msg">请输入 10 到 1800 之间的秒数。</div>
                  </div>
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-timeout-run">代码执行超时（秒）</label>
                    <span id="hint-to-run" class="field-hint-sm">范围 10 – 1800</span>
                    <input id="field-timeout-run" class="input is-mono" type="number" min="10" max="1800" step="10" required aria-describedby="hint-to-run" data-error="err-to-run" />
                    <div id="err-to-run" class="error-msg">请输入 10 到 1800 之间的秒数。</div>
                  </div>
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-timeout-review">代码审查超时（秒）</label>
                    <span id="hint-to-review" class="field-hint-sm">范围 10 – 1800</span>
                    <input id="field-timeout-review" class="input is-mono" type="number" min="10" max="1800" step="10" required aria-describedby="hint-to-review" data-error="err-to-review" />
                    <div id="err-to-review" class="error-msg">请输入 10 到 1800 之间的秒数。</div>
                  </div>
                  <div class="field-stack">
                    <label class="field-label-sm" for="field-max-chars">摘要字符上限</label>
                    <span id="hint-max-chars" class="field-hint-sm">范围 500 – 24000（控制回传 Token）</span>
                    <input id="field-max-chars" class="input is-mono" type="number" min="500" max="24000" step="100" required aria-describedby="hint-max-chars" data-error="err-max-chars" />
                    <div id="err-max-chars" class="error-msg">请输入 500 到 24000 之间的字符数。</div>
                  </div>
                </div>
              </details>
            </section>

            <section id="panel-prompts" class="tab-panel" role="tabpanel" aria-labelledby="tab-prompts" hidden>
              <div class="section">
                <div class="prompt-head">
                  <label class="section-title" for="field-prompt-global">全局前置提示词</label>
                  <div class="prompt-meta">
                    <span id="count-prompt-global">0 字</span>
                    <button type="button" class="micro-btn" data-reset-prompt="global_prefix">重置</button>
                  </div>
                </div>
                <span class="field-hint">自动拼接到 <code>analyze</code>、<code>run</code> 与自定义 <code>review</code> 任务之前；<code>resume</code> 不重复拼接。</span>
                <textarea id="field-prompt-global" class="textarea" rows="3" maxlength="8000" placeholder="例如：Always reply concisely in Chinese. Follow existing repo conventions."></textarea>
              </div>

              <div class="section">
                <div class="prompt-head">
                  <label class="section-title" for="field-prompt-analyze">只读分析提示词（analyze）</label>
                  <div class="prompt-meta">
                    <span id="count-prompt-analyze">0 字</span>
                    <button type="button" class="micro-btn" data-reset-prompt="analyze">重置</button>
                  </div>
                </div>
                <span class="field-hint">用于 Orchestrator Planner 调研与根因排查。</span>
                <textarea id="field-prompt-analyze" class="textarea" rows="3" maxlength="8000"></textarea>
              </div>

              <div class="section">
                <div class="prompt-head">
                  <label class="section-title" for="field-prompt-run">代码执行提示词（run）</label>
                  <div class="prompt-meta">
                    <span id="count-prompt-run">0 字</span>
                    <button type="button" class="micro-btn" data-reset-prompt="run">重置</button>
                  </div>
                </div>
                <span class="field-hint">用于 Orchestrator Executor 委派多文件编辑、重构与测试修复。</span>
                <textarea id="field-prompt-run" class="textarea" rows="3" maxlength="8000"></textarea>
              </div>

              <div class="section">
                <div class="prompt-head">
                  <label class="section-title" for="field-prompt-review">代码审查提示词（review）</label>
                  <div class="prompt-meta">
                    <span id="count-prompt-review">0 字</span>
                    <button type="button" class="micro-btn" data-reset-prompt="review">重置</button>
                  </div>
                </div>
                <span class="field-hint">留空时保持 Codex 原生 <code>--uncommitted / --base / --commit</code> 审查模式；填写后会自动折叠范围说明进 prompt。</span>
                <textarea id="field-prompt-review" class="textarea" rows="3" maxlength="8000" placeholder="留空使用 Codex 原生审查"></textarea>
              </div>

              <div class="section">
                <div class="prompt-head">
                  <label class="section-title" for="field-prompt-resume">会话续跑提示词（resume）</label>
                  <div class="prompt-meta">
                    <span id="count-prompt-resume">0 字</span>
                    <button type="button" class="micro-btn" data-reset-prompt="resume">重置</button>
                  </div>
                </div>
                <span class="field-hint">追加在 <code>codex_resume</code> 的后续指令之前，建议保持极简。</span>
                <textarea id="field-prompt-resume" class="textarea" rows="2" maxlength="8000" placeholder="留空不附加额外指令"></textarea>
              </div>
            </section>
          </form>
        </div>
      </main>

      <footer class="sticky-footer">
        <div class="footer-inner">
          <span id="footer-status" class="footer-status">加载中…</span>
          <div class="footer-actions">
            <button id="btn-reset" type="button" class="btn btn-ghost">恢复本页默认</button>
            <button id="btn-save" type="button" class="btn btn-primary" disabled>保存配置</button>
          </div>
        </div>
      </footer>
    </div>
  `
}

function setStatus(msg, tone = 'neutral') {
  state.statusMsg = msg
  state.statusTone = tone
  const el = $('footer-status')
  if (!el) return
  el.textContent = msg
  el.className = 'footer-status'
  if (tone === 'dirty') el.classList.add('is-dirty')
  else if (tone === 'ok') el.classList.add('is-ok')
  else if (tone === 'err') el.classList.add('is-err')
}

function setProbeBanner(msg, tone = '') {
  state.probeMsg = msg
  state.probeTone = tone
  const banner = $('probe-banner')
  const text = $('probe-text')
  if (!banner || !text) return
  if (!msg) {
    banner.className = 'probe-banner'
    text.textContent = ''
    return
  }
  banner.className = `probe-banner is-visible${tone ? ` is-${tone}` : ''}`
  text.textContent = msg
}

function renderStatusPill() {
  const dot = $('status-dot')
  const text = $('status-pill-text')
  if (!dot || !text) return
  if (!state.doctor) {
    dot.className = 'status-dot'
    text.textContent = state.connected ? '待检测' : '预览模式'
    return
  }
  if (!state.doctor.found) {
    dot.className = 'status-dot is-err'
    text.textContent = '未检测到 CLI'
    return
  }
  const versionShort = String(state.doctor.version || 'codex')
    .replace(/^codex-cli\s+/i, 'v')
    .trim()
  dot.className = 'status-dot is-ok'
  text.textContent = `codex ${versionShort}`
}

function renderDiscovered() {
  const modelList = $('model-datalist')
  const profileList = $('profile-datalist')
  const chips = $('model-chips')
  const hintDefault = $('hint-default-model')

  const cfgModel = state.discovered?.config_default_model || ''
  const cfgEffort = state.discovered?.config_reasoning_effort || ''
  if (hintDefault) {
    const parts = []
    if (cfgModel) parts.push(`当前 Codex 默认：${cfgModel}`)
    if (cfgEffort) parts.push(`默认强度：${cfgEffort}`)
    hintDefault.textContent = parts.length
      ? `${parts.join(' · ')}。留空时直接沿用该设置。`
      : '留空时沿用本机 ~/.codex/config.toml 中的默认模型。'
  }

  const suggested = Array.isArray(state.discovered?.suggested_models)
    ? state.discovered.suggested_models
    : []
  if (modelList) {
    modelList.innerHTML = suggested
      .map((m) => `<option value="${escapeAttr(m.slug)}">${escapeHtml(m.display_name || m.slug)}</option>`)
      .join('')
  }

  const profiles = Array.isArray(state.discovered?.profiles) ? state.discovered.profiles : []
  if (profileList) {
    profileList.innerHTML = profiles
      .map((p) => `<option value="${escapeAttr(p)}"></option>`)
      .join('')
  }

  if (chips) {
    const chipItems = [{ slug: '', label: '跟随默认' }, ...suggested.slice(0, 6).map((m) => ({ slug: m.slug, label: m.slug }))]
    chips.innerHTML = chipItems
      .map((item) => {
        const active = (state.draft.default_model || '') === item.slug
        return `<button type="button" class="chip${active ? ' is-active' : ''}" data-pick-model="${escapeAttr(item.slug)}">${escapeHtml(item.label)}</button>`
      })
      .join('')
    chips.querySelectorAll('[data-pick-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.draft.default_model = btn.dataset.pickModel || ''
        $('field-default-model').value = state.draft.default_model
        updateChipsActive()
        markDirty()
      })
    })
  }
}

function updateChipsActive() {
  const cur = state.draft.default_model || ''
  document.querySelectorAll('#model-chips [data-pick-model]').forEach((btn) => {
    btn.classList.toggle('is-active', (btn.dataset.pickModel || '') === cur)
  })
}

function updatePromptCounts() {
  const map = {
    global_prefix: 'count-prompt-global',
    analyze: 'count-prompt-analyze',
    run: 'count-prompt-run',
    review: 'count-prompt-review',
    resume: 'count-prompt-resume'
  }
  for (const [key, id] of Object.entries(map)) {
    const el = $(id)
    if (el) el.textContent = `${(state.draft.prompts?.[key] || '').length} 字`
  }
}

function populateForm() {
  const d = state.draft
  $('field-default-model').value = d.default_model || ''
  $('field-model-analyze').value = d.models?.analyze || ''
  $('field-model-run').value = d.models?.run || ''
  $('field-model-review').value = d.models?.review || ''
  document.querySelectorAll('input[name="reasoning_effort"]').forEach((r) => {
    r.checked = r.value === (d.reasoning_effort || '')
  })
  $('field-profile').value = d.profile || ''
  $('field-sandbox').value = d.default_sandbox || 'workspace-write'
  $('field-timeout-analyze').value = String(d.timeouts?.analyze_sec ?? 180)
  $('field-timeout-run').value = String(d.timeouts?.run_sec ?? 300)
  $('field-timeout-review').value = String(d.timeouts?.review_sec ?? 180)
  $('field-max-chars').value = String(d.max_output_chars ?? 6000)

  $('field-prompt-global').value = d.prompts?.global_prefix || ''
  $('field-prompt-analyze').value = d.prompts?.analyze || ''
  $('field-prompt-run').value = d.prompts?.run || ''
  $('field-prompt-review').value = d.prompts?.review || ''
  $('field-prompt-resume').value = d.prompts?.resume || ''

  updateChipsActive()
  updatePromptCounts()
  document.querySelectorAll('#settings-form input, #settings-form select, #settings-form textarea').forEach((el) => {
    el.setAttribute('aria-invalid', 'false')
    el.classList.remove('user-invalid-fallback')
    linkError(el, false)
  })
  updateDirtyState()
}

function readDraftFromDom() {
  const effortChecked = document.querySelector('input[name="reasoning_effort"]:checked')
  state.draft = {
    version: 1,
    default_model: $('field-default-model').value.trim(),
    models: {
      analyze: $('field-model-analyze').value.trim(),
      run: $('field-model-run').value.trim(),
      review: $('field-model-review').value.trim()
    },
    reasoning_effort: effortChecked ? effortChecked.value : '',
    profile: $('field-profile').value.trim(),
    default_sandbox: $('field-sandbox').value,
    timeouts: {
      analyze_sec: Number($('field-timeout-analyze').value),
      run_sec: Number($('field-timeout-run').value),
      review_sec: Number($('field-timeout-review').value)
    },
    max_output_chars: Number($('field-max-chars').value),
    prompts: {
      global_prefix: $('field-prompt-global').value,
      analyze: $('field-prompt-analyze').value,
      run: $('field-prompt-run').value,
      review: $('field-prompt-review').value,
      resume: $('field-prompt-resume').value
    }
  }
}

function updateDirtyState() {
  state.dirty = !isEqual(state.draft, state.saved)
  const saveBtn = $('btn-save')
  if (saveBtn) saveBtn.disabled = state.saving || !state.dirty
  if (!state.saving) {
    if (state.dirty) setStatus('有未保存修改', 'dirty')
    else if (state.statusTone === 'dirty') setStatus('已同步', 'neutral')
  }
}

function markDirty() {
  readDraftFromDom()
  updateChipsActive()
  updatePromptCounts()
  disarmResetConfirm()
  updateDirtyState()
}

function switchTab(tab) {
  state.activeTab = tab
  const isModels = tab === 'models'
  $('tab-models').setAttribute('aria-selected', String(isModels))
  $('tab-prompts').setAttribute('aria-selected', String(!isModels))
  $('panel-models').hidden = !isModels
  $('panel-prompts').hidden = isModels
  disarmResetConfirm()
}

function disarmResetConfirm() {
  if (state.resetConfirmTimer) {
    clearTimeout(state.resetConfirmTimer)
    state.resetConfirmTimer = null
  }
  state.resetConfirmArmed = false
  const btn = $('btn-reset')
  if (btn) {
    btn.textContent = '恢复本页默认'
    btn.classList.remove('btn-danger-soft')
    btn.classList.add('btn-ghost')
  }
}

function applyPayload(payload) {
  if (!payload || typeof payload !== 'object') return
  if (payload.defaults) state.defaults = cloneObj(payload.defaults)
  if (payload.config) {
    state.saved = cloneObj(payload.config)
    state.draft = cloneObj(payload.config)
  }
  if (payload.discovered) state.discovered = payload.discovered
  if (payload.doctor) state.doctor = payload.doctor
  renderStatusPill()
  renderDiscovered()
  populateForm()
  setStatus('已加载当前配置', 'neutral')
}

async function callServerTool(name, args = {}) {
  if (!state.app || !state.connected) {
    throw new Error('当前处于独立预览模式，无法读写配置。')
  }
  const result = await state.app.callServerTool({ name, arguments: args })
  if (result?.structuredContent) return result.structuredContent
  const text = result?.content?.[0]?.text
  if (result?.isError) {
    throw new Error(text || `${name} failed`)
  }
  if (text) {
    try {
      return JSON.parse(text)
    } catch {
      return { text }
    }
  }
  return result
}

async function handleSave() {
  readDraftFromDom()
  const form = $('settings-form')
  if (!form.checkValidity()) {
    const adv = $('advanced-details')
    const firstInvalid = form.querySelector(':invalid')
    if (adv && firstInvalid && adv.contains(firstInvalid)) adv.open = true
    form.querySelectorAll('input, select, textarea').forEach((el) => syncFieldAria(el, false))
    if (firstInvalid) {
      firstInvalid.focus()
      if (firstInvalid.dataset.error) {
        const errEl = document.getElementById(firstInvalid.dataset.error)
        if (errEl) announce(errEl.textContent.trim())
      }
    }
    setStatus('请修正标红的参数范围', 'err')
    return
  }

  if (!state.connected) {
    state.saved = cloneObj(state.draft)
    updateDirtyState()
    setStatus('预览模式：已模拟保存', 'ok')
    return
  }

  state.saving = true
  $('btn-save').disabled = true
  setStatus('正在保存…', 'neutral')
  try {
    const res = await callServerTool('codex_ui_save_config', { config: state.draft })
    if (res?.config) {
      state.saved = cloneObj(res.config)
      state.draft = cloneObj(res.config)
      populateForm()
    }
    setStatus('已保存，下次调用立即生效', 'ok')
    announce('配置已保存')
  } catch (err) {
    setStatus(`保存失败：${err.message || err}`, 'err')
  } finally {
    state.saving = false
    updateDirtyState()
  }
}

async function handleResetSection() {
  if (!state.resetConfirmArmed) {
    state.resetConfirmArmed = true
    const btn = $('btn-reset')
    btn.textContent = state.activeTab === 'models' ? '确认重置模型？' : '确认重置提示词？'
    btn.classList.remove('btn-ghost')
    btn.classList.add('btn-danger-soft')
    state.resetConfirmTimer = setTimeout(disarmResetConfirm, 4000)
    return
  }
  disarmResetConfirm()
  const section = state.activeTab === 'models' ? 'models' : 'prompts'
  if (!state.connected) {
    if (section === 'models') {
      state.draft.default_model = state.defaults.default_model
      state.draft.models = cloneObj(state.defaults.models)
      state.draft.reasoning_effort = state.defaults.reasoning_effort
      state.draft.profile = state.defaults.profile
      state.draft.default_sandbox = state.defaults.default_sandbox
      state.draft.timeouts = cloneObj(state.defaults.timeouts)
      state.draft.max_output_chars = state.defaults.max_output_chars
    } else {
      state.draft.prompts = cloneObj(state.defaults.prompts)
    }
    state.saved = cloneObj(state.draft)
    populateForm()
    setStatus('已恢复本页默认值', 'ok')
    return
  }

  setStatus('正在重置…', 'neutral')
  try {
    const res = await callServerTool('codex_ui_reset_config', { section })
    if (res?.config) {
      state.saved = cloneObj(res.config)
      state.draft = cloneObj(res.config)
      populateForm()
    }
    setStatus(section === 'models' ? '模型配置已恢复默认' : '提示词已恢复默认', 'ok')
    announce('已恢复默认')
  } catch (err) {
    setStatus(`重置失败：${err.message || err}`, 'err')
  }
}

async function handleProbe() {
  if (state.probing) return
  state.probing = true
  const btn = $('btn-probe')
  btn.disabled = true
  btn.textContent = '探测中…'
  setProbeBanner('正在执行只读连通探测（codex exec）…', '')
  try {
    const model = $('field-default-model').value.trim() || undefined
    const res = await callServerTool('codex_ui_probe', { model })
    state.doctor = res
    renderStatusPill()
    if (res?.found && res?.probe_ok) {
      const sec = res.probe_latency_ms ? `${(res.probe_latency_ms / 1000).toFixed(1)}s` : ''
      const usedModel = res.probe_model || ''
      setProbeBanner(`连通正常 · ${usedModel}${sec ? ` · ${sec}` : ''} · 回复：${res.probe_reply || 'OK'}`, 'ok')
    } else {
      setProbeBanner(`连通失败：${res?.probe_error || res?.reason || '未知错误'}`, 'err')
    }
  } catch (err) {
    setProbeBanner(`探测出错：${err.message || err}`, 'err')
  } finally {
    state.probing = false
    btn.disabled = false
    btn.textContent = '测试连通'
  }
}

function bindEvents() {
  $('tab-models').addEventListener('click', () => switchTab('models'))
  $('tab-prompts').addEventListener('click', () => switchTab('prompts'))
  $('btn-save').addEventListener('click', handleSave)
  $('btn-reset').addEventListener('click', handleResetSection)
  $('btn-probe').addEventListener('click', handleProbe)
  $('btn-dismiss-probe').addEventListener('click', () => setProbeBanner('', ''))
  $('btn-clear-default-model').addEventListener('click', () => {
    $('field-default-model').value = ''
    markDirty()
  })

  document.querySelectorAll('[data-reset-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.resetPrompt
      const defVal = state.defaults.prompts?.[key] ?? ''
      state.draft.prompts[key] = defVal
      const idMap = {
        global_prefix: 'field-prompt-global',
        analyze: 'field-prompt-analyze',
        run: 'field-prompt-run',
        review: 'field-prompt-review',
        resume: 'field-prompt-resume'
      }
      const field = $(idMap[key])
      if (field) field.value = defVal
      updatePromptCounts()
      updateDirtyState()
    })
  })

  const form = $('settings-form')
  form.addEventListener('input', (e) => {
    markDirty()
    if (e.target.hasAttribute('aria-invalid')) syncFieldAria(e.target, false)
  })
  form.addEventListener('change', (e) => {
    markDirty()
    syncFieldAria(e.target, true)
  })
  form.addEventListener(
    'blur',
    (e) => {
      if (e.target?.matches?.('input[type="number"]')) syncFieldAria(e.target, true)
    },
    true
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    handleSave()
  })

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault()
      if (!state.saving && state.dirty) handleSave()
    }
  })
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function escapeAttr(str) {
  return escapeHtml(str).replaceAll("'", '&#39;')
}

async function boot() {
  buildShell()
  bindEvents()

  // Standalone browser preview fallback
  if (window.parent === window) {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (mq) {
      syncThemeDom(mq.matches ? 'dark' : 'light')
      mq.addEventListener('change', (ev) => syncThemeDom(ev.matches ? 'dark' : 'light'))
    }
    state.discovered = {
      config_default_model: 'gpt-6.3-astra',
      config_reasoning_effort: 'high',
      profiles: [],
      suggested_models: [
        { slug: 'gpt-6.3-astra', display_name: 'gpt-6.3-astra (config.toml)', source: 'config' },
        { slug: 'gpt-5.5', display_name: 'GPT-5.5', source: 'cache' },
        { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4-Mini', source: 'cache' }
      ]
    }
    renderStatusPill()
    renderDiscovered()
    populateForm()
    setStatus('独立预览模式', 'neutral')
    return
  }

  let gotInitialResult = false
  const app = new App({ name: 'Codex Bridge', version: '1.1.0' }, {})
  state.app = app

  // Register handlers BEFORE connect() so no notification is missed.
  app.ontoolinput = () => {}
  app.ontoolresult = (result) => {
    if (result?.structuredContent?.config) {
      gotInitialResult = true
      applyPayload(result.structuredContent)
    }
  }
  app.onhostcontextchanged = (ctx) => applyHostContext(ctx)

  try {
    await app.connect()
    state.connected = true
    applyHostContext(app.getHostContext())
    renderStatusPill()

    if (!gotInitialResult) {
      const payload = await callServerTool('codex_ui_get_config', {})
      applyPayload(payload)
    }
  } catch (err) {
    setStatus(`连接失败：${err?.message || err}`, 'err')
  }
}

boot()
