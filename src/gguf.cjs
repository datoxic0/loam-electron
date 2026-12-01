'use strict'

const fs = require('node:fs/promises')

const MAX_METADATA_ITEMS = 200_000
const MAX_STRING_BYTES = 16 * 1024 * 1024
const MAX_ARRAY_ITEMS = 2_000_000
const MAX_NESTING = 8
const QUANTIZATION_TYPES = new Map([
  [0, 'ALL_F32'], [1, 'MOSTLY_F16'], [2, 'MOSTLY_Q4_0'], [3, 'MOSTLY_Q4_1'],
  [4, 'MOSTLY_Q4_1_SOME_F16'], [5, 'MOSTLY_Q4_2 (removed)'], [6, 'MOSTLY_Q4_3 (removed)'],
  [7, 'MOSTLY_Q8_0'], [8, 'MOSTLY_Q5_0'], [9, 'MOSTLY_Q5_1'], [10, 'MOSTLY_Q2_K'],
  [11, 'MOSTLY_Q3_K_S'], [12, 'MOSTLY_Q3_K_M'], [13, 'MOSTLY_Q3_K_L'], [14, 'MOSTLY_Q4_K_S'],
  [15, 'MOSTLY_Q4_K_M'], [16, 'MOSTLY_Q5_K_S'], [17, 'MOSTLY_Q5_K_M'], [18, 'MOSTLY_Q6_K'],
])
const SCALAR_SIZE = new Map([[0, 1], [1, 1], [2, 2], [3, 2], [4, 4], [5, 4], [6, 4], [7, 1], [10, 8], [11, 8], [12, 8]])
const META_KEYS = new Set(['general.architecture', 'general.name', 'general.size_label', 'general.parameter_count', 'general.file_type', 'general.quantization_version'])

class Reader {
  constructor(handle, fileSize) { this.handle = handle; this.fileSize = fileSize; this.offset = 0 }
  async read(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.fileSize - this.offset) throw new Error('GGUF header is truncated or contains an invalid length.')
    const data = Buffer.allocUnsafe(length)
    let position = 0
    while (position < length) {
      const { bytesRead } = await this.handle.read(data, position, length - position, this.offset + position)
      if (!bytesRead) throw new Error('GGUF header ended unexpectedly.')
      position += bytesRead
    }
    this.offset += length
    return data
  }
  async skip(length) {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.fileSize - this.offset) throw new Error('GGUF header is truncated or contains an invalid length.')
    this.offset += length
  }
  async u32() { return (await this.read(4)).readUInt32LE(0) }
  async u64() {
    const value = (await this.read(8)).readBigUInt64LE(0)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF length exceeds the supported safe integer range.')
    return Number(value)
  }
  async string({ decode = true, maximum = MAX_STRING_BYTES } = {}) {
    const length = await this.u64()
    if (length > maximum) throw new Error('GGUF string exceeds the safe parsing limit.')
    if (!decode) { await this.skip(length); return null }
    const bytes = await this.read(length)
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new Error('GGUF metadata contains invalid UTF-8.') }
  }
}

async function skipValue(reader, type, depth = 0) {
  if (depth > MAX_NESTING) throw new Error('GGUF metadata arrays are nested too deeply.')
  const size = SCALAR_SIZE.get(type)
  if (size) { await reader.skip(size); return }
  if (type === 8) { await reader.string({ decode: false }); return }
  if (type !== 9) throw new Error(`Unsupported GGUF metadata value type ${type}.`)
  const elementType = await reader.u32()
  const length = await reader.u64()
  if (length > MAX_ARRAY_ITEMS) throw new Error('GGUF metadata array exceeds the safe parsing limit.')
  const elementSize = SCALAR_SIZE.get(elementType)
  if (elementSize) { await reader.skip(length * elementSize); return }
  for (let index = 0; index < length; index += 1) await skipValue(reader, elementType, depth + 1)
}

