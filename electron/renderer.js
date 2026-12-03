'use strict'

const $ = (selector) => document.querySelector(selector)
const elements = {
  title: $('#active-title'), sessionList: $('#session-list'), sessionCount: $('#session-count'), model: $('#model-select'),
  composer: $('#chat-composer'), send: $('#send-button'), stop: $('#stop-button'), messages: $('#message-list'), welcome: $('#welcome'),
  connection: $('#connection-status'), connectionText: $('#connection-text'), workspace: $('#workspace-label'), memory: $('#memory-label'),
  memoryFill: $('#memory-track-fill'), warning: $('#memory-warning'), dialog: $('#settings-dialog'), url: $('#ollama-url'),
  backend: $('#inference-backend'), localPalaceUrl: $('#localpalace-url'),
  cloudSettings: $('#cloud-settings'), cloudProvider: $('#cloud-provider'), cloudApiKey: $('#cloud-api-key'), cloudModelId: $('#cloud-model-id'), cloudKeyStatus: $('#cloud-key-status'), cloudProviderNote: $('#cloud-provider-note'),
  airllmModel: $('#airllm-model'), airllmPython: $('#airllm-python'), airllmSource: $('#airllm-source'),
  reviewPasses: $('#reasoning-passes'),
  settingsError: $('#settings-error'), agentName: $('#agent-name'), systemPrompt: $('#system-prompt'),
}

const state = { sessions: [], session: null, messages: [], models: [], status: null, busy: false, assistantNode: null, modelSize: 0 }

const CLOUD_PROVIDER_NOTES = {
  openrouter: 'OpenRouter offers an automatically routed free model and a changing free catalog. Free model quotas are limited.',
  nvidia: 'NVIDIA hosts selected NIM API models for development. Availability, free quotas, and limits vary by model.',
  tokenrouter: 'TokenRouter has a free gateway tier, but inference usually uses your own upstream provider keys and may incur upstream charges.',
  gemini: 'Google AI Studio offers a free tier for selected Gemini models with account and model quotas; Google states free-tier content may be used to improve its products.',
  groq: 'Groq offers free developer API access with per-model and account rate limits.',
}
function providerLabel(provider) {
  return provider === 'localpalace' ? 'LocalPalace' : provider === 'airllm' ? 'AirLLM' : provider === 'cloud' ? (elements.cloudProvider.selectedOptions[0]?.textContent.split(' · ')[0] || 'Cloud API') : provider === 'ollama' ? 'Ollama' : 'Model provider'
}
function updateProviderSettings() {
  const cloud = elements.backend.value === 'cloud'
  elements.cloudSettings.hidden = !cloud
  $('#tool-permissions').disabled = elements.backend.value === 'airllm'
  elements.cloudProviderNote.textContent = `${CLOUD_PROVIDER_NOTES[elements.cloudProvider.value]} Cloud sends this conversation history and enabled tool requests to the selected provider. Only choose cloud for content you are willing to send off this device. Loam never silently switches providers.`
  const configured = state.status?.settings?.cloudProvider === elements.cloudProvider.value && state.status?.settings?.cloudApiKeyConfigured
  elements.cloudKeyStatus.textContent = configured ? 'An encrypted key is saved for this provider. Leave blank to keep it.' : 'Keys are encrypted with the operating system credential store and never shown again.'
}

function setConnection(status, message) {
  elements.connection.dataset.state = status
  elements.connectionText.textContent = message
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1 }
  return `${value.toFixed(index ? 1 : 0)} ${units[index]}`
}

