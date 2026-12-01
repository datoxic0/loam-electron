'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { AirLLMClient, normaliseModelName } = require('../src/airllm.cjs')

test('AirLLM model label is stable for Hugging Face IDs and Windows paths', () => {
  assert.equal(normaliseModelName('Qwen/Qwen2.5-1.5B-Instruct'), 'airllm:Qwen2.5-1.5B-Instruct')
  assert.equal(normaliseModelName('C:\\models\\tiny-model\\'), 'airllm:tiny-model')
})

test('TEST-031 AirLLM client validates the bridge and consumes status plus streamed deltas', async () => {
  const events = []
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) return new Response(JSON.stringify({ ok: true, airllmAvailable: true }), { status: 200 })
    return new Response([
      JSON.stringify({ type: 'status', message: 'Loading layers' }),
      JSON.stringify({ type: 'delta', text: 'small ' }),
      JSON.stringify({ type: 'delta', text: 'laptop model' }),
      JSON.stringify({ type: 'done' }),
    ].join('\n') + '\n', { status: 200, headers: { 'content-type': 'application/x-ndjson' } })
  }
  const client = new AirLLMClient({ model: 'Qwen/Qwen2.5-1.5B-Instruct', fetchImpl, baseUrl: 'http://127.0.0.1:12345' })
  assert.equal((await client.checkConnection()).connected, true)
  assert.equal((await client.listModels())[0].name, 'airllm:Qwen2.5-1.5B-Instruct')
  const result = await client.streamChat([{ role: 'user', content: 'Recommend a small model.' }], {
    model: 'airllm:Qwen2.5-1.5B-Instruct',
    onStatus: (status) => events.push(status.message),
    onDelta: (delta) => events.push(delta),
  })
  assert.equal(result.content, 'small laptop model')
  assert.deepEqual(events, ['Loading layers', 'small ', 'laptop model'])
  assert.deepEqual(result.toolCalls, [])
})

test('AirLLM rejects tool-call requests instead of silently skipping tools', async () => {
  const client = new AirLLMClient({ model: 'tiny', baseUrl: 'http://127.0.0.1:12345' })
  await assert.rejects(client.streamChat([], { tools: [{ function: { name: 'read_file' } }] }), /does not implement Ollama tool calling/)
})
