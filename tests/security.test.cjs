'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const main = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8')
const preload = fs.readFileSync(path.join(root, 'electron', 'preload.cjs'), 'utf8')
const html = fs.readFileSync(path.join(root, 'electron', 'index.html'), 'utf8')

test('TEST-001 Electron renderer security boundary is explicit', () => {
  assert.match(main, /nodeIntegration:\s*false/)
  assert.match(main, /contextIsolation:\s*true/)
  assert.match(main, /sandbox:\s*true/)
  assert.match(main, /webSecurity:\s*true/)
  assert.match(main, /url !== APP_URL/)
  assert.match(main, /action:\s*'deny'/)
  assert.match(main, /senderUrl !== APP_URL/)
  assert.match(preload, /contextBridge\.exposeInMainWorld/)
  assert.match(html, /connect-src 'none'; frame-src 'none'/)
})
