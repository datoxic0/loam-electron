'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

const MAGIC = Buffer.from('LAC1')
const HEADER_BYTES = 16
const MAX_INPUT_BYTES = 32 * 1024 * 1024
const SYMBOLS = 256
const CONTEXTS = 256
const FENWICK_STRIDE = SYMBOLS + 1
const MAX_FREQUENCY_TOTAL = 16384
const MAX_CODE_VALUE = 0xffffffff
const HALF = 0x80000000
const QUARTER = 0x40000000
const THREE_QUARTERS = 0xc0000000

class AdaptiveByteModel {
  constructor() {
    this.frequencies = new Uint16Array(CONTEXTS * SYMBOLS)
    this.tree = new Uint16Array(CONTEXTS * FENWICK_STRIDE)
    this.totals = new Uint16Array(CONTEXTS)
    this.frequencies.fill(1)
    this.totals.fill(SYMBOLS)
    for (let context = 0; context < CONTEXTS; context += 1) {
      const offset = context * FENWICK_STRIDE
      for (let index = 1; index <= SYMBOLS; index += 1) this.tree[offset + index] = index & -index
    }
  }

  cumulative(context, symbol) {
    let sum = 0
    const offset = context * FENWICK_STRIDE
    for (let index = symbol; index > 0; index -= index & -index) sum += this.tree[offset + index]
    return sum
  }

  find(context, value) {
    let index = 0
    let cumulative = 0
    const offset = context * FENWICK_STRIDE
    for (let step = SYMBOLS; step > 0; step >>= 1) {
      const next = index + step
      if (next <= SYMBOLS && cumulative + this.tree[offset + next] <= value) {
        index = next
        cumulative += this.tree[offset + next]
      }
    }
    return { symbol: index, cumulative }
  }

  update(context, symbol) {
    const frequencyOffset = context * SYMBOLS
    const treeOffset = context * FENWICK_STRIDE
    this.frequencies[frequencyOffset + symbol] += 1
    this.totals[context] += 1
    for (let index = symbol + 1; index <= SYMBOLS; index += index & -index) this.tree[treeOffset + index] += 1
    if (this.totals[context] < MAX_FREQUENCY_TOTAL) return
    let total = 0
    this.tree.fill(0, treeOffset, treeOffset + FENWICK_STRIDE)
    for (let item = 0; item < SYMBOLS; item += 1) {
      const frequency = Math.max(1, this.frequencies[frequencyOffset + item] >> 1)
      this.frequencies[frequencyOffset + item] = frequency
      total += frequency
      for (let index = item + 1; index <= SYMBOLS; index += index & -index) this.tree[treeOffset + index] += frequency
    }
    this.totals[context] = total
  }
}

class BitWriter {
  constructor() { this.bytes = []; this.byte = 0; this.used = 0 }
  write(bit) {
    this.byte = (this.byte << 1) | bit
    this.used += 1
    if (this.used === 8) { this.bytes.push(this.byte); this.byte = 0; this.used = 0 }
  }
  finish() {
    if (this.used) this.bytes.push(this.byte << (8 - this.used))
    return Buffer.from(this.bytes)
  }
}

