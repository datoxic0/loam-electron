'use strict'

const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, dialog, ipcMain, safeStorage } = require('electron')
const { Store } = require('../src/store.cjs')
const { OllamaClient, normalizeBaseUrl, recommendModelForMemory } = require('../src/ollama.cjs')
const { AirLLMClient } = require('../src/airllm.cjs')
const { TOOL_DEFINITIONS, executeToolCall } = require('../src/tools.cjs')
const { inspectGguf } = require('../src/gguf.cjs')
const { LocalPalaceClient, normalizeLocalPalaceUrl } = require('../src/localpalace.cjs')
const { CloudClient, PROVIDERS } = require('../src/cloud.cjs')
const { ProviderSecretStore } = require('../src/cloud-secrets.cjs')
const { normalizeReviewPasses, buildReviewPrompt, isExplicitFinalAnswer, cleanFinalAnswer } = require('../src/reasoning.cjs')
const { compressFile, decompressFile } = require('../src/adaptive-codec.cjs')

const isSelfCheck = process.argv.includes('--self-check')
if (isSelfCheck && process.env.LOAM_SELF_CHECK_USER_DATA) {
  app.setPath('userData', process.env.LOAM_SELF_CHECK_USER_DATA)
}

let mainWindow
let store
let airllmClientInstance = null
const activeChats = new Map()
let localPalaceStartPromise = null
const MAX_TOOL_ROUNDS = 3
const APP_URL = pathToFileURL(path.join(__dirname, 'index.html')).href

function assertTrustedSender(event) {
  const senderUrl = event.senderFrame?.url
  if (!mainWindow || event.sender !== mainWindow.webContents || !senderUrl || senderUrl !== APP_URL || event.senderFrame.parent !== null) {
    throw new Error('Request rejected: untrusted renderer.')
  }
}

function clientForSettings() {
  return new OllamaClient(store.getSetting('ollamaBaseUrl') || 'http://127.0.0.1:11434')
}

function airllmClient() {
  if (airllmClientInstance) return airllmClientInstance
  const sourcePath = store.getSetting('airllmSourcePath') || path.resolve(__dirname, '..', '..', 'airllm-main')
  airllmClientInstance = new AirLLMClient({
    python: store.getSetting('airllmPython') || 'python',
    model: store.getSetting('airllmModel') || '',
    sourcePath: fs.existsSync(path.join(sourcePath, 'air_llm')) ? sourcePath : '',
  })
  return airllmClientInstance
}

function backendName(backend) {
  return backend === 'localpalace' ? 'LocalPalace' : backend === 'airllm' ? 'AirLLM' : backend === 'cloud' ? (PROVIDERS[store.getSetting('cloudProvider')]?.label || 'Cloud API') : 'Ollama'
}

function inferenceBackend() {
  return store.getSetting('inferenceBackend') || (isSelfCheck ? 'ollama' : 'localpalace')
}

function localPalaceHome() {
  return path.resolve(process.env.LOCALPALACE_HOME || path.resolve(__dirname, '..', '..', 'localpalace'))
}

function localPalaceToken() {
  if (process.env.LOCALPALACE_TOKEN) return process.env.LOCALPALACE_TOKEN.trim()
  try { return fs.readFileSync(path.join(localPalaceHome(), '.localpalace_token'), 'utf8').trim() } catch { return '' }
}

function localPalaceClient() {
  return new LocalPalaceClient(store.getSetting('localPalaceBaseUrl') || 'http://127.0.0.1:8000', localPalaceToken())
}

function providerKeysPath() { return path.join(app.getPath('userData'), 'provider-secrets.json') }
function providerSecretStore() { return new ProviderSecretStore(providerKeysPath(), safeStorage) }
function readProviderKeys() { return providerSecretStore().read() }
function saveProviderKey(provider, key) {
  if (!PROVIDERS[provider]) throw new Error('Choose a supported cloud provider.')
  providerSecretStore().save(provider, key)
}
function cloudClient() {
  const provider = store.getSetting('cloudProvider') || 'openrouter'
  return new CloudClient(provider, readProviderKeys()[provider] || '')
}