function formatTime(value) {
  const time = new Date(value)
  return Number.isNaN(time.valueOf()) ? '' : time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function syncControls() {
  const hasSession = Boolean(state.session)
  const hasModel = Boolean(elements.model.value)
  const ready = hasSession && hasModel && !state.busy
  elements.composer.disabled = !ready
  elements.send.disabled = !ready || !elements.composer.value.trim()
  elements.stop.hidden = !state.busy
  if (!state.busy && hasSession && hasModel && elements.connection.dataset.state === 'connected') elements.composer.disabled = false
}

function updateMemoryEstimate() {
  const available = state.status?.freeMemory || 0
  const required = state.modelSize ? Math.ceil(state.modelSize * 1.25) : 0
  const model = elements.model.value
  const airllmOnTinyHost = state.status?.settings?.inferenceBackend === 'airllm' && state.status.totalMemory <= 4.5 * 1024 ** 3
  if (airllmOnTinyHost) {
    elements.warning.hidden = false
    elements.warning.textContent = 'AirLLM is aimed at GPU VRAM limits and still needs host RAM. This laptop has 4 GB total system memory; switch to a small quantized Ollama model (around 1B parameters) for a practical local setup.'
  } else if (model && available && required > available) {
    elements.warning.hidden = false
    elements.warning.textContent = `Memory heads up: this model is ${formatBytes(state.modelSize)} on disk; a rough 1.25× estimate is ${formatBytes(required)}, while ${formatBytes(available)} is currently free. Actual use varies by model and context length.`
  } else {
    elements.warning.hidden = true
  }
}

function renderSessions() {
  elements.sessionList.replaceChildren()
  elements.sessionCount.textContent = String(state.sessions.length)
  if (!state.sessions.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-sessions'
    empty.textContent = 'Your conversations will appear here.'
    elements.sessionList.append(empty)
    return
  }
  for (const session of state.sessions) {
    const button = document.createElement('button')
    button.className = `session-item${state.session?.id === session.id ? ' active' : ''}`
    button.type = 'button'
    button.title = session.title
    const glyph = document.createElement('span')
    glyph.className = 'session-glyph'
    glyph.textContent = '◌'
    const title = document.createElement('span')
    title.textContent = session.title
    button.append(glyph, title)
    button.addEventListener('click', () => openSession(session.id))
    elements.sessionList.append(button)
  }
}

function messageNode(message) {
  const article = document.createElement('article')
  article.className = `message ${message.role}`
  article.dataset.messageId = message.id
  if (message.role === 'assistant') article.dataset.testid = 'assistant-message'
  const avatar = document.createElement('div')
  avatar.className = 'avatar'
  avatar.textContent = message.role === 'assistant' ? 'L' : message.role === 'tool' ? '⌘' : 'Y'
  const body = document.createElement('div')
  body.className = 'message-body'
  const meta = document.createElement('div')
  meta.className = 'message-meta'
  const who = document.createElement('span')
  who.textContent = message.role === 'assistant' ? 'Loam' : message.role === 'tool' ? `Tool · ${message.metadata?.name || ''}` : 'You'
  const time = document.createElement('small')
  time.textContent = formatTime(message.createdAt)
  meta.append(who, time)
  const content = document.createElement('div')
  content.className = 'message-content'
  const toolNames = message.metadata?.tool_calls?.map((call) => call.function?.name).filter(Boolean)
  content.textContent = message.content || message.metadata?.error || (toolNames?.length ? `Requested workspace tools: ${toolNames.join(', ')}. Review each request before allowing it.` : message.metadata?.status === 'streaming' ? (message.metadata?.provider === 'LocalPalace' ? 'Connecting to LocalPalace…' : `Waiting for ${message.metadata?.provider || 'model provider'}…`) : '')
  if (!message.content && message.metadata?.status === 'streaming') content.classList.add('pending')
  body.append(meta, content)
  article.append(avatar, body)
  renderHarnessSummary(message, article)
  return article
}

function renderHarnessSummary(message, article) {
  if (!message?.metadata?.localPalaceTaskId) return
  if (!article) return
  const body = article.querySelector('.message-body')
  if (!body) return
  let summary = body.querySelector('.harness-summary')
  if (!summary) {
    summary = document.createElement('details')
    summary.className = 'harness-summary'
    summary.open = true
    const heading = document.createElement('summary')
    const log = document.createElement('pre')
    log.className = 'harness-log'
    summary.append(heading, log)
    body.append(summary)
  }
  const heading = summary.querySelector('summary')
  const log = summary.querySelector('.harness-log')
  const entries = Array.isArray(message.metadata.harnessOutput) ? message.metadata.harnessOutput : []
  const seconds = Math.max(0, Math.round(Number(message.metadata.localPalaceElapsedMs || 0) / 1000))
  const outcome = message.metadata.status === 'complete' ? 'completed' : message.metadata.status === 'failed' ? 'failed' : message.metadata.status === 'cancelled' ? 'stopped' : 'running'
  heading.textContent = `LocalPalace task ${outcome} · ${entries.length} log entries${seconds ? ` · ${seconds}s` : ''}`
  log.textContent = entries.map((item) => String(item.line || '')).join('\n')
  scrollToBottom()
}

function renderMessages() {
  elements.messages.replaceChildren()
  state.assistantNode = null
  elements.welcome.hidden = state.messages.length > 0
  for (const message of state.messages) {
    const node = messageNode(message)
    elements.messages.append(node)
    if (message.id === state.activeAssistantId) state.assistantNode = node
  }
  scrollToBottom()
}

function scrollToBottom() {
  requestAnimationFrame(() => { $('#conversation').scrollTop = $('#conversation').scrollHeight })
}

async function loadSessions() {
  state.sessions = await window.loam.listSessions()
  renderSessions()
}

async function refreshModels() {
  const keep = state.session?.model || elements.model.value
  try {
    state.models = await window.loam.listModels()
    elements.model.replaceChildren(new Option('Select a model', ''))
    for (const model of state.models) {
      const size = model.size ? ` · ${formatBytes(model.size)}` : ''
      const option = new Option(`${model.name}${size}`, model.name)
      elements.model.add(option)
    }
    if (keep && state.models.some((model) => model.name === keep)) elements.model.value = keep
    else if (state.models.length) elements.model.value = (state.models.find((model) => model.recommended) || state.models[0]).name
    const provider = state.status?.settings?.inferenceBackend || 'localpalace'
    const providerName = providerLabel(provider)
    setConnection('connected', state.models.length ? `${providerName} · ${state.models.length} model${state.models.length === 1 ? '' : 's'}` : `${providerName} connected · no models`)
  } catch (error) {
    state.models = []
    const provider = state.status?.settings?.inferenceBackend || 'localpalace'
    const providerName = providerLabel(provider)
    elements.model.replaceChildren(new Option(`${providerName} unavailable`, ''))
    setConnection('error', `${providerName} unavailable`)
    $('#settings-error').textContent = error.message
  }
  state.modelSize = state.models.find((model) => model.name === elements.model.value)?.size || 0
  updateMemoryEstimate()
  syncControls()
}

async function connect() {
  const provider = state.status?.settings?.inferenceBackend || 'localpalace'
  const providerName = providerLabel(provider)
  setConnection('checking', `Connecting to ${providerName}…`)
  try {
    await window.loam.checkProvider()
    await refreshModels()
    return true
  } catch (error) {
    setConnection('error', `${providerName} unavailable`)
    elements.settingsError.textContent = error.message
    return false
  }
}

async function openSession(sessionId) {
  const session = await window.loam.openSession(sessionId)
  state.session = session
  state.messages = session.messages
  state.activeAssistantId = null
  elements.title.textContent = session.title
  if (session.model && state.models.some((model) => model.name === session.model)) elements.model.value = session.model
  renderSessions()
  renderMessages()
  state.modelSize = state.models.find((model) => model.name === elements.model.value)?.size || 0
  updateMemoryEstimate()
  syncControls()
}

async function newSession() {
  const model = elements.model.value || state.models[0]?.name || ''
  if (!model) {
    elements.dialog.showModal()
    elements.settingsError.textContent = 'Connect a model provider first.'
    return
  }
  const session = await window.loam.createSession({ model })
  state.session = session
  state.messages = []
  state.activeAssistantId = null
  elements.title.textContent = 'New conversation'
  renderSessions()
  renderMessages()
  elements.composer.focus()
  syncControls()
}

async function sendMessage() {
  if (!state.session || state.busy) return
  const content = elements.composer.value.trim()
  if (!content) return
  state.busy = true
  elements.composer.value = ''
  elements.composer.style.height = 'auto'
  syncControls()
  try {
    const result = await window.loam.sendMessage({ sessionId: state.session.id, text: content })
    if (!result.ok && result.error) showNotice(result.error)
  } catch (error) { showNotice(error.message) }
  finally {
    state.busy = false
    syncControls()
    await loadSessions()
    elements.composer.focus()
  }
}

function showNotice(text) {
  const node = document.createElement('div')
  node.className = 'tool-card'
  node.textContent = text
  elements.messages.append(node)
  scrollToBottom()
}

function openSettings() {
  elements.settingsError.textContent = ''
  if (state.status?.settings) {
    elements.backend.value = state.status.settings.inferenceBackend || 'localpalace'
    elements.cloudProvider.value = state.status.settings.cloudProvider || 'openrouter'
    elements.cloudApiKey.value = ''
    elements.cloudModelId.value = state.status.settings.cloudModelId || ''
    updateProviderSettings()
    elements.localPalaceUrl.value = state.status.settings.localPalaceBaseUrl || 'http://127.0.0.1:8000'
    elements.url.value = state.status.settings.ollamaBaseUrl
    elements.airllmModel.value = state.status.settings.airllmModel || ''
    elements.airllmPython.value = state.status.settings.airllmPython || 'python'
    elements.airllmSource.value = state.status.settings.airllmSourcePath || ''
    elements.agentName.value = state.status.settings.agentName || 'Loam'
    elements.systemPrompt.value = state.status.settings.systemPrompt || ''
    elements.reviewPasses.value = String(state.status.settings.reasoningPasses || 1)
    document.querySelectorAll('.permission-list input[type="checkbox"]').forEach((input) => {
      input.checked = state.status.settings.allowedTools.includes(input.value)
    })
  }
  elements.dialog.showModal()
}

async function saveSettings() {
  elements.settingsError.textContent = ''
  try {
    const allowedTools = [...document.querySelectorAll('.permission-list input[type="checkbox"]:checked')].map((input) => input.value)
    const settings = await window.loam.saveSettings({
      inferenceBackend: elements.backend.value,
      cloudProvider: elements.cloudProvider.value,
      cloudApiKey: elements.cloudApiKey.value,
      cloudModelId: elements.cloudModelId.value,
      localPalaceBaseUrl: elements.localPalaceUrl.value,
      ollamaBaseUrl: elements.url.value,
      airllmModel: elements.airllmModel.value,
      airllmPython: elements.airllmPython.value,
      airllmSourcePath: elements.airllmSource.value,
      reasoningPasses: Number(elements.reviewPasses.value),
      agentName: elements.agentName.value,
      systemPrompt: elements.systemPrompt.value,
      allowedTools,
    })
    state.status.settings = settings
    elements.cloudApiKey.value = ''
    updateProviderSettings()
    elements.dialog.close()
    await connect()
  } catch (error) { elements.settingsError.textContent = error.message }
}

$('#new-session').addEventListener('click', () => newSession().catch((error) => showNotice(error.message)))
$('#compression-button').addEventListener('click', () => { $('#compression-result').textContent = ''; $('#compression-dialog').showModal() })
$('#close-compression').addEventListener('click', () => $('#compression-dialog').close())
$('#compress-file').addEventListener('click', async () => {
  const resultNode = $('#compression-result')
  resultNode.textContent = 'Choose a source file and a new .lac output path…'
  try {
    const result = await window.loam.compressFile()
    if (!result) { resultNode.textContent = ''; return }
    const percent = result.inputBytes ? `${(100 * result.ratio).toFixed(1)}% of the input size` : 'empty input'
    resultNode.textContent = `Saved ${result.outputPath} · ${formatBytes(result.inputBytes)} → ${formatBytes(result.outputBytes)} (${percent}).`
  } catch (error) { resultNode.textContent = error.message }
})
$('#decompress-file').addEventListener('click', async () => {
  const resultNode = $('#compression-result')
  resultNode.textContent = 'Choose a .lac archive and a new output path…'
  try {
    const result = await window.loam.decompressFile()
    if (!result) { resultNode.textContent = ''; return }
    resultNode.textContent = `Restored ${result.outputPath} · ${formatBytes(result.archiveBytes)} → ${formatBytes(result.outputBytes)}; checksum verified.`
  } catch (error) { resultNode.textContent = error.message }
})
$('#gguf-button').addEventListener('click', async () => {
  try {
    const report = await window.loam.inspectGguf()
    if (!report) return
    $('#gguf-title').textContent = report.name || report.fileName
    const values = [
      ['File size', `${report.sizeGiB} GiB (${formatBytes(report.sizeBytes)})`],
      ['Quantization', report.quantization || 'Not declared'],
      ['Model size label', report.sizeLabel || 'Not declared'],
      ['Parameter count', report.parameterCount ? report.parameterCount.toLocaleString() : 'Not declared in header'],
      ['Architecture', report.architecture || 'Not declared'],
      ['Context length', report.contextLength ? `${report.contextLength.toLocaleString()} tokens` : 'Not declared'],
      ['GGUF version', String(report.version)],
      ['Estimated weight RAM', formatBytes(report.estimatedRamBytes)],
      ['Currently free', report.freeMemoryBytes ? formatBytes(report.freeMemoryBytes) : 'Unknown'],
    ]
    const reportRoot = $('#gguf-report')
    reportRoot.replaceChildren()
    for (const [label, value] of values) {
      const row = document.createElement('div')
      row.className = 'gguf-row'
      const name = document.createElement('span')
      name.textContent = label
      const text = document.createElement('strong')
      text.textContent = value
      row.append(name, text)
      reportRoot.append(row)
    }
    const verdict = document.createElement('div')
    verdict.className = `gguf-verdict ${report.likelyFits === null ? 'unknown' : report.likelyFits ? 'fits' : 'exceeds'}`
    verdict.textContent = report.likelyFits === null ? 'RAM fit is unknown' : report.likelyFits ? 'Likely fits in currently free system RAM' : 'Likely exceeds currently free system RAM'
    reportRoot.append(verdict)
    $('#gguf-dialog').showModal()
  } catch (error) { showNotice(error.message) }
})
$('#close-gguf').addEventListener('click', () => $('#gguf-dialog').close())
$('#close-gguf-bottom').addEventListener('click', () => $('#gguf-dialog').close())
$('#gguf-dialog').addEventListener('click', (event) => { if (event.target === $('#gguf-dialog')) $('#gguf-dialog').close() })
$('#settings-button').addEventListener('click', openSettings)
elements.backend.addEventListener('change', () => {
  updateProviderSettings()
  elements.settingsError.textContent = ''
  if (elements.backend.value === 'airllm' && state.status?.totalMemory <= 4.5 * 1024 ** 3) {
    elements.settingsError.textContent = 'This laptop has 4 GB total RAM. AirLLM may exhaust host memory; a small Q4 Ollama model is the recommended path.'
  }
})
elements.cloudProvider.addEventListener('change', updateProviderSettings)
$('#workspace-chip').addEventListener('click', () => $('#choose-workspace').click())
$('#choose-workspace').addEventListener('click', async () => {
  const workspace = await window.loam.chooseWorkspace()
  if (workspace) {
    elements.workspace.textContent = workspace
    elements.workspace.title = workspace
    $('#workspace-chip span').textContent = workspace.split(/[\\/]/).filter(Boolean).at(-1) || 'Workspace'
  }
})
$('#save-settings').addEventListener('click', () => saveSettings())
$('#settings-form').addEventListener('submit', (event) => event.preventDefault())
document.querySelectorAll('.close-dialog').forEach((button) => button.addEventListener('click', () => elements.dialog.close()))
elements.dialog.addEventListener('click', (event) => { if (event.target === elements.dialog) elements.dialog.close() })
elements.send.addEventListener('click', () => sendMessage())
elements.composer.addEventListener('input', () => {
  elements.composer.style.height = 'auto'
  elements.composer.style.height = `${Math.min(elements.composer.scrollHeight, 180)}px`
  syncControls()
})
elements.composer.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendMessage() }
})
elements.model.addEventListener('change', async () => {
  state.modelSize = state.models.find((model) => model.name === elements.model.value)?.size || 0
  updateMemoryEstimate()
  if (state.session && elements.model.value) {
    state.session = await window.loam.setSessionModel({ sessionId: state.session.id, model: elements.model.value })
    renderSessions()
  }
  syncControls()
})
$('#stop-button').addEventListener('click', () => { if (state.session) window.loam.cancelResponse(state.session.id) })
document.querySelectorAll('.suggestions button').forEach((button) => button.addEventListener('click', () => {
  elements.composer.value = button.dataset.prompt || ''
  elements.composer.dispatchEvent(new Event('input', { bubbles: true }))
  elements.composer.focus()
}))

