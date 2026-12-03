'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { LocalPalaceClient, normalizeLocalPalaceUrl } = require('../src/localpalace.cjs')

test('TEST-028 restricts the LocalPalace API and auth token to loopback URLs', () => {
  assert.equal(normalizeLocalPalaceUrl('http://localhost:8000/'), 'http://localhost:8000')
  assert.throws(() => normalizeLocalPalaceUrl('http://192.168.1.4:8000'), /loopback/)
  assert.throws(() => normalizeLocalPalaceUrl('https://example.com'), /loopback/)
  assert.throws(() => normalizeLocalPalaceUrl('http://user:pass@127.0.0.1:8000'), /loopback/)
})

test('TEST-028 reads LocalPalace Ollama models and honors its budget recommendation', async () => {
  const requests = []
  const client = new LocalPalaceClient('http://127.0.0.1:8000', 'local-test-token', {
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      const payload = url.endsWith('/api/ollama/tags')
        ? { online: true, models: [{ name: 'small', size_gb: 1.5 }, { name: 'large', size_gb: 6 }] }
        : { verdict: { recommended_model: 'small' } }
      return { ok: true, json: async () => payload }
    },
  })
  const models = await client.listModels()
  assert.deepEqual(models.map(({ name, recommended }) => [name, recommended]), [['small', true], ['large', false]])
  assert.equal(Math.round(models[0].size / 1024 ** 3 * 10) / 10, 1.5)
  assert.ok(requests.every((request) => request.options.headers.authorization === 'Bearer local-test-token'))
})

test('TEST-028 streams actual LocalPalace WebSocket tokens and completion', async () => {
  class FakeSocket extends EventTarget {
    constructor(url) {
      super()
      this.url = url
      setImmediate(() => this.dispatchEvent(new Event('open')))
    }
    send(serialized) {
      this.request = JSON.parse(serialized)
      setImmediate(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'user_message' }) }))
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'token', content: 'Local ' }) }))
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'token', content: 'Palace works.' }) }))
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'done', id: 22, content: 'Local Palace works.', model: 'small', filed: true }) }))
      })
    }
    close() {}
  }
  const client = new LocalPalaceClient('http://127.0.0.1:8000', 'token-value', { WebSocketImpl: FakeSocket })
  const deltas = []
  const statuses = []
  const result = await client.streamChat(7, {
    content: 'hello', model: 'small', onDelta: (text) => deltas.push(text), onStatus: (status) => statuses.push(status),
  })
  assert.deepEqual(deltas, ['Local ', 'Palace works.'])
  assert.equal(result.content, 'Local Palace works.')
  assert.equal(result.messageId, 22)
  assert.equal(result.filed, true)
  assert.equal(statuses[0].phase, 'inference')
})

test('LocalPalace harness starts an agent task and streams its complete log and result', async () => {
  let streamUrl = ''
  class HarnessSocket extends EventTarget {
    constructor(url) { super(); streamUrl = url; setImmediate(() => this.dispatchEvent(new Event('open'))) }
    close() {}
  }
  const requests = []
  const client = new LocalPalaceClient('http://127.0.0.1:8000', 'harness-token', {
    fetchImpl: async (url, options) => {
      requests.push({ url, options })
      return { ok: true, json: async () => ({ task_id: 'task-123', status: 'running' }) }
    },
    WebSocketImpl: HarnessSocket,
  })
  const socket = HarnessSocket
  const original = socket.prototype.addEventListener
  socket.prototype.addEventListener = function (type, listener, options) {
    original.call(this, type, listener, options)
    if (type === 'open') setImmediate(() => {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'line', kind: 'info', line: 'Reading project files' }) }))
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'line', kind: 'ok', line: 'FINAL ANSWER: Task successful' }) }))
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'done', status: 'completed', result: 'Task successful' }) }))
    })
  }
  try {
    const lines = []
    const result = await client.runHarness('Create a proof file', { model: 'tiny-model', onLine: (line) => lines.push(line.line) })
    assert.equal(requests[0].url, 'http://127.0.0.1:8000/api/harness/run')
    assert.deepEqual(JSON.parse(requests[0].options.body), { objective: 'Create a proof file', model: 'tiny-model' })
    assert.equal(requests[0].options.headers.authorization, 'Bearer harness-token')
    assert.equal(streamUrl, 'ws://127.0.0.1:8000/api/harness/stream/task-123?token=harness-token')
    assert.deepEqual(lines, ['Reading project files', 'FINAL ANSWER: Task successful'])
    assert.equal(result.content, 'Task successful')
    assert.equal(result.status, 'completed')
  } finally { socket.prototype.addEventListener = original }
})

test('LocalPalace harness recovers task completion over HTTP if the WebSocket drops', async () => {
  class BrokenSocket extends EventTarget {
    constructor() { super(); setImmediate(() => { this.dispatchEvent(new Event('open')); setImmediate(() => this.dispatchEvent(new Event('error'))) }) }
    close() {}
  }
  const requests = []
  const client = new LocalPalaceClient('http://127.0.0.1:8000', '', {
    fetchImpl: async (url) => {
      requests.push(url)
      if (url.endsWith('/api/harness/run')) return { ok: true, json: async () => ({ task_id: 'task-recover', status: 'running' }) }
      return { ok: true, json: async () => ({
        task_id: 'task-recover', status: 'completed', done: true, result: 'File created successfully.', error: null,
        output: [
          { kind: 'info', line: '[tool] write_file(...)' },
          { kind: 'ok', line: 'Wrote 123 bytes to Samkelo.txt' },
          { kind: 'info', line: 'FINAL ANSWER:' },
        ],
      }) }
    },
    WebSocketImpl: BrokenSocket,
  })
  const lines = []
  const result = await client.runHarness('Create a file', { model: 'small', onLine: (item) => lines.push(item.line) })
  assert.ok(requests.includes('http://127.0.0.1:8000/api/harness/task/task-recover'))
  assert.deepEqual(lines, ['[tool] write_file(...)', 'Wrote 123 bytes to Samkelo.txt', 'FINAL ANSWER:'])
  assert.equal(result.content, 'File created successfully.')
  assert.equal(result.status, 'completed')
})