async function flushAnalyticsOutbox() {
  if (!store || isSelfCheck) return
  const runs = store.pendingAnalytics(100)
  if (!runs.length) return
  try {
    const client = localPalaceClient()
    await client.health({ timeoutMs: 1000 })
    await client.ingestAnalyticsRuns(runs)
    store.markAnalyticsSent(runs.map((run) => run.run_id))
  } catch { /* Keep the durable outbox for the next best-effort retry. */ }
}

async function ensureLocalPalace() {
  const client = localPalaceClient()
  try { await client.health({ timeoutMs: 1200 }); return client } catch (error) {
    if (error.message === 'The service on this port is not LocalPalace.') throw error
    if (isSelfCheck) throw error
  }

  const home = localPalaceHome()
  if (!fs.existsSync(path.join(home, '__main__.py'))) {
    throw new Error(`LocalPalace is not running. Start it from ${home} or set LOCALPALACE_HOME to its project folder.`)
  }

  if (!localPalaceStartPromise) {
    const baseUrl = store.getSetting('localPalaceBaseUrl') || 'http://127.0.0.1:8000'
    const parsed = new URL(baseUrl)
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '8000')
    const python = process.env.LOCALPALACE_PYTHON || 'python'
    const childEnv = { ...process.env }
    const token = localPalaceToken()
    if (token) childEnv.LOCALPALACE_TOKEN = token
    sendToRenderer('provider:progress', { message: 'Starting LocalPalace and waiting for its Ollama service…' })
    const child = spawn(python, ['-m', 'localpalace', 'web', '--host', parsed.hostname, '--port', port, '--no-open'], {
      cwd: path.dirname(home), env: childEnv, windowsHide: true, detached: true, stdio: 'ignore',
    })
    child.unref()
    localPalaceStartPromise = (async () => {
      let childError = null
      child.once('error', (error) => { childError = error })
      for (let attempt = 0; attempt < 120; attempt += 1) {
        if (childError) throw new Error(`Could not start LocalPalace: ${childError.message}`)
        try { await client.health({ timeoutMs: 900 }); return client } catch { /* service boot and Ollama readiness */ }
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      throw new Error('LocalPalace did not become ready within 2 minutes. Check its Ollama process and model memory, then retry.')
    })().finally(() => { localPalaceStartPromise = null })
  }
  return localPalaceStartPromise
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload)
}

function registerIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedSender(event)
    return fn(...args)
  })

  handle('app:status', async () => ({
    appName: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    totalMemory: os.totalmem(),
    freeMemory: os.freemem(),
    workspace: store.getSetting('workspace') || null,
    settings: {
      inferenceBackend: inferenceBackend(),
      cloudProvider: store.getSetting('cloudProvider') || 'openrouter',
      cloudModelId: (store.getSetting('cloudModelIds') || {})[store.getSetting('cloudProvider') || 'openrouter'] || '',
      cloudApiKeyConfigured: Boolean(readProviderKeys()[store.getSetting('cloudProvider') || 'openrouter']),
      localPalaceBaseUrl: store.getSetting('localPalaceBaseUrl') || 'http://127.0.0.1:8000',
      ollamaBaseUrl: store.getSetting('ollamaBaseUrl') || 'http://127.0.0.1:11434',
      airllmModel: store.getSetting('airllmModel') || '',
      airllmPython: store.getSetting('airllmPython') || 'python',
      airllmSourcePath: store.getSetting('airllmSourcePath') || path.resolve(__dirname, '..', '..', 'airllm-main'),
      reasoningPasses: store.getSetting('reasoningPasses') || 1,
      agentName: store.getSetting('agentName') || 'Loam',
      systemPrompt: store.getSetting('systemPrompt') || 'You are Loam, a careful local coding assistant. Ask before changing files or running commands.',
      allowedTools: store.getSetting('allowedTools') || TOOL_DEFINITIONS.map((tool) => tool.function.name),
    },
  }))

  handle('settings:save', async (settings) => {
    if (!settings || typeof settings !== 'object') throw new Error('Settings are required.')
    const backend = ['localpalace', 'ollama', 'airllm', 'cloud'].includes(settings.inferenceBackend) ? settings.inferenceBackend : 'localpalace'
    const localPalaceBaseUrl = normalizeLocalPalaceUrl(settings.localPalaceBaseUrl || 'http://127.0.0.1:8000')
    const baseUrl = normalizeBaseUrl(settings.ollamaBaseUrl)
    const airllmModel = String(settings.airllmModel || '').trim().slice(0, 500)
    const airllmPython = String(settings.airllmPython || 'python').trim().slice(0, 500) || 'python'
    const airllmSourcePath = String(settings.airllmSourcePath || '').trim().slice(0, 1000)
    const cloudProvider = String(settings.cloudProvider || 'openrouter')
    const cloudModelId = String(settings.cloudModelId || '').trim().slice(0, 300)
    if (!PROVIDERS[cloudProvider]) throw new Error('Choose a supported cloud provider.')
    if (backend === 'cloud' && !String(settings.cloudApiKey || '').trim() && !readProviderKeys()[cloudProvider]) throw new Error(`Add an API key for ${PROVIDERS[cloudProvider].label}.`)
    if (backend === 'airllm' && !airllmModel) throw new Error('Enter a Hugging Face model ID or local AirLLM model directory.')
    const reasoningPasses = normalizeReviewPasses(settings.reasoningPasses ?? 1)
    const agentName = String(settings.agentName || 'Loam').trim().slice(0, 60) || 'Loam'
    const systemPrompt = String(settings.systemPrompt || '').trim()
    if (!systemPrompt || systemPrompt.length > 8000) throw new Error('System prompt must be between 1 and 8,000 characters.')
    const knownTools = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name))
    if (!Array.isArray(settings.allowedTools) || settings.allowedTools.some((tool) => !knownTools.has(tool))) throw new Error('The tool permission list is invalid.')
    airllmClientInstance?.stop()
    airllmClientInstance = null
    saveProviderKey(cloudProvider, settings.cloudApiKey)
    store.setSetting('ollamaBaseUrl', baseUrl)
    store.setSetting('localPalaceBaseUrl', localPalaceBaseUrl)
    store.setSetting('inferenceBackend', backend)
    store.setSetting('cloudProvider', cloudProvider)
    const cloudModelIds = store.getSetting('cloudModelIds') || {}
    if (cloudModelId) cloudModelIds[cloudProvider] = cloudModelId
    else delete cloudModelIds[cloudProvider]
    store.setSetting('cloudModelIds', cloudModelIds)
    store.setSetting('airllmModel', airllmModel)
    store.setSetting('airllmPython', airllmPython)
    store.setSetting('airllmSourcePath', airllmSourcePath)
    store.setSetting('reasoningPasses', reasoningPasses)
    store.setSetting('agentName', agentName)
    store.setSetting('systemPrompt', systemPrompt)
    store.setSetting('allowedTools', [...new Set(settings.allowedTools)])
    return { inferenceBackend: backend, cloudProvider, cloudModelId, cloudApiKeyConfigured: Boolean(readProviderKeys()[cloudProvider]), localPalaceBaseUrl, ollamaBaseUrl: baseUrl, airllmModel, airllmPython, airllmSourcePath, reasoningPasses, agentName, systemPrompt, allowedTools: [...new Set(settings.allowedTools)] }
  })

  handle('provider:models', async () => {
    if (inferenceBackend() === 'localpalace') return (await ensureLocalPalace()).listModels()
    if (inferenceBackend() === 'airllm') return airllmClient().listModels()
    if (inferenceBackend() === 'cloud') {
      const models = await cloudClient().listModels()
      const selected = (store.getSetting('cloudModelIds') || {})[store.getSetting('cloudProvider')]
      if (selected) {
        const match = models.find((model) => model.name === selected)
        if (match) match.recommended = true
        else models.unshift({ name: selected, size: 0, provider: store.getSetting('cloudProvider'), recommended: true })
      }
      return models
    }
    const models = await clientForSettings().listModels()
    const recommended = recommendModelForMemory(models, { totalMemoryBytes: os.totalmem(), freeMemoryBytes: os.freemem() })
    return models.map((model) => ({ ...model, recommended: model.name === recommended }))
  })
  handle('provider:check', async () => inferenceBackend() === 'localpalace' ? (await ensureLocalPalace()).checkConnection() : inferenceBackend() === 'airllm' ? airllmClient().checkConnection() : inferenceBackend() === 'cloud' ? cloudClient().checkConnection() : clientForSettings().checkConnection())
  handle('gguf:inspect', async () => {
    const choice = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'GGUF model', extensions: ['gguf'] }, { name: 'All files', extensions: ['*'] }],
    })
    if (choice.canceled || !choice.filePaths[0]) return null
    return inspectGguf(choice.filePaths[0], os.freemem())
  })
  handle('compression:compress', async () => {
    const source = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] })
    if (source.canceled || !source.filePaths[0]) return null
    const parsed = path.parse(source.filePaths[0])
    const target = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(parsed.dir, `${parsed.name}.lac`),
      filters: [{ name: 'Loam adaptive archive', extensions: ['lac'] }],
    })
    if (target.canceled || !target.filePath) return null
    return compressFile(source.filePaths[0], target.filePath)
  })
  handle('compression:decompress', async () => {
    const source = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: [{ name: 'Loam adaptive archive', extensions: ['lac'] }] })
    if (source.canceled || !source.filePaths[0]) return null
    const parsed = path.parse(source.filePaths[0])
    const target = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(parsed.dir, `${parsed.name}.restored`),
      filters: [{ name: 'Restored file', extensions: ['*'] }],
    })
    if (target.canceled || !target.filePath) return null
    return decompressFile(source.filePaths[0], target.filePath)
  })

  handle('workspace:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory', 'createDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    store.setSetting('workspace', result.filePaths[0])
    return result.filePaths[0]
  })

  handle('session:list', async () => store.listSessions())
  handle('session:create', async ({ model } = {}) => {
    const session = store.createSession({ model: String(model || '').slice(0, 160) || null })
    sendToRenderer('sessions:changed', store.listSessions())
    return { ...session, messages: [] }
  })
  handle('session:set-model', async ({ sessionId, model }) => {
    const session = store.getSession(sessionId)
    if (!session) throw new Error('Session not found.')
    store.setSessionModel(sessionId, String(model || '').slice(0, 160))
    sendToRenderer('sessions:changed', store.listSessions())
    return store.getSession(sessionId)
  })
  handle('session:open', async (sessionId) => {
    const session = store.getSession(sessionId)
    if (!session) throw new Error('Session not found.')
    return { ...session, messages: store.getMessages(sessionId) }
  })
  handle('session:delete', async (sessionId) => {
    if (activeChats.has(sessionId)) throw new Error('Stop the active response before deleting this session.')
    store.deleteSession(sessionId)
    sendToRenderer('sessions:changed', store.listSessions())
    return true
  })

  handle('chat:cancel', async (sessionId) => {
    const active = activeChats.get(sessionId)
    if (!active) return false
    active.controller.abort(new Error('Stopped by user.'))
    return true
  })

  handle('chat:send', async ({ sessionId, text }) => {
    if (activeChats.has(sessionId)) throw new Error('A response is already running for this session.')
    const session = store.getSession(sessionId)
    if (!session) throw new Error('Session not found.')
    const prompt = String(text || '').trim()
    if (!prompt || prompt.length > 40_000) throw new Error('Message must be between 1 and 40,000 characters.')
    if (!session.model) throw new Error('Choose a local model before sending a message.')

    const userMessage = store.addMessage(sessionId, 'user', prompt)
    sendToRenderer('chat:user-saved', { sessionId, message: userMessage })
    sendToRenderer('sessions:changed', store.listSessions())
    const controller = new AbortController()
    const backend = inferenceBackend()
    const state = { controller, backend }
    activeChats.set(sessionId, state)
    const assistantMessage = store.addMessage(sessionId, 'assistant', '', { status: 'streaming', provider: backendName(backend) })
    sendToRenderer('chat:assistant-start', { sessionId, message: assistantMessage })
    let completeText = ''
    const metrics = { run_id: randomUUID(), source: 'loam', backend: backend === 'cloud' ? store.getSetting('cloudProvider') : backend === 'localpalace' ? 'localpalace' : backend, model: session.model, quantization: null, task_type: 'agent_chat', route_db: 'sqlite', started_at: new Date().toISOString(), tool_call_count: 0, tool_calls_valid: null, exit_status: 'ok', error_class: null }
    const startedMs = Date.now()
    const onMetricDelta = () => { if (metrics.ttft_ms == null) metrics.ttft_ms = Date.now() - startedMs }
    const recordUsage = (usage) => {
      if (!usage) return
      metrics.prompt_tokens = (metrics.prompt_tokens || 0) + Number(usage.promptTokens || usage.prompt_tokens || 0)
      metrics.completion_tokens = (metrics.completion_tokens || 0) + Number(usage.completionTokens || usage.completion_tokens || 0)
    }

    try {
      if (backend === 'localpalace') {
        const client = await ensureLocalPalace()
        const mappings = store.getSetting('localPalaceSessionIds') || {}
        let remoteConversationId = mappings[sessionId]
        if (!remoteConversationId) {
          sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, message: 'Creating a LocalPalace conversation…' })
          const remote = await client.createConversation(store.getSession(sessionId)?.title || 'Loam conversation', controller.signal)
          remoteConversationId = remote.id
          mappings[sessionId] = remoteConversationId
          store.setSetting('localPalaceSessionIds', mappings)
        }
        const reasoningPasses = normalizeReviewPasses(store.getSetting('reasoningPasses') || 1)
        let result
        for (let pass = 1; pass <= reasoningPasses; pass += 1) {
          let passPrompt = prompt
          if (pass > 1) {
            const draft = completeText
            passPrompt = buildReviewPrompt(prompt, draft, pass, reasoningPasses)
            completeText = ''
            sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: '' })
            sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, message: `Review pass ${pass} of ${reasoningPasses} · asking LocalPalace to check its draft…` })
          }
          result = await client.streamChat(remoteConversationId, {
            content: passPrompt,
            model: session.model,
            signal: controller.signal,
            onDelta: (delta) => {
              onMetricDelta()
              completeText += delta
              sendToRenderer('chat:delta', { sessionId, messageId: assistantMessage.id, delta })
            },
            onStatus: (status) => sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, ...status }),
          })
          recordUsage(result?.usage)
          if (isExplicitFinalAnswer(completeText)) break
        }
        const finalAnswer = cleanFinalAnswer(completeText)
        if (finalAnswer !== completeText) sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: finalAnswer })
        completeText = finalAnswer
        store.finishMessage(assistantMessage.id, completeText, {
          status: 'complete', provider: 'LocalPalace', localPalaceConversationId: remoteConversationId,
          localPalaceMessageId: result.messageId, filedToMemoryPalace: result.filed, model: result.model, reasoningPasses,
        })
        sendToRenderer('chat:assistant-finish', { sessionId, messageId: assistantMessage.id, status: 'complete' })
        return { ok: true, messageId: assistantMessage.id, provider: 'LocalPalace' }
      }

      if (backend === 'airllm') {
        const client = airllmClient()
        const base = store.getSetting('systemPrompt') || 'You are Loam, a careful local coding assistant.'
        const history = store.getMessages(sessionId)
          .filter((message) => message.id !== assistantMessage.id && ['system', 'user', 'assistant'].includes(message.role))
          .slice(-24)
        const messages = [{ role: 'system', content: base }, ...history.map(({ role, content }) => ({ role, content }))]
        const reasoningPasses = normalizeReviewPasses(store.getSetting('reasoningPasses') || 1)
        let completedPasses = 0
        sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, message: 'Starting AirLLM. The first prompt may download the model and prepare its disk layer cache…' })
        while (true) {
          const result = await client.streamChat(messages, {
            model: session.model,
            signal: controller.signal,
            onDelta: (delta) => {
              onMetricDelta()
              completeText += delta
              sendToRenderer('chat:delta', { sessionId, messageId: assistantMessage.id, delta })
            },
            onStatus: (status) => sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, ...status }),
          })
          recordUsage(result?.usage)
          if (completedPasses >= reasoningPasses - 1 || isExplicitFinalAnswer(completeText)) {
            const finalAnswer = cleanFinalAnswer(completeText)
            if (finalAnswer !== completeText) sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: finalAnswer })
            completeText = finalAnswer
            store.finishMessage(assistantMessage.id, completeText, { status: 'complete', provider: 'AirLLM', model: session.model, reasoningPasses, usage: result.usage })
            sendToRenderer('chat:assistant-finish', { sessionId, messageId: assistantMessage.id, status: 'complete' })
            return { ok: true, messageId: assistantMessage.id, provider: 'AirLLM' }
          }
          messages.push({ role: 'assistant', content: completeText })
          messages.push({ role: 'user', content: buildReviewPrompt(prompt, completeText, completedPasses + 2, reasoningPasses) })
          completedPasses += 1
          store.finishMessage(assistantMessage.id, completeText, { status: 'streaming', provider: 'AirLLM', reasoningPass: completedPasses + 1, reasoningPasses })
          completeText = ''
          sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: '' })
          sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, message: `Review pass ${completedPasses + 1} of ${reasoningPasses} · asking AirLLM to check its draft…` })
        }
      }

      const allowedTools = store.getSetting('allowedTools') || TOOL_DEFINITIONS.map((tool) => tool.function.name)
      const agentName = store.getSetting('agentName') || 'Loam'
      const base = store.getSetting('systemPrompt') || 'You are Loam, a careful local coding assistant. Ask before changing files or running commands.'
      const history = store.getMessages(sessionId).filter((message) => message.id !== assistantMessage.id)
      const messages = [{ role: 'system', content: `${base}\n\nAgent: ${agentName}. Available workspace tools: ${allowedTools.join(', ') || 'none'}.` }, ...history.map(({ role, content, metadata }) => {
        const parsed = metadata && metadata.tool_calls ? { tool_calls: metadata.tool_calls } : {}
        return { role, content, ...parsed }
      })]
      const client = backend === 'cloud' ? cloudClient() : clientForSettings()
      let rounds = 0
      const reasoningPasses = normalizeReviewPasses(store.getSetting('reasoningPasses') || 1)
      let completedPasses = 0

      while (true) {
        const result = await client.streamChat(messages, {
          model: session.model,
          signal: controller.signal,
          tools: rounds < MAX_TOOL_ROUNDS ? TOOL_DEFINITIONS.filter((tool) => allowedTools.includes(tool.function.name)) : [],
          onDelta: (delta) => {
            onMetricDelta()
            completeText += delta
            sendToRenderer('chat:delta', { sessionId, messageId: assistantMessage.id, delta })
          },
        })
        recordUsage(result?.usage)

        if (!result.toolCalls.length) {
          if (completedPasses < reasoningPasses - 1 && !isExplicitFinalAnswer(completeText)) {
            messages.push({ role: 'assistant', content: completeText })
            messages.push({ role: 'user', content: buildReviewPrompt(prompt, completeText, completedPasses + 2, reasoningPasses) })
            completedPasses += 1
          store.finishMessage(assistantMessage.id, completeText, { status: 'streaming', provider: backendName(backend), reasoningPass: completedPasses + 1, reasoningPasses })
            completeText = ''
            sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: '' })
            sendToRenderer('chat:status', { sessionId, messageId: assistantMessage.id, message: `Review pass ${completedPasses + 1} of ${reasoningPasses} · asking ${backendName(backend)} to check its draft…` })
            continue
          }
          const finalAnswer = cleanFinalAnswer(completeText)
          if (finalAnswer !== completeText) sendToRenderer('chat:replace', { sessionId, messageId: assistantMessage.id, content: finalAnswer })
          completeText = finalAnswer
          store.finishMessage(assistantMessage.id, completeText, { status: 'complete', provider: backendName(backend), reasoningPasses, usage: result.usage })
          sendToRenderer('chat:assistant-finish', { sessionId, messageId: assistantMessage.id, status: 'complete' })
          return { ok: true, messageId: assistantMessage.id }
        }
        if (rounds >= MAX_TOOL_ROUNDS) throw new Error('The model kept requesting tools after the allowed three rounds. Its last response was not executed.')
        metrics.tool_call_count += result.toolCalls.length

        store.finishMessage(assistantMessage.id, completeText, { status: 'tool-calls', provider: backendName(backend), tool_calls: result.toolCalls })
        messages.push({ role: 'assistant', content: completeText, tool_calls: result.toolCalls })
        rounds += 1
        for (const call of result.toolCalls) {
          const toolStartedMs = Date.now()
          const toolResult = await executeToolCall(call, {
            root: store.getSetting('workspace'),
            allowedTools,
            approve: async (summary) => {
              if (isSelfCheck) return true
              const response = await dialog.showMessageBox(mainWindow, {
                type: 'warning',
                title: `Allow ${summary.name}?`,
                message: summary.title,
                detail: `${summary.description}\n\nWorkspace: ${summary.workspace || 'not selected'}\n\nArguments:\n${JSON.stringify(summary.arguments, null, 2)}`,
                buttons: ['Deny', 'Allow once'],
                defaultId: 0,
                cancelId: 0,
                noLink: true,
              })
              return response.response === 1
            },
            onProgress: (value) => sendToRenderer('chat:tool', { sessionId, ...value }),
          })
          metrics.tool_exec_ms = (metrics.tool_exec_ms || 0) + (Date.now() - toolStartedMs)
          store.addMessage(sessionId, 'tool', toolResult.output, { name: call.function.name, tool_call_id: call.id, ok: toolResult.ok })
          messages.push({ role: 'tool', tool_call_id: call.id, content: toolResult.output })
        }
      const next = store.addMessage(sessionId, 'assistant', '', { status: 'streaming', provider: backendName(backend) })
        // A completed tool-call message and the next streamed answer remain separately auditable.
        Object.assign(assistantMessage, next)
        completeText = ''
        sendToRenderer('chat:assistant-start', { sessionId, message: next })
      }
    } catch (error) {
      const cancelled = controller.signal.aborted
      metrics.exit_status = cancelled ? 'cancelled' : 'failed'
      metrics.error_class = String(error?.name || 'Error').slice(0, 128)
      const status = cancelled ? 'cancelled' : 'failed'
      const detail = cancelled ? 'Response stopped.' : (error.message || 'The local model request failed.')
      const existing = store.getMessage(assistantMessage.id)
      if (existing && existing.metadata?.status === 'streaming') store.finishMessage(assistantMessage.id, completeText, { status, error: detail })
      sendToRenderer('chat:assistant-finish', { sessionId, messageId: assistantMessage.id, status, error: detail })
      return { ok: false, error: detail }
    } finally {
      metrics.completed_at = new Date().toISOString()
      metrics.total_ms = Date.now() - startedMs
      try { store.enqueueAnalytics(metrics); void flushAnalyticsOutbox() } catch { /* Metrics never affect chat completion. */ }
      activeChats.delete(sessionId)
    }
  })
}