class BitReader {
  constructor(buffer) { this.buffer = buffer; this.position = 0 }
  read() {
    if (this.position >= this.buffer.length * 8) { this.position += 1; return 0 }
    const byte = this.buffer[this.position >> 3]
    const bit = (byte >> (7 - (this.position & 7))) & 1
    this.position += 1
    return bit
  }
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function encodePayload(input) {
  const writer = new BitWriter()
  const model = new AdaptiveByteModel()
  let low = 0
  let high = MAX_CODE_VALUE
  let pending = 0
  let previous = 0

  const outputBit = (bit) => {
    writer.write(bit)
    while (pending > 0) { writer.write(bit ^ 1); pending -= 1 }
  }

  for (const symbol of input) {
    const total = model.totals[previous]
    const lower = model.cumulative(previous, symbol)
    const frequency = model.frequencies[previous * SYMBOLS + symbol]
    const range = high - low + 1
    high = low + Math.floor(range * (lower + frequency) / total) - 1
    low += Math.floor(range * lower / total)
    while (true) {
      if (high < HALF) outputBit(0)
      else if (low >= HALF) { outputBit(1); low -= HALF; high -= HALF }
      else if (low >= QUARTER && high < THREE_QUARTERS) { pending += 1; low -= QUARTER; high -= QUARTER }
      else break
      low *= 2
      high = high * 2 + 1
    }
    model.update(previous, symbol)
    previous = symbol
  }

  pending += 1
  outputBit(low < QUARTER ? 0 : 1)
  const payload = writer.finish()
  const header = Buffer.alloc(HEADER_BYTES)
  MAGIC.copy(header, 0)
  header.writeBigUInt64LE(BigInt(input.length), 4)
  header.writeUInt32LE(crc32(input), 12)
  return Buffer.concat([header, payload])
}

function decodePayload(encoded) {
  if (!Buffer.isBuffer(encoded) || encoded.length < HEADER_BYTES || !encoded.subarray(0, 4).equals(MAGIC)) throw new Error('File is not a supported Loam adaptive-codec archive.')
  const outputLengthBig = encoded.readBigUInt64LE(4)
  if (outputLengthBig > BigInt(MAX_INPUT_BYTES)) throw new Error(`Archive expands beyond the ${MAX_INPUT_BYTES / 1024 / 1024} MiB safety limit.`)
  const outputLength = Number(outputLengthBig)
  const expectedCrc = encoded.readUInt32LE(12)
  const payload = encoded.subarray(HEADER_BYTES)
  if (outputLength > 0 && payload.length < 4) throw new Error('Archive is truncated.')

  const reader = new BitReader(payload)
  const model = new AdaptiveByteModel()
  let low = 0
  let high = MAX_CODE_VALUE
  let code = 0
  for (let index = 0; index < 32; index += 1) code = code * 2 + reader.read()
  const output = Buffer.allocUnsafe(outputLength)
  let previous = 0

  for (let position = 0; position < outputLength; position += 1) {
    const total = model.totals[previous]
    const range = high - low + 1
    const scaled = Math.floor(((code - low + 1) * total - 1) / range)
    const { symbol, cumulative } = model.find(previous, scaled)
    const frequency = model.frequencies[previous * SYMBOLS + symbol]
    high = low + Math.floor(range * (cumulative + frequency) / total) - 1
    low += Math.floor(range * cumulative / total)
    while (true) {
      if (high < HALF) { /* same lower half */ }
      else if (low >= HALF) { code -= HALF; low -= HALF; high -= HALF }
      else if (low >= QUARTER && high < THREE_QUARTERS) { code -= QUARTER; low -= QUARTER; high -= QUARTER }
      else break
      low *= 2
      high = high * 2 + 1
      code = code * 2 + reader.read()
    }
    output[position] = symbol
    model.update(previous, symbol)
    previous = symbol
  }

  if (crc32(output) !== expectedCrc) throw new Error('Archive checksum failed. The compressed file is corrupt or incomplete.')
  return output
}

async function compressFile(inputPath, outputPath) {
  if (path.resolve(inputPath) === path.resolve(outputPath)) throw new Error('Choose a different output path so the source file is preserved.')
  const input = await fs.readFile(inputPath)
  if (input.length > MAX_INPUT_BYTES) throw new Error(`Input exceeds the ${MAX_INPUT_BYTES / 1024 / 1024} MiB per-file limit.`)
  const encoded = encodePayload(input)
  await fs.writeFile(outputPath, encoded, { flag: 'wx' })
  return { inputBytes: input.length, outputBytes: encoded.length, outputPath, ratio: input.length ? encoded.length / input.length : null }
}

async function decompressFile(inputPath, outputPath) {
  if (path.resolve(inputPath) === path.resolve(outputPath)) throw new Error('Choose a different output path so the archive is preserved.')
  const encoded = await fs.readFile(inputPath)
  if (encoded.length > MAX_INPUT_BYTES * 2) throw new Error('Archive exceeds the 64 MiB safety limit.')
  const output = decodePayload(encoded)
  await fs.writeFile(outputPath, output, { flag: 'wx' })
  return { outputBytes: output.length, archiveBytes: encoded.length, outputPath }
}

module.exports = { MAX_INPUT_BYTES, encodePayload, decodePayload, compressFile, decompressFile }
