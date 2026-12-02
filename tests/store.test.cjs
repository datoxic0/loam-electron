'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { Store } = require('../src/store.cjs')

test('TEST-002 SQLite persists sessions, settings, messages, and events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loam-store-'))
  const file = path.join(dir, 'loam.sqlite')
  let store = new Store(file)
  const session = store.createSession({ model: 'qwen:1.5b' })
  assert.match(session.id, /^ses_/)
  assert.equal(store.getSetting('ollamaBaseUrl'), 'http://127.0.0.1:11434')
  store.setSetting('ollamaBaseUrl', 'http://localhost:11434')
  store.setSessionModel(session.id, 'qwen:latest')
  const user = store.addMessage(session.id, 'user', 'Please inspect the project.')
  const assistant = store.addMessage(session.id, 'assistant', '')
  store.finishMessage(assistant.id, 'The workspace is ready.', { status: 'complete' })
  store.close()

  store = new Store(file)
  assert.equal(store.getSession(session.id).model, 'qwen:latest')
  assert.equal(store.getSetting('ollamaBaseUrl'), 'http://localhost:11434')
  assert.deepEqual(store.getMessages(session.id).map((message) => [message.role, message.content]), [
    ['user', 'Please inspect the project.'], ['assistant', 'The workspace is ready.'],
  ])
  assert.equal(store.getMessage(assistant.id).metadata.status, 'complete')
  assert.ok(store.getEvents(session.id).some((event) => event.kind === 'session.created'))
  assert.ok(store.getEvents(session.id).some((event) => event.kind === 'message.complete'))
  assert.ok(store.getEvents(session.id).some((event) => event.kind === 'model.selected'))
  assert.equal(store.listSessions()[0].id, session.id)
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
  void user
})

test('TEST-005 session IDs and message order are durable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loam-order-'))
  const store = new Store(path.join(dir, 'loam.sqlite'))
  const session = store.createSession({ model: 'small-model' })
  store.addMessage(session.id, 'user', 'first')
  store.addMessage(session.id, 'assistant', 'second')
  assert.deepEqual(store.getMessages(session.id).map((message) => message.content), ['first', 'second'])
  assert.equal(store.getSession(session.id).title, 'first')
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

test('analytics outbox survives restarts and removes acknowledged batches', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loam-analytics-'))
  const file = path.join(dir, 'loam.sqlite')
  let store = new Store(file)
  const run = { run_id: 'stable-run-id', source: 'loam', task_type: 'agent_chat', total_ms: 12 }
  store.enqueueAnalytics(run)
  store.close()
  store = new Store(file)
  assert.deepEqual(store.pendingAnalytics(), [run])
  store.markAnalyticsSent(['stable-run-id'])
  assert.deepEqual(store.pendingAnalytics(), [])
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
