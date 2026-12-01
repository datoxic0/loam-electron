'use strict'

const { isIP } = require('node:net')

function isLocalAddress(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host.endsWith('.local')) return true
  if (isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number)
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
  }
  if (isIP(host) === 6) return host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')
  return false
}

function normalizeBaseUrl(input) {
  let url
  try { url = new URL(String(input || '')) } catch { throw new Error('Enter a valid Ollama URL, such as http://127.0.0.1:11434.') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Ollama URL must use HTTP or HTTPS and cannot include credentials, a query, or a fragment.')
  }
  if (!isLocalAddress(url.hostname)) throw new Error('For this local-only build, Ollama must be on localhost or a private network address.')
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url.toString().replace(/\/$/, '')
}

function recommendModelForMemory(models, { totalMemoryBytes = 0, freeMemoryBytes = 0 } = {}) {
  const candidates = models.filter((model) => !/(embed|embedding|bge|minilm|gte-|e5-|jina-)/i.test(model.name))
  const chatModels = candidates.length ? candidates : models
  if (!chatModels.length) return null
  const fitting = chatModels.filter((model) => model.size > 0 && model.size * 1.25 <= freeMemoryBytes)
  const lowMemoryHost = totalMemoryBytes > 0 && totalMemoryBytes <= 4.5 * 1024 ** 3
  const pool = fitting.length ? fitting : lowMemoryHost ? chatModels : []
  if (!pool.length) return null
  const selected = lowMemoryHost
    ? pool.reduce((best, model) => model.size < best.size ? model : best)
    : pool.reduce((best, model) => model.size > best.size ? model : best)
  return selected.name
}

class OllamaClient {
  constructor(baseUrl, fetchImpl = fetch) {
    this.baseUrl = normalizeBaseUrl(baseUrl)
    this.fetch = fetchImpl
  }

  async _request(path, init = {}) {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(path === '/api/chat' ? 30 * 60_000 : 30_000)])
      : AbortSignal.timeout(30_000)
    const response = await this.fetch(`${this.baseUrl}${path}`, { ...init, signal })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`Ollama returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 400)}` : ''}`)
    }
    return response
  }

  async checkConnection() {
    await this._request('/api/version')
    const models = await this.listModels()
    return { connected: true, count: models.length }
  }

  async listModels() {
    const response = await this._request('/api/tags')
    const data = await response.json()
    if (!Array.isArray(data.models)) throw new Error('Ollama model response did not contain a models list.')
    return data.models.map((model) => ({
      name: String(model.name || model.model || ''),
      size: Number(model.size || 0),
      modifiedAt: model.modified_at || null,
      parameterSize: model.details?.parameter_size || null,
      quantization: model.details?.quantization_level || null,
      family: model.details?.family || null,
    })).filter((model) => model.name)
  }

  async streamChat(messages, { model = this.model, signal, tools = [], onDelta = () => {} } = {}) {
    const response = await this._request('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true, tools }),
      signal: signal || AbortSignal.timeout(30 * 60_000),
    })
    if (!response.body) throw new Error('Ollama did not return a streaming response body.')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let pending = ''
    let content = ''
    let toolCalls = []
    let usage = { promptTokens: 0, completionTokens: 0 }
    const consumeLine = (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let chunk
      try { chunk = JSON.parse(trimmed) } catch { throw new Error('Ollama returned malformed NDJSON.') }
      if (chunk.error) throw new Error(String(chunk.error))
      const piece = String(chunk.message?.content || '')
      if (piece) { content += piece; onDelta(piece) }
      if (Array.isArray(chunk.message?.tool_calls)) toolCalls = mergeToolCalls(toolCalls, chunk.message.tool_calls)
      if (chunk.done) usage = { promptTokens: Number(chunk.prompt_eval_count || 0), completionTokens: Number(chunk.eval_count || 0) }
    }
    try {
      while (true) {
        const { value, done } = await reader.read()
        pending += decoder.decode(value || new Uint8Array(), { stream: !done })
        let newline
        while ((newline = pending.indexOf('\n')) >= 0) {
          consumeLine(pending.slice(0, newline))
          pending = pending.slice(newline + 1)
        }
        if (done) break
      }
      if (pending.trim()) consumeLine(pending)
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally {
      reader.releaseLock()
    }
    return { content, toolCalls, usage }
  }

}

function mergeToolCalls(existing, incoming) {
  const merged = [...existing]
  for (const call of incoming) {
    const index = Number.isInteger(call.index) ? call.index : merged.length
    const current = merged[index] || { id: call.id || `call_${index}`, type: 'function', function: { name: '', arguments: {} } }
    const fn = call.function || {}
    current.id = call.id || current.id
    current.function.name += fn.name || ''
    if (fn.arguments && typeof fn.arguments === 'object') current.function.arguments = fn.arguments
    else if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
      try { current.function.arguments = JSON.parse(fn.arguments) } catch { current.function.arguments = fn.arguments }
    }
    merged[index] = current
  }
  return merged
}

module.exports = { OllamaClient, normalizeBaseUrl, isLocalAddress, mergeToolCalls, recommendModelForMemory }
