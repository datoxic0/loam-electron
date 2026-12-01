'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { executeToolCall, resolveWorkspacePath, runCommand } = require('../src/tools.cjs')

test('TEST-007 path resolver refuses traversal beyond workspace', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-path-'))
  await assert.rejects(() => resolveWorkspacePath(root, '../outside.txt'), /outside the selected workspace/)
  await fs.rm(root, { recursive: true, force: true })
})

test('TEST-007 a denied write leaves the workspace untouched', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-denied-'))
  const result = await executeToolCall({ id: 'call-deny', function: { name: 'write_file', arguments: { path: 'notes.txt', content: 'not written' } } }, {
    root, approve: async () => false,
  })
  assert.equal(result.ok, false)
  await assert.rejects(() => fs.access(path.join(root, 'notes.txt')))
  await fs.rm(root, { recursive: true, force: true })
})

test('TEST-007 approved writes are workspace-relative and bounded', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-write-'))
  const result = await executeToolCall({ id: 'call-write', function: { name: 'write_file', arguments: { path: 'src/readme.txt', content: 'Hello local workspace.' } } }, {
    root, approve: async (summary) => summary.name === 'write_file',
  })
  assert.equal(result.ok, true)
  assert.equal(await fs.readFile(path.join(root, 'src', 'readme.txt'), 'utf8'), 'Hello local workspace.')
  await fs.rm(root, { recursive: true, force: true })
})

test('TEST-007 unknown tools fail closed', async () => {
  const result = await executeToolCall({ function: { name: 'delete_everything', arguments: {} } }, { root: process.cwd(), approve: async () => true })
  assert.equal(result.ok, false)
  assert.match(result.output, /not available/)
})

test('TEST-006 disabled agent tools are rejected before prompting or execution', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-profile-'))
  let approvalRequested = false
  const result = await executeToolCall({ function: { name: 'write_file', arguments: { path: 'profile.txt', content: 'blocked' } } }, {
    root,
    allowedTools: ['read_file'],
    approve: async () => { approvalRequested = true; return true },
  })
  assert.equal(result.ok, false)
  assert.equal(approvalRequested, false)
  await assert.rejects(() => fs.access(path.join(root, 'profile.txt')))
  await fs.rm(root, { recursive: true, force: true })
})

test('TEST-007 shell command reports a bounded timeout', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-timeout-'))
  const result = await runCommand('ping -n 4 127.0.0.1 > nul', root, 25)
  assert.match(result, /stopped after 1 seconds/)
  await fs.rm(root, { recursive: true, force: true })
})