function runRendererSelfCheck() {
  const baseUrl = process.env.LOAM_SELF_CHECK_BASE_URL
  if (!isSelfCheck || !baseUrl) return
  mainWindow.webContents.once('did-finish-load', async () => {
    try {
      const escaped = JSON.stringify(baseUrl)
      const sendPoint = await mainWindow.webContents.executeJavaScript(`(async () => {
        const waitFor = async (predicate, timeoutMs = 8000) => {
          const started = Date.now();
          while (Date.now() - started < timeoutMs) { if (predicate()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
          throw new Error('Timed out waiting for UI condition.');
        };
        document.querySelector('#settings-button').click();
        const input = document.querySelector('#ollama-url');
        input.value = ${escaped};
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#save-settings').click();
        await waitFor(() => document.querySelector('#connection-status')?.dataset.state === 'connected');
        document.querySelector('#new-session').click();
        await waitFor(() => document.querySelector('#chat-composer'));
        const model = document.querySelector('#model-select');
        model.value = 'loam-self-check';
        model.dispatchEvent(new Event('change', { bubbles: true }));
        const composer = document.querySelector('#chat-composer');
        const sendButton = document.querySelector('#send-button');
        window.__loamSendClickCount = 0;
        sendButton.addEventListener('click', () => window.__loamSendClickCount++);
        composer.value = 'Reply with the local self-check phrase.';
        composer.dispatchEvent(new Event('input', { bubbles: true }));
        const rect = sendButton.getBoundingClientRect();
        return {
          x: Math.round(rect.x + rect.width / 2),
          y: Math.round(rect.y + rect.height / 2),
          memoryWarning: !document.querySelector('#memory-warning').hidden,
          memoryLabel: document.querySelector('#memory-label').textContent,
        };
      })()`, true)
      mainWindow.show()
      mainWindow.focus()
      mainWindow.webContents.focus()
      mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x: sendPoint.x, y: sendPoint.y })
      mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x: sendPoint.x, y: sendPoint.y, button: 'left', clickCount: 1 })
      mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x: sendPoint.x, y: sendPoint.y, button: 'left', clickCount: 1 })
      await new Promise((resolve) => setTimeout(resolve, 100))
      const outcome = await mainWindow.webContents.executeJavaScript(`(async () => {
        const waitFor = async (predicate, timeoutMs = 8000) => {
          const started = Date.now();
          while (Date.now() - started < timeoutMs) { if (predicate()) return true; await new Promise(resolve => setTimeout(resolve, 25)); }
          throw new Error('Timed out waiting for UI condition.');
        };
        try {
          await waitFor(() => [...document.querySelectorAll('[data-testid="assistant-message"]')].some((node) => node.textContent.includes('Loam local round trip complete')), 10000);
        } catch (error) {
          return {
            error: error.message,
            connection: document.querySelector('#connection-status').dataset.state + ': ' + document.querySelector('#connection-status').textContent.trim(),
            model: document.querySelector('#model-select').value,
            options: [...document.querySelector('#model-select').options].map(option => option.value),
            composerDisabled: document.querySelector('#chat-composer').disabled,
            sendDisabled: document.querySelector('#send-button').disabled,
            settingsDialogOpen: document.querySelector('#settings-dialog').open,
            focusedElement: document.activeElement?.id || document.activeElement?.tagName,
            clickCount: window.__loamSendClickCount,
            sendPoint: ${JSON.stringify(sendPoint)},
            ipcApi: Object.keys(window.loam),
            composerValue: document.querySelector('#chat-composer').value,
            sessionButtons: [...document.querySelectorAll('.session-item')].map(button => button.textContent.trim()),
            renderedMessages: document.querySelector('#message-list').textContent.trim(),
          };
        }
        const assistantMessages = [...document.querySelectorAll('[data-testid="assistant-message"]')];
        return {
          rendered: document.querySelector('#connection-status').textContent.trim(),
          reply: assistantMessages.at(-1).textContent.trim(),
          memoryWarning: !document.querySelector('#memory-warning').hidden,
          memoryLabel: document.querySelector('#memory-label').textContent,
        };
      })()`, true)
      const sessions = store.listSessions()
      const messages = sessions[0] ? store.getMessages(sessions[0].id) : []
      const passed = Boolean(outcome?.reply?.includes('Loam local round trip complete') && outcome.memoryWarning && outcome.memoryLabel.includes('free of') && messages.some((message) => message.role === 'user') && messages.some((message) => message.role === 'tool') && messages.some((message) => message.role === 'assistant' && message.content.includes('Loam local round trip complete')))
      process.stdout.write(`[SELF-CHECK] ${JSON.stringify({ passed, outcome, persistedMessages: messages.length })}\n`)
      if (passed) process.stdout.write('PASS TEST-009 approved tool result returned to the model for its streamed follow-up\n')
      app.exit(passed ? 0 : 1)
    } catch (error) {
      process.stderr.write(`[SELF-CHECK] FAIL ${error.stack || error.message}\n`)
      app.exit(1)
    }
  })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0b0d12',
    title: 'Loam',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== APP_URL) event.preventDefault()
  })
  runRendererSelfCheck()
  mainWindow.loadFile(path.join(__dirname, 'index.html'))
  mainWindow.on('closed', () => { mainWindow = null })
}

app.whenReady().then(() => {
  const analyticsRetry = setInterval(() => { void flushAnalyticsOutbox() }, 60_000)
  analyticsRetry.unref?.()
  store = new Store(path.join(app.getPath('userData'), 'loam.sqlite'))
  if (isSelfCheck) store.setSetting('workspace', app.getPath('userData'))
  registerIpc()
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event) => event.preventDefault())
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  })
  createWindow()
})

app.on('before-quit', () => {
  for (const chat of activeChats.values()) chat.controller.abort(new Error('Application closed.'))
  airllmClientInstance?.stop()
  if (store) store.close()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
