'use strict'

const path = require('node:path')
const { spawn } = require('node:child_process')
const readline = require('node:readline')

const BRIDGE_PATH = path.resolve(__dirname, '..', 'scripts', 'airllm_bridge.py')

class AirLLMClient {
  constructor({ python = 'python', model, sourcePath = '', fetchImpl = globalThis.fetch, bridgePath = BRIDGE_PATH, baseUrl = null } = {}) {
    this.python = String(python || 'python').trim()
    this.model = String(model || '').trim()
    this.sourcePath = String(sourcePath || '').trim()
    this.fetch = fetchImpl
    this.bridgePath = bridgePath
    this.child = null
    this.baseUrl = baseUrl
    this.starting = null
    this.stderr = ''
  }

  async ensureServer() {
    if (!this.model) throw new Error('Set a Hugging Face model ID or local model folder in Provider settings.')
    if (this.baseUrl) return this.baseUrl
    if (this.starting) return this.starting
    this.starting = new Promise((resolve, reject) => {
      const env = { ...process.env, PYTHONUNBUFFERED: '1' }
      if (this.sourcePath) {
        const pythonPath = path.join(this.sourcePath, 'air_llm')
        env.PYTHONPATH = [pythonPath, env.PYTHONPATH].filter(Boolean).join(path.delimiter)
      }
      let settled = false
      const child = spawn(this.python, ['-u', this.bridgePath, '--host', '127.0.0.1', '--port', '0', '--model', this.model], {
        cwd: path.dirname(this.bridgePath), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.child = child
      const finish = (error, baseUrl) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error && !child.killed) child.kill()
        error ? reject(error) : resolve(baseUrl)
      }
      const lines = readline.createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        try {
          const event = JSON.parse(line)
          if (event.type === 'ready' && Number.isInteger(event.port)) {
            this.baseUrl = `http://127.0.0.1:${event.port}`
            finish(null, this.baseUrl)
          } else if (event.type === 'startup_error') {
            finish(new Error(event.error || 'AirLLM sidecar failed to start.'))
          }
        } catch { /* stdout is reserved for the bridge startup handshake */ }
      })
      child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk.toString()).slice(-4000) })
      child.once('error', (error) => finish(new Error(`Could not start Python AirLLM bridge: ${error.message}`)))
      child.once('exit', (code) => {
        if (this.child === child) { this.child = null; this.baseUrl = null }
        if (!settled) finish(new Error(`AirLLM bridge exited (${code}). ${this.stderr.trim()}`.trim()))
      })
      const timer = setTimeout(() => finish(new Error('AirLLM bridge did not start within 30 seconds. Check Python and the configured model path.')), 30_000)
      timer.unref?.()
    }).finally(() => { this.starting = null })
    return this.starting
  }

  async checkConnection() {
    const baseUrl = await this.ensureServer()
    const response = await this.fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) })
    const health = await response.json()
    if (!response.ok) throw new Error(health.error || `AirLLM bridge returned HTTP ${response.status}.`)
    if (!health.airllmAvailable) {
      throw new Error(`AirLLM dependencies are missing (${(health.missingModules || []).join(', ') || 'unknown'}). Install with: ${this.python} -m pip install airllm==4.0.1`)
    }
    return { connected: true, count: 1 }
  }

  async listModels() {
    await this.checkConnection()
    const name = normaliseModelName(this.model)
    return [{ name, size: 0, modifiedAt: null, parameterSize: null, quantization: 'disk-streamed', family: 'airllm', recommended: true }]
  }

  async streamChat(messages, { model, signal, tools = [], onDelta = () => {}, onStatus = () => {} } = {}) {
    if (tools.length) throw new Error('AirLLM does not implement Ollama tool calling. Switch to Ollama or LocalPalace for workspace tools.')
    const baseUrl = await this.ensureServer()
    const abort = () => this.stop()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) throw signal.reason || new Error('AirLLM generation stopped.')
      const response = await this.fetch(`${baseUrl}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30 * 60_000)]) : AbortSignal.timeout(30 * 60_000),
      })
      if (!response.ok || !response.body) {
        const detail = await response.text().catch(() => '')
        throw new Error(`AirLLM bridge returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 400)}` : ''}`)
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      let content = ''
      const consume = (line) => {
        if (!line.trim()) return
        let event
        try { event = JSON.parse(line) } catch { throw new Error('AirLLM bridge sent malformed NDJSON.') }
        if (event.type === 'error') throw new Error(String(event.error || 'AirLLM generation failed.'))
        if (event.type === 'status') onStatus({ message: String(event.message || 'AirLLM is loading model layers from disk…') })
        if (event.type === 'delta' && event.text) { content += event.text; onDelta(event.text) }
      }
      try {
        while (true) {
          const { value, done } = await reader.read()
          pending += decoder.decode(value || new Uint8Array(), { stream: !done })
          let newline
          while ((newline = pending.indexOf('\n')) >= 0) {
            consume(pending.slice(0, newline))
            pending = pending.slice(newline + 1)
          }
          if (done) break
        }
        if (pending.trim()) consume(pending)
      } catch (error) {
        await reader.cancel().catch(() => {})
        throw error
      } finally { reader.releaseLock() }
      if (!content) throw new Error('AirLLM returned an empty response.')
      return { content, toolCalls: [], usage: null }
    } finally { signal?.removeEventListener('abort', abort) }
  }

  stop() {
    if (this.child && !this.child.killed) this.child.kill()
    this.child = null
    this.baseUrl = null
  }
}

function normaliseModelName(model) {
  return `airllm:${String(model || '').replaceAll('\\', '/').replace(/\/+$/, '').split('/').filter(Boolean).at(-1) || model}`
}

module.exports = { AirLLMClient, BRIDGE_PATH, normaliseModelName }
