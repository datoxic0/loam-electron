'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { OllamaClient, normalizeBaseUrl, mergeToolCalls, recommendModelForMemory } = require('../src/ollama.cjs')

test('TEST-003 accepts local endpoints and refuses public hosts', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434')
  assert.equal(normalizeBaseUrl('http://192.168.1.12:11434/'), 'http://192.168.1.12:11434')
  assert.throws(() => normalizeBaseUrl('https://ollama.example.com'), /local-only/)
  assert.throws(() => normalizeBaseUrl('http://user:secret@127.0.0.1:11434'), /cannot include credentials/)
})

test('TEST-003 discovers Ollama models and metadata', async () => {
  const client = new OllamaClient('http://127.0.0.1:11434', async (url) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/tags')
    return Response.json({ models: [{ name: 'qwen:1.5b', size: 1_200_000_000, details: { parameter_size: '1.5B', quantization_level: 'Q4_K_M', family: 'qwen2' } }] })
  })
  assert.deepEqual(await client.listModels(), [{ name: 'qwen:1.5b', size: 1_200_000_000, modifiedAt: null, parameterSize: '1.5B', quantization: 'Q4_K_M', family: 'qwen2' }])
})

test('TEST-032 4 GB memory profile recommends the smallest chat model that fits and skips embedding models', () => {
  const models = [
    { name: 'nomic-embed-text', size: 300_000_000 },
    { name: 'qwen:7b', size: 4_500_000_000 },
    { name: 'gemma:1b-q4', size: 900_000_000 },
    { name: 'qwen:1.5b-q4', size: 1_300_000_000 },
  ]
  assert.equal(recommendModelForMemory(models, { totalMemoryBytes: 4 * 1024 ** 3, freeMemoryBytes: 1_500_000_000 }), 'gemma:1b-q4')
  assert.equal(recommendModelForMemory(models, { totalMemoryBytes: 16 * 1024 ** 3, freeMemoryBytes: 8 * 1024 ** 3 }), 'qwen:7b')
})

test('TEST-008 incrementally reads NDJSON and accumulates token usage', async () => {
  const chunks = [
    '{"message":{"content":"Loam "},"done":false}\n',
    '{"message":{"content":"streams"},"done":false}\n',
    '{"message":{"content":"."},"done":true,"prompt_eval_count":5,"eval_count":3}\n',
  ]
  const fetchImpl = async (_url, init) => {
    const request = JSON.parse(init.body)
    assert.equal(request.model, 'qwen:1.5b')
    assert.equal(request.stream, true)
    let index = 0
    const body = new ReadableStream({ pull(controller) { if (index < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[index++])); else controller.close() } })
    return new Response(body, { status: 200 })
  }
  const client = new OllamaClient('http://127.0.0.1:11434', fetchImpl)
  const deltas = []
  const result = await client.streamChat([{ role: 'user', content: 'hello' }], { model: 'qwen:1.5b', onDelta: (delta) => deltas.push(delta) })
  assert.equal(result.content, 'Loam streams.')
  assert.deepEqual(deltas, ['Loam ', 'streams', '.'])
  assert.deepEqual(result.usage, { promptTokens: 5, completionTokens: 3 })
})

test('TEST-009 coalesces streamed tool-call arguments', () => {
  const calls = mergeToolCalls([], [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":' } }])
  const result = mergeToolCalls(calls, [{ index: 0, function: { name: '', arguments: '{"path":"README.md"}' } }])
  assert.equal(result[0].function.name, 'read_file')
  assert.deepEqual(result[0].function.arguments, { path: 'README.md' })
})
