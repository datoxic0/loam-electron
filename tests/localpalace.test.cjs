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
