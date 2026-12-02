'use strict'

const fs = require('node:fs')
const path = require('node:path')

class ProviderSecretStore {
  constructor(filePath, safeStorage, fsImpl = fs) {
    this.filePath = filePath
    this.safeStorage = safeStorage
    this.fs = fsImpl
  }

  read() {
    try {
      const encrypted = JSON.parse(this.fs.readFileSync(this.filePath, 'utf8'))
      return Object.fromEntries(Object.entries(encrypted).flatMap(([provider, value]) => {
        try { return [[provider, this.safeStorage.decryptString(Buffer.from(value, 'base64'))]] } catch { return [] }
      }))
    } catch { return {} }
  }

  save(provider, key) {
    const value = String(key || '').trim()
    if (!value) return
    if (!this.safeStorage.isEncryptionAvailable()) throw new Error('This system cannot encrypt API keys with its OS credential store, so the key was not saved.')
    const keys = this.read()
    keys[provider] = value
    const encrypted = Object.fromEntries(Object.entries(keys).map(([name, secret]) => [name, this.safeStorage.encryptString(secret).toString('base64')]))
    this.fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.new`
    this.fs.writeFileSync(temporary, JSON.stringify(encrypted), { mode: 0o600 })
    this.fs.renameSync(temporary, this.filePath)
  }
}

module.exports = { ProviderSecretStore }
