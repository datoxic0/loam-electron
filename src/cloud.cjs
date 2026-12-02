'use strict'

const PROVIDERS = Object.freeze({
  openrouter: { label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', free: 'Dynamic free models; account limits apply.', modelPath: '/models?max_price=0', headers: { 'http-referer': 'https://github.com/datoxic0/loam-electron', 'x-title': 'Loam' } },
  nvidia: { label: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', free: 'Free hosted endpoints are available for selected models; model limits vary.', modelPath: '/models' },
  tokenrouter: { label: 'TokenRouter', baseUrl: 'https://api.tokenrouter.io/v1', free: 'Free gateway tier; upstream inference may be billed by your provider keys.', modelPath: '/models' },
  groq: { label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', free: 'Free developer tier with account and model rate limits.', modelPath: '/models' },
  gemini: { label: 'Google Gemini API', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', free: 'AI Studio free tier covers selected models and quotas.', modelPath: '/models' },
})

function assertCloudSafeContent(messages) {
  const text = JSON.stringify(messages)
  const sensitive = [
    /\b(?:api[_ -]?key|access[_ -]?token|password|passphrase|secret|private[_ -]?key)\s*[:=]\s*[^\s,;]{6,}/i,
    /\bsk-or-v1-[A-Za-z0-9_-]{12,}\b/i,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:\d[ -]*?){13,19}\b/,
  ]
  if (sensitive.some((pattern) => pattern.test(text))) {
    throw new Error('This conversation appears to contain a credential or private key. Loam blocked sending it to the cloud; switch to LocalPalace or Ollama, or remove the sensitive text.')
  }
}

class CloudClient {
  constructor(providerId, apiKey, { fetchImpl = fetch } = {}) {
    const config = PROVIDERS[providerId]
    if (!config) throw new Error('Choose a supported cloud provider.')
    if (!String(apiKey || '').trim()) throw new Error(`Add an API key for ${config.label} in Provider settings.`)
    this.providerId = providerId
    this.config = config
    this.apiKey = String(apiKey).trim()
    this.fetch = fetchImpl
  }

  async request(path, options = {}) {
    const controller = AbortSignal.timeout(options.timeoutMs || 30_000)
    const headers = { accept: 'application/json', ...this.config.headers, ...(options.body ? { 'content-type': 'application/json' } : {}) }
    headers[this.config.apiKeyHeader || 'authorization'] = this.config.apiKeyHeader ? this.apiKey : `Bearer ${this.apiKey}`
    let response
    try {
      response = await this.fetch(`${this.config.baseUrl}${path}`, {
        method: options.method || 'GET', headers, signal: options.signal ? AbortSignal.any([options.signal, controller]) : controller,
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      })
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason || error
      throw new Error(`${this.config.label} connection failed: ${error.message}`)
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).replaceAll(this.apiKey, '[redacted]')
      const hint = response.status === 401 || response.status === 403 ? ' Check the API key and account access.' : response.status === 429 ? ' The provider rate limit or quota was reached.' : ''
      const error = new Error(`${this.config.label} returned HTTP ${response.status}.${hint}${detail ? ` ${detail.slice(0, 300)}` : ''}`)
      error.status = response.status
      throw error
    }
    return response
  }

  async listModels() {
    let response
    try { response = await this.request(this.config.modelPath) } catch (error) {
      if (this.providerId === 'nvidia' && error.status === 404) return []
      throw error
    }
    const payload = await response.json()
    if (!Array.isArray(payload.data)) throw new Error(`${this.config.label} model response did not contain a data list.`)
    const models = payload.data.map((item) => ({
      name: String(item.id || ''), size: 0, provider: this.providerId,
      contextLength: Number(item.context_length || item.context_window || 0),
      recommended: this.providerId === 'openrouter' && item.id === 'openrouter/free',
      free: item.pricing ? Number(item.pricing.prompt || 0) === 0 && Number(item.pricing.completion || 0) === 0 : null,
    })).filter((item) => item.name)
    if (this.providerId === 'openrouter' && !models.some((model) => model.name === 'openrouter/free')) {
      models.unshift({ name: 'openrouter/free', size: 0, provider: this.providerId, contextLength: 0, recommended: true, free: true })
    }
    return models.sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.name.localeCompare(b.name)).slice(0, 300)
  }

  async checkConnection() {
    const models = await this.listModels()
    return { connected: true, count: models.length, provider: this.config.label }
  }

  async streamChat(messages, { model, signal, tools = [], onDelta = () => {} } = {}) {
    if (!String(model || '').trim()) throw new Error('Choose a cloud model before sending a message.')
    assertCloudSafeContent(messages)
    const requestMessages = messages.map((message) => {
      if (!Array.isArray(message.tool_calls)) return message
      return { ...message, tool_calls: message.tool_calls.map((call) => ({
        ...call,
        function: { ...call.function, arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments || {}) },
      })) }
    })
    const body = { model, messages: requestMessages, stream: true }
    if (tools.length) body.tools = tools
    const response = await this.request('/chat/completions', { method: 'POST', body, signal, timeoutMs: 3 * 60_000 })
    if (!response.body) throw new Error(`${this.config.label} returned no streaming response body.`)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    let content = ''
    let toolCalls = []
    const argumentBuffers = new Map()
    let usage = { promptTokens: 0, completionTokens: 0 }
    const consumeLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('data:')) return
      const data = trimmed.slice(5).trim()
      if (!data || data === '[DONE]') return
      let chunk
      try { chunk = JSON.parse(data) } catch { throw new Error(`${this.config.label} returned malformed server-sent events.`) }
      if (chunk.error) throw new Error(String(chunk.error.message || chunk.error).replaceAll(this.apiKey, '[redacted]'))
      const choice = chunk.choices?.[0]
      const piece = String(choice?.delta?.content || '')
      if (piece) { content += piece; onDelta(piece) }
      if (Array.isArray(choice?.delta?.tool_calls)) {
        for (const delta of choice.delta.tool_calls) {
          const index = Number.isInteger(delta.index) ? delta.index : toolCalls.length
          const call = toolCalls[index] || { id: delta.id || `call_${index}`, type: 'function', function: { name: '', arguments: {} } }
          call.id = delta.id || call.id
          call.function.name += delta.function?.name || ''
          argumentBuffers.set(index, (argumentBuffers.get(index) || '') + (delta.function?.arguments || ''))
          toolCalls[index] = call
        }
      }
      if (chunk.usage) usage = { promptTokens: Number(chunk.usage.prompt_tokens || 0), completionTokens: Number(chunk.usage.completion_tokens || 0) }
    }
    try {
      while (true) {
        const { value, done } = await reader.read()
        pending += decoder.decode(value || new Uint8Array(), { stream: !done })
        let newline
        while ((newline = pending.indexOf('\n')) >= 0) { consumeLine(pending.slice(0, newline)); pending = pending.slice(newline + 1) }
        if (done) break
      }
      if (pending.trim()) consumeLine(pending)
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally { reader.releaseLock() }
    for (let index = 0; index < toolCalls.length; index += 1) {
      const raw = argumentBuffers.get(index) || '{}'
      try { toolCalls[index].function.arguments = JSON.parse(raw) } catch { throw new Error(`${this.config.label} returned invalid tool arguments.`) }
    }
    return { content, toolCalls, usage }
  }
}

module.exports = { CloudClient, PROVIDERS, assertCloudSafeContent }