window.loam.onSessionsChanged((sessions) => { state.sessions = sessions; renderSessions() })
window.loam.onUserSaved(({ sessionId, message }) => {
  if (state.session?.id !== sessionId) return
  state.messages.push(message)
  renderMessages()
})
window.loam.onAssistantStart(({ sessionId, message }) => {
  if (state.session?.id !== sessionId) return
  state.activeAssistantId = message.id
  state.messages.push(message)
  renderMessages()
})
window.loam.onDelta(({ sessionId, messageId, delta }) => {
  if (state.session?.id !== sessionId) return
  const message = state.messages.find((item) => item.id === messageId)
  if (!message) return
  message.content += delta
  const node = elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"] .message-content`)
  if (node) { node.textContent = message.content; node.classList.remove('pending') }
  scrollToBottom()
})
window.loam.onChatReplace(({ sessionId, messageId, content }) => {
  if (state.session?.id !== sessionId) return
  const message = state.messages.find((item) => item.id === messageId)
  if (message) message.content = String(content || '')
  const node = elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"] .message-content`)
  if (node) {
    node.textContent = String(content || (state.busy ? 'Preparing next review pass…' : ''))
    node.classList.toggle('pending', !content && state.busy)
  }
  scrollToBottom()
})
window.loam.onChatStatus(({ sessionId, messageId, message }) => {
  if (state.session?.id !== sessionId) return
  const node = elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"] .message-content`)
  if (node && !state.messages.find((item) => item.id === messageId)?.content) {
    node.textContent = message
    node.classList.add('pending')
  }
})
window.loam.onProviderProgress(({ message }) => setConnection('checking', message))
window.loam.onAssistantFinish(({ sessionId, messageId, status, error, metadata }) => {
  if (state.session?.id !== sessionId) return
  const message = state.messages.find((item) => item.id === messageId)
  if (message) message.metadata = { ...message.metadata, ...(metadata || {}), status }
  if (error && message?.content) message.content += `\n\n${error}`
  else if (error && message) message.metadata.error = error
  if (error) {
    const node = elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"] .message-content`)
    if (node) { node.textContent = message?.content || error; node.classList.remove('pending') }
  }
  if (message) renderHarnessSummary(message, elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`))
  state.assistantNode = null
})
window.loam.onHarnessLine(({ sessionId, messageId, taskId, line, kind }) => {
  if (state.session?.id !== sessionId) return
  const message = state.messages.find((item) => item.id === messageId)
  const article = elements.messages.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)
  if (!message || !article) return
  message.metadata = { ...message.metadata, localPalaceTaskId: taskId, harnessOutput: [...(message.metadata.harnessOutput || []), { line, kind }] }
  renderHarnessSummary(message, article)
})
window.loam.onToolEvent((event) => {
  if (state.session?.id !== event.sessionId) return
  const node = document.createElement('div')
  node.className = 'tool-card'
  node.textContent = `${event.name}: ${event.status === 'awaiting-approval' ? 'waiting for your approval in the system dialog' : event.status}`
  elements.messages.append(node)
  scrollToBottom()
})

async function initialize() {
  try {
    state.status = await window.loam.appStatus()
    elements.url.value = state.status.settings.ollamaBaseUrl
    elements.localPalaceUrl.value = state.status.settings.localPalaceBaseUrl || 'http://127.0.0.1:8000'
    elements.backend.value = state.status.settings.inferenceBackend || 'localpalace'
    elements.reviewPasses.value = String(state.status.settings.reasoningPasses || 1)
    elements.workspace.textContent = state.status.workspace || 'No workspace selected'
    if (state.status.workspace) {
      elements.workspace.title = state.status.workspace
      $('#workspace-chip span').textContent = state.status.workspace.split(/[\\/]/).filter(Boolean).at(-1) || 'Workspace'
    }
    const used = state.status.totalMemory - state.status.freeMemory
    elements.memory.textContent = `${formatBytes(state.status.freeMemory)} free of ${formatBytes(state.status.totalMemory)}`
    elements.memoryFill.style.width = `${Math.min(100, Math.round(used / state.status.totalMemory * 100))}%`
    await loadSessions()
    await refreshModels()
    syncControls()
  } catch (error) { setConnection('error', 'Startup error'); showNotice(error.message) }
}

window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); newSession() }
  if ((event.ctrlKey || event.metaKey) && event.key === ',') { event.preventDefault(); openSettings() }
})

initialize()
