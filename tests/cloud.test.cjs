'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { CloudClient, PROVIDERS, assertCloudSafeContent } = require('../src/cloud.cjs')

test('cloud provider registry has only fixed HTTPS APIs and explains free-tier limitations', () => {
  assert.deepEqual(Object.keys(PROVIDERS), ['openrouter', 'nvidia', 'tokenrouter', 'groq', 'gemini'])
  assert.ok(Object.values(PROVIDERS).every((provider) => provider.baseUrl.startsWith('https://')))
  assert.match(PROVIDERS.tokenrouter.free, /upstream/i)
})

test('OpenRouter dynamically discovers free models and includes its free auto-router', async () => {
  let request
  const client = new CloudClient('openrouter', 'secret-test-key', {
    fetchImpl: async (url, options) => {
      request = { url, options }
      return { ok: true, json: async () => ({ data: [{ id: 'vendor/free-model', context_length: 32000, pricing: { prompt: '0', completion: '0' } }] }) }
    },
  })
  const models = await client.listModels()
  assert.match(request.url, /models\?max_price=0$/)
  assert.equal(request.options.headers.authorization, 'Bearer secret-test-key')
  assert.equal(models[0].name, 'openrouter/free')
  assert.equal(models.find((model) => model.name === 'vendor/free-model').free, true)
})

test('Gemini OpenAI-compatible API uses bearer key authentication', async () => {
  let headers
  const client = new CloudClient('gemini', 'gemini-key', {
    fetchImpl: async (_url, options) => { headers = options.headers; return { ok: true, json: async () => ({ data: [{ id: 'gemini-free' }] }) } },
  })
  await client.listModels()
  assert.equal(headers.authorization, 'Bearer gemini-key')
})

test('cloud stream reconstructs text, chunked tool arguments, and usage', async () => {
  const events = [
    { choices: [{ delta: { content: 'Answer ' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"README.md"}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 23, completion_tokens: 8 } },
  ]
  const stream = new ReadableStream({ start(controller) {
    for (const event of events) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'))
    controller.close()
  } })
  let requestBody
  const client = new CloudClient('nvidia', 'nvidia-key', { fetchImpl: async (_url, options) => { requestBody = JSON.parse(options.body); return { ok: true, body: stream } } })
  const deltas = []
  const result = await client.streamChat([
    { role: 'assistant', content: '', tool_calls: [{ id: 'previous', type: 'function', function: { name: 'list_files', arguments: { path: '.' } } }] },
    { role: 'user', content: 'read' },
  ], {
    model: 'nvidia/small', tools: [{ type: 'function', function: { name: 'read_file' } }], onDelta: (delta) => deltas.push(delta),
  })
  assert.deepEqual(deltas, ['Answer '])
  assert.equal(result.content, 'Answer ')
  assert.deepEqual(result.toolCalls[0].function.arguments, { path: 'README.md' })
  assert.deepEqual(result.usage, { promptTokens: 23, completionTokens: 8 })
  assert.deepEqual(requestBody.tools[0], { type: 'function', function: { name: 'read_file' } })
  assert.equal(requestBody.messages[0].tool_calls[0].function.arguments, '{"path":"."}')
})

test('cloud error messages never echo the API key', async () => {
  const client = new CloudClient('groq', 'groq-secret', { fetchImpl: async () => ({ ok: false, status: 401, text: async () => 'invalid groq-secret' }) })
  await assert.rejects(client.listModels(), (error) => {
    assert.match(error.message, /HTTP 401/)
    assert.doesNotMatch(error.message, /groq-secret/)
    return true
  })
})

test('TEST-033 redacts provider credentials from streamed errors', async () => {
  const apiKey = 'stream-secret-key'
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: `rejected ${apiKey}` } })}\n\n`))
    controller.close()
  } })
  const client = new CloudClient('groq', apiKey, { fetchImpl: async () => ({ ok: true, body: stream }) })
  await assert.rejects(client.streamChat([{ role: 'user', content: 'hello' }], { model: 'some-model' }), (error) => {
    assert.match(error.message, /\[redacted\]/)
    assert.doesNotMatch(error.message, new RegExp(apiKey))
    return true
  })
})

test('privacy guard blocks credential-like text before any provider request', () => {
  assert.throws(() => assertCloudSafeContent([{ role: 'user', content: 'api_key = sk-or-v1-12345678901234567890' }]), /blocked sending/i)
  assert.throws(() => assertCloudSafeContent([{ role: 'assistant', tool_calls: [{ function: { arguments: { command: 'set PASSWORD=secret-value-123' } } }] }]), /blocked sending/i)
  assert.doesNotThrow(() => assertCloudSafeContent([{ role: 'user', content: 'Explain how API keys work.' }]))
})

test('NVIDIA supports a manually entered model when its catalog endpoint is unavailable', async () => {
  const client = new CloudClient('nvidia', 'nvidia-key', { fetchImpl: async () => ({ ok: false, status: 404, text: async () => 'not found' }) })
  assert.deepEqual(await client.listModels(), [])
})
