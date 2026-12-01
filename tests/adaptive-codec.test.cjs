'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { encodePayload, decodePayload, compressFile, decompressFile } = require('../src/adaptive-codec.cjs')

test('TEST-030 adaptive arithmetic codec reconstructs varied byte sequences exactly', () => {
  const cases = [
    Buffer.alloc(0),
    Buffer.from('Next-token prediction assigns shorter codes to likely bytes. '.repeat(200)),
    Buffer.from(Array.from({ length: 8000 }, (_, index) => (index * 73 + (index >> 4)) & 255)),
  ]
  for (const input of cases) assert.deepEqual(decodePayload(encodePayload(input)), input)
})

test('TEST-030 adaptive context coding learns repeated text and rejects corruption', () => {
  const input = Buffer.from('the next byte after this phrase is predictable. '.repeat(800))
  const archive = encodePayload(input)
  assert.ok(archive.length < input.length * 0.7, `expected useful compression, got ${archive.length}/${input.length}`)
  archive[Math.floor(archive.length / 2)] ^= 1
  assert.throws(() => decodePayload(archive), /checksum/)
})

test('TEST-030 file workflow preserves the source and restores bytes through a checksum-verified archive', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-codec-'))
  const input = path.join(folder, 'source.txt')
  const archive = path.join(folder, 'source.lac')
  const restored = path.join(folder, 'source.restored')
  const sourceBytes = Buffer.from('LocalPalace and Loam share an adaptive codec. '.repeat(120))
  try {
    await fs.writeFile(input, sourceBytes)
    const compressed = await compressFile(input, archive)
    const decompressed = await decompressFile(archive, restored)
    assert.equal(compressed.inputBytes, sourceBytes.length)
    assert.equal(decompressed.outputBytes, sourceBytes.length)
    assert.deepEqual(await fs.readFile(input), sourceBytes)
    assert.deepEqual(await fs.readFile(restored), sourceBytes)
    await assert.rejects(compressFile(input, archive), /already exists/)
    await assert.rejects(decompressFile(archive, archive), /different output path/)
  } finally { await fs.rm(folder, { recursive: true, force: true }) }
})