async function readScalar(reader, type) {
  const bytes = await reader.read(SCALAR_SIZE.get(type))
  switch (type) {
    case 0: return bytes.readUInt8(0)
    case 1: return bytes.readInt8(0)
    case 2: return bytes.readUInt16LE(0)
    case 3: return bytes.readInt16LE(0)
    case 4: return bytes.readUInt32LE(0)
    case 5: return bytes.readInt32LE(0)
    case 6: return bytes.readFloatLE(0)
    case 7: return bytes.readUInt8(0) === 1
    case 10: return Number(bytes.readBigUInt64LE(0))
    case 11: return Number(bytes.readBigInt64LE(0))
    case 12: return bytes.readDoubleLE(0)
    default: throw new Error(`Unsupported GGUF scalar type ${type}.`)
  }
}

function isContextKey(key) { return key.endsWith('.context_length') || key === 'general.parameter_count' }

async function inspectGguf(filePath, freeMemoryBytes) {
  const handle = await fs.open(filePath, 'r')
  try {
    const stat = await handle.stat()
    const reader = new Reader(handle, stat.size)
    const magic = (await reader.read(4)).toString('ascii')
    if (magic !== 'GGUF') throw new Error('Selected file does not have the GGUF magic header.')
    const version = await reader.u32()
    if (version < 2 || version > 3) throw new Error(`GGUF version ${version} is not supported by this inspector.`)
    const tensorCount = await reader.u64()
    const metadataCount = await reader.u64()
    if (tensorCount > 1_000_000 || metadataCount > MAX_METADATA_ITEMS) throw new Error('GGUF header counts exceed the safe parsing limits.')
    const metadata = {}
    for (let index = 0; index < metadataCount; index += 1) {
      const key = await reader.string({ maximum: 65_535 })
      const type = await reader.u32()
      if (META_KEYS.has(key) || isContextKey(key)) {
        if (type === 8) metadata[key] = await reader.string()
        else if (SCALAR_SIZE.has(type)) metadata[key] = await readScalar(reader, type)
        else await skipValue(reader, type)
      } else {
        await skipValue(reader, type)
      }
    }
    for (let index = 0; index < tensorCount; index += 1) {
      await reader.string({ decode: false, maximum: 65_535 })
      const dimensions = await reader.u32()
      if (dimensions > 16) throw new Error('GGUF tensor has an unsupported dimension count.')
      await reader.skip(dimensions * 8)
      await reader.u32() // ggml tensor type
      await reader.u64() // relative data offset
    }
    const estimatedBytes = Math.ceil(stat.size * 1.25)
    const free = Number.isFinite(freeMemoryBytes) && freeMemoryBytes > 0 ? freeMemoryBytes : null
    const fileType = Number.isInteger(metadata['general.file_type']) ? metadata['general.file_type'] : null
    const architecture = typeof metadata['general.architecture'] === 'string' ? metadata['general.architecture'] : null
    return {
      fileName: require('node:path').basename(filePath),
      version,
      tensorCount,
      metadataCount,
      name: metadata['general.name'] || null,
      architecture,
      sizeLabel: metadata['general.size_label'] || null,
      parameterCount: Number.isFinite(metadata['general.parameter_count']) ? metadata['general.parameter_count'] : null,
      contextLength: architecture && Number.isFinite(metadata[`${architecture}.context_length`]) ? metadata[`${architecture}.context_length`] : null,
      fileType,
      quantization: fileType === null ? null : (QUANTIZATION_TYPES.get(fileType) || `Unknown GGUF file type ${fileType}`),
      sizeBytes: stat.size,
      sizeGiB: Number((stat.size / 1024 ** 3).toFixed(3)),
      estimatedRamBytes: estimatedBytes,
      freeMemoryBytes: free,
      likelyFits: free === null ? null : estimatedBytes <= free,
      limitations: ['The 1.25× estimate is a rough weight-memory heuristic; context/KV cache and GPU offload change actual use.', 'Parameter count is reported only when the file supplies general.parameter_count; general.size_label is descriptive metadata.', 'The inspector reads GGUF header and tensor descriptors only; it does not load or validate tensor weights.'],
    }
  } finally {
    await handle.close()
  }
}

module.exports = { inspectGguf, QUANTIZATION_TYPES }
