'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { inspectGguf } = require('../src/gguf.cjs')

function string(value) {
  const bytes = Buffer.from(value, 'utf8')
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(bytes.length))
  return Buffer.concat([length, bytes])
}

function metadata(key, type, value) {
  const tag = Buffer.alloc(4)
  tag.writeUInt32LE(type)
  let encoded
  if (type === 8) encoded = string(value)
  else if (type === 10) { encoded = Buffer.alloc(8); encoded.writeBigUInt64LE(BigInt(value)) }
  else { encoded = Buffer.alloc(4); encoded.writeUInt32LE(value) }
  return Buffer.concat([string(key), tag, encoded])
}

function makeGguf(entries = [
  ['general.architecture', 8, 'llama'],
  ['general.name', 8, 'Test model'],
  ['general.size_label', 8, '7B'],
  ['general.file_type', 4, 15],
  ['llama.context_length', 10, 4096],
]) {
  const header = Buffer.alloc(24)
  header.write('GGUF', 0, 'ascii')
  header.writeUInt32LE(3, 4)
  header.writeBigUInt64LE(1n, 8)
  header.writeBigUInt64LE(BigInt(entries.length), 16)
  const descriptor = Buffer.concat([string('weight'), Buffer.from([1, 0, 0, 0]), Buffer.alloc(8), Buffer.alloc(4), Buffer.alloc(8)])
  return Buffer.concat([header, ...entries.map((entry) => metadata(...entry)), descriptor])
}

async function withFile(buffer, callback) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-gguf-'))
  const file = path.join(folder, 'fixture.gguf')
  try { await fs.writeFile(file, buffer); return await callback(file) }
  finally { await fs.rm(folder, { recursive: true, force: true }) }
}

test('TEST-014 reads GGUF header metadata and reports qualified memory estimate', async () => {
  await withFile(makeGguf(), async (file) => {
    const report = await inspectGguf(file, 1)
    assert.equal(report.version, 3)
    assert.equal(report.tensorCount, 1)
    assert.equal(report.name, 'Test model')
    assert.equal(report.architecture, 'llama')
    assert.equal(report.sizeLabel, '7B')
    assert.equal(report.quantization, 'MOSTLY_Q4_K_M')
    assert.equal(report.contextLength, 4096)
    assert.equal(report.likelyFits, false)
    assert.match(report.limitations.join(' '), /does not load or validate tensor weights/)
  })
})

test('TEST-014 rejects truncated or non-GGUF input and marks missing memory as unknown', async () => {
  await withFile(Buffer.from('not gguf'), async (file) => assert.rejects(inspectGguf(file, 1), /GGUF magic/))
  await withFile(makeGguf().subarray(0, 30), async (file) => assert.rejects(inspectGguf(file, 1), /truncated|ended unexpectedly/))
  await withFile(makeGguf(), async (file) => assert.equal((await inspectGguf(file, null)).likelyFits, null))
})
