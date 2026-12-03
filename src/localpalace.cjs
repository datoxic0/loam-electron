'use strict'

const { isIP } = require('node:net')

function normalizeLocalPalaceUrl(input) {
  let url
  try { url = new URL(String(input || '')) } catch { throw new Error('Enter a valid LocalPalace URL, such as http://127.0.0.1:8000.') }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'))
  if (!['http:', 'https:'].includes(url.protocol) || !loopback || url.username || url.password || url.search || url.hash) {
    throw new Error('LocalPalace must use an HTTP(S) loopback URL without credentials, query, or fragment.')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

class LocalPalaceClient {
  constructor(baseUrl, token = '', { fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.baseUrl = normalizeLocalPalaceUrl(baseUrl)
    this.token = String(token || '').trim()
    this.fetch = fetchImpl
    this.WebSocketImpl = WebSocketImpl
  }

  async request(path, { method = 'GET', body, signal, timeoutMs = 15000 } = {}) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const headers = { accept: 'application/json' }
    if (body !== undefined) headers['content-type'] = 'application/json'
    if (this.token) headers.authorization = `Bearer ${this.token}`
    let response
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method, headers, signal: requestSignal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch (error) {
      if (signal?.aborted) throw signal.reason || new Error('Request cancelled.')
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error(`LocalPalace did not answer ${path} within ${Math.ceil(timeoutMs / 1000)} seconds.`)
      throw new Error(`Cannot reach LocalPalace at ${this.baseUrl}: ${error.message}`)
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      if (response.status === 401) throw new Error('LocalPalace rejected its API token. Check the project .localpalace_token file and restart its web service.')
      throw new Error(`LocalPalace returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 400)}` : ''}`)
    }
    return response.json()
  }

  async health(options) {
    const result = await this.request('/health', options)
    if (result.status !== 'ok' || result.service !== 'localpalace') throw new Error('The service on this port is not LocalPalace.')
    return result
  }

  async ingestAnalyticsRuns(runs) {
    if (!Array.isArray(runs) || !runs.length || runs.length > 100) throw new Error('Analytics batches must contain 1 to 100 runs.')
    return this.request('/api/analytics/runs', { method: 'POST', body: { runs }, timeoutMs: 5000 })
  }

  async checkConnection() {
    await this.health({ timeoutMs: 3000 })
    const tags = await this.request('/api/ollama/tags', { timeoutMs: 10000 })
    if (!tags.online) throw new Error(tags.error || 'LocalPalace is online, but its Ollama provider is unavailable.')
    return { connected: true, count: Array.isArray(tags.models) ? tags.models.length : 0 }
  }

  async listModels() {
    const [tags, hardware] = await Promise.all([
      this.request('/api/ollama/tags', { timeoutMs: 15000 }),
      this.request('/api/hardware', { timeoutMs: 30000 }),
    ])
    if (!tags.online) throw new Error(tags.error || 'LocalPalace cannot reach Ollama.')
    const recommended = hardware?.verdict?.recommended_model || null
    return (Array.isArray(tags.models) ? tags.models : []).map((model) => ({
      name: String(model.name || ''),
      size: Number(model.size_gb || 0) * 1024 ** 3,
      recommended: model.name === recommended,
    })).filter((model) => model.name)
  }

  async createConversation(title, signal) {
    return this.request('/api/conversations', {
      method: 'POST', signal, timeoutMs: 10000,
      body: { title: String(title || 'Loam conversation').slice(0, 72) },
    })
  }

  async runHarness(objective, { model, signal, onTask = () => {}, onLine = () => {}, onStatus = () => {} } = {}) {
    const startedAt = Date.now()
    const task = await this.request('/api/harness/run', {
      method: 'POST', signal, timeoutMs: 15000,
      body: { objective: String(objective || ''), model },
    })
    if (!task?.task_id) throw new Error('LocalPalace did not return a harness task ID.')
    onTask(task.task_id)
    if (!this.WebSocketImpl) throw new Error('This Electron runtime does not provide WebSocket support.')
    const wsUrl = new URL(`/api/harness/stream/${encodeURIComponent(task.task_id)}`, this.baseUrl)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    if (this.token) wsUrl.searchParams.set('token', this.token)
    const socket = new this.WebSocketImpl(wsUrl.href)
    let settled = false
    let timeout
    let statusTimer
    let fallbackStarted = false
    const seenLines = new Map()
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout)
        clearInterval(statusTimer)
        signal?.removeEventListener('abort', abort)
        socket.removeEventListener('open', open)
        socket.removeEventListener('message', message)
        socket.removeEventListener('error', error)
        socket.removeEventListener('close', close)
      }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
        try { socket.close() } catch { /* socket may already be closed */ }
      }
      const emitLine = (line, kind = 'info') => {
        const text = String(line || '').trim()
        if (!text) return
        const key = `${kind}\n${text}`
        seenLines.set(key, (seenLines.get(key) || 0) + 1)
        onLine({ line: text, kind })
        onStatus({ phase: 'harness', elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000), message: text.slice(0, 240) })
      }
      const startHttpFallback = async (streamIssue) => {
        if (fallbackStarted || settled) return
        fallbackStarted = true
        try { socket.close() } catch { /* already closed */ }
        onStatus({ phase: 'harness', elapsedSeconds: Math.floor((Date.now() - startedAt) / 1000), message: 'Stream disconnected; checking the LocalPalace task record…' })
        let failures = 0
        let lastError = null
        try {
          while (!settled) {
            try {
              const snapshot = await this.request(`/api/harness/task/${encodeURIComponent(task.task_id)}`, { signal, timeoutMs: 5000 })
              failures = 0
              lastError = null
              for (const item of Array.isArray(snapshot.output) ? snapshot.output : []) {
                const kind = String(item.kind || 'info')
                const line = String(item.line || '').trim()
                const key = `${kind}\n${line}`
                const alreadySeen = seenLines.get(key) || 0
                if (alreadySeen) seenLines.set(key, alreadySeen - 1)
                else emitLine(line, kind)
              }
              if (snapshot.done) {
                if (snapshot.status !== 'completed') throw new Error(String(snapshot.error || `LocalPalace task ended with status: ${snapshot.status || 'unknown'}.`))
                finish(resolve, { taskId: task.task_id, content: String(snapshot.result || ''), status: snapshot.status, elapsedMs: Date.now() - startedAt })
                return
              }
            } catch (error) {
              if (settled) return
              if (signal?.aborted) throw signal.reason || error
              lastError = error
              failures += 1
              if (failures >= 3) throw new Error(`WebSocket stream failed (${streamIssue}); task status polling also failed: ${lastError.message}`)
            }
            await new Promise((wait) => setTimeout(wait, 1500))
          }
        } catch (error) {
          finish(reject, error)
        }
      }
      const abort = () => finish(reject, signal.reason || new Error('Response stopped. The LocalPalace task may continue in its task history.'))
      const open = () => onStatus({ phase: 'harness', elapsedSeconds: 0, message: `LocalPalace task ${task.task_id.slice(0, 8)} started.` })
      const error = () => { void startHttpFallback('WebSocket error') }
      const close = (event) => { if (!settled) void startHttpFallback(`WebSocket closed${event?.code ? ` with code ${event.code}` : ''}${event?.reason ? `: ${event.reason}` : ''}`) }
      const message = (event) => {
        let packet
        try { packet = JSON.parse(String(event.data)) } catch { finish(reject, new Error('LocalPalace sent malformed harness data.')); return }
        if (packet.type === 'line') {
          emitLine(packet.line, packet.kind || 'info')
        } else if (packet.type === 'error') finish(reject, new Error(String(packet.error || 'LocalPalace harness failed.')))
        else if (packet.type === 'done') {
          if (packet.status !== 'completed' && packet.status !== 'ok') {
            finish(reject, new Error(String(packet.error || `LocalPalace task ended with status: ${packet.status || 'unknown'}.`)))
            return
          }
          finish(resolve, { taskId: task.task_id, content: String(packet.result || ''), status: packet.status, elapsedMs: Date.now() - startedAt })
        }
      }
      timeout = setTimeout(() => finish(reject, new Error('LocalPalace task is still running after 20 minutes. Check its task history for the latest output.')), 20 * 60_000)
      statusTimer = setInterval(() => {
        const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000)
        onStatus({ phase: 'harness', elapsedSeconds, message: `LocalPalace agent is working · ${elapsedSeconds}s elapsed` })
      }, 5000)
      signal?.addEventListener('abort', abort, { once: true })
      socket.addEventListener('open', open)
      socket.addEventListener('message', message)
      socket.addEventListener('error', error)
      socket.addEventListener('close', close)
      if (signal?.aborted) abort()
    })
  }

  streamChat(conversationId, { content, model, signal, onDelta = () => {}, onStatus = () => {} }) {
    if (!this.WebSocketImpl) return Promise.reject(new Error('This Electron runtime does not provide WebSocket support.'))
    if (!Number.isInteger(Number(conversationId))) return Promise.reject(new Error('LocalPalace conversation ID is invalid.'))
    const wsUrl = new URL(`/api/stream/${Number(conversationId)}`, this.baseUrl)
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
    // LocalPalace WebSockets authenticate with a token query parameter. This URL
    // is loopback-only and is never sent to the renderer or external hosts.
    if (this.token) wsUrl.searchParams.set('token', this.token)
    const socket = new this.WebSocketImpl(wsUrl.href)
    const controller = signal
    const startedAt = Date.now()
    let receivedToken = false
    let settled = false
    let sent = false
    let timeout
    let statusTimer

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout)
        clearInterval(statusTimer)
        controller?.removeEventListener('abort', abort)
        socket.removeEventListener('open', open)
        socket.removeEventListener('message', message)
        socket.removeEventListener('error', error)
        socket.removeEventListener('close', close)
      }
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        cleanup()
        fn(value)
        try { socket.close() } catch { /* socket may not have opened */ }
      }
      const abort = () => finish(reject, controller.reason || new Error('Request cancelled.'))
      const open = () => {
        if (sent) return
        sent = true
        socket.send(JSON.stringify({ type: 'chat', content, model, wing: 'default', mode: 'chat' }))
      }
      const error = () => finish(reject, new Error('LocalPalace WebSocket connection failed. Check that its web service is running.'))
      const close = (event) => {
        if (!settled) finish(reject, new Error(`LocalPalace stream closed before completion${event?.code ? ` (code ${event.code})` : ''}.`))
      }
      const message = (event) => {
        let packet
        try { packet = JSON.parse(String(event.data)) } catch { finish(reject, new Error('LocalPalace sent malformed streaming data.')); return }
        if (packet.type === 'token') {
          const text = String(packet.content || '')
          if (text) { receivedToken = true; onDelta(text) }
        } else if (packet.type === 'user_message') {
          onStatus({ phase: 'inference', elapsedSeconds: 0, message: 'LocalPalace saved the conversation and is waiting for Ollama.' })
        } else if (packet.type === 'error') {
          finish(reject, new Error(String(packet.error || 'LocalPalace inference failed.')))
        } else if (packet.type === 'done') {
          finish(resolve, { messageId: packet.id, content: String(packet.content || ''), model: packet.model || model, filed: Boolean(packet.filed), receivedToken })
        }
      }

      timeout = setTimeout(() => finish(reject, new Error('LocalPalace produced no complete response within 6 minutes. Check its Ollama model load and available memory, then retry with a smaller model.')), 6 * 60_000)
      statusTimer = setInterval(() => {
        const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000)
        onStatus({ phase: receivedToken ? 'streaming' : 'loading', elapsedSeconds, message: receivedToken ? `Receiving LocalPalace response · ${elapsedSeconds}s` : `Waiting for LocalPalace model output · ${elapsedSeconds}s` })
      }, 5000)
      controller?.addEventListener('abort', abort, { once: true })
      socket.addEventListener('open', open)
      socket.addEventListener('message', message)
      socket.addEventListener('error', error)
      socket.addEventListener('close', close)
      if (controller?.aborted) abort()
    })
  }
}

module.exports = { LocalPalaceClient, normalizeLocalPalaceUrl }
