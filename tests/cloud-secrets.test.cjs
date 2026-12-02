'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ProviderSecretStore } = require('../src/cloud-secrets.cjs')

function safeStorage(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value) => Buffer.from(`encrypted:${value}`),
    decryptString: (value) => value.toString().replace(/^encrypted:/, ''),
  }
}

test('provider keys are encrypted at rest and isolated by provider', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loam-secrets-'))
  const file = path.join(dir, 'provider-secrets.json')
  const store = new ProviderSecretStore(file, safeStorage())
  store.save('openrouter', 'secret-openrouter-key')
  store.save('groq', 'secret-groq-key')
  const disk = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(disk, /secret-openrouter-key|secret-groq-key/)
  assert.deepEqual(store.read(), { openrouter: 'secret-openrouter-key', groq: 'secret-groq-key' })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('provider keys are never saved when OS encryption is unavailable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loam-secrets-'))
  const file = path.join(dir, 'provider-secrets.json')
  const store = new ProviderSecretStore(file, safeStorage(false))
  assert.throws(() => store.save('openrouter', 'secret-key'), /cannot encrypt/i)
  assert.equal(fs.existsSync(file), false)
  fs.rmSync(dir, { recursive: true, force: true })
})
