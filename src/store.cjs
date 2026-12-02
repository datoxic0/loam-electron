'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')

function id(prefix) { return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}` }

class Store {
  constructor(filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    this.db = new DatabaseSync(filePath)
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, model TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
        content TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_session_created ON messages(session_id, created_at);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_session_created ON events(session_id, created_at);
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'));
      INSERT OR IGNORE INTO settings(key, value) VALUES ('ollamaBaseUrl', '"http://127.0.0.1:11434"');
      CREATE TABLE IF NOT EXISTS analytics_outbox (run_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
    `)
    this.statements = {
      create: this.db.prepare('INSERT INTO sessions(id,title,model,created_at,updated_at) VALUES(?,?,?,?,?)'),
      list: this.db.prepare('SELECT * FROM sessions ORDER BY updated_at DESC, id DESC LIMIT 200'),
      get: this.db.prepare('SELECT * FROM sessions WHERE id=?'),
      rename: this.db.prepare('UPDATE sessions SET title=?, updated_at=? WHERE id=? AND title=?'),
      update: this.db.prepare('UPDATE sessions SET updated_at=? WHERE id=?'),
      model: this.db.prepare('UPDATE sessions SET model=?, updated_at=? WHERE id=?'),
      delete: this.db.prepare('DELETE FROM sessions WHERE id=?'),
      addMessage: this.db.prepare('INSERT INTO messages(id,session_id,role,content,metadata_json,created_at) VALUES(?,?,?,?,?,?)'),
      updateMessage: this.db.prepare('UPDATE messages SET content=?,metadata_json=? WHERE id=?'),
      message: this.db.prepare('SELECT * FROM messages WHERE id=?'),
      messages: this.db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY rowid'),
      event: this.db.prepare('INSERT INTO events(id,session_id,kind,payload_json,created_at) VALUES(?,?,?,?,?)'),
      setting: this.db.prepare('SELECT value FROM settings WHERE key=?'),
      setSetting: this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'),
      enqueueAnalytics: this.db.prepare(`INSERT INTO analytics_outbox(run_id,payload_json,created_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET payload_json=excluded.payload_json`),
      pendingAnalytics: this.db.prepare('SELECT run_id,payload_json FROM analytics_outbox ORDER BY created_at LIMIT ?'),
      deleteAnalytics: this.db.prepare('DELETE FROM analytics_outbox WHERE run_id=?'),
    }
  }

  createSession({ model = null, title = 'New conversation' } = {}) {
    const now = new Date().toISOString()
    const session = { id: id('ses'), title, model, createdAt: now, updatedAt: now }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.statements.create.run(session.id, session.title, session.model, now, now)
      this._event(session.id, 'session.created', session)
      this.db.exec('COMMIT')
      return session
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  listSessions() { return this.statements.list.all().map((row) => this._session(row)) }
  getSession(sessionId) { const row = this.statements.get.get(sessionId); return row ? this._session(row) : null }
  setSessionModel(sessionId, model) {
    if (!this.getSession(sessionId)) throw new Error('Session not found.')
    const changedAt = new Date().toISOString()
    this.statements.model.run(model, changedAt, sessionId)
    this._event(sessionId, 'model.selected', { model, changedAt })
    return this.getSession(sessionId)
  }

  deleteSession(sessionId) {
    this.statements.delete.run(sessionId)
    return true
  }

  addMessage(sessionId, role, content, metadata = {}) {
    if (!['system', 'user', 'assistant', 'tool'].includes(role)) throw new Error(`Unsupported message role: ${role}`)
    const session = this.getSession(sessionId)
    if (!session) throw new Error('Session not found.')
    const message = { id: id('msg'), sessionId, role, content: String(content), metadata, createdAt: new Date().toISOString() }
    this.statements.addMessage.run(message.id, sessionId, role, message.content, JSON.stringify(metadata), message.createdAt)
    this.statements.update.run(message.createdAt, sessionId)
    if (role === 'user' && session.title === 'New conversation') {
      const title = message.content.replace(/\s+/g, ' ').slice(0, 72) || 'New conversation'
      this.statements.rename.run(title, message.createdAt, sessionId, 'New conversation')
    }
    this._event(sessionId, 'message.created', { id: message.id, role, metadata })
    return message
  }

  finishMessage(messageId, content, metadata = {}) {
    const row = this.statements.message.get(messageId)
    if (!row) throw new Error('Message not found.')
    this.statements.updateMessage.run(String(content), JSON.stringify(metadata), messageId)
    this._event(row.session_id, `message.${metadata.status || 'updated'}`, { messageId, metadata })
    return this.getMessage(messageId)
  }

  getMessage(messageId) {
    const row = this.statements.message.get(messageId)
    return row ? this._message(row) : null
  }

  getMessages(sessionId) { return this.statements.messages.all(sessionId).map((row) => this._message(row)) }

  getEvents(sessionId) {
    return this.db.prepare('SELECT id,kind,payload_json,created_at FROM events WHERE session_id=? ORDER BY rowid').all(sessionId)
      .map((row) => ({ id: row.id, kind: row.kind, payload: JSON.parse(row.payload_json), createdAt: row.created_at }))
  }

  getSetting(key) {
    const row = this.statements.setting.get(key)
    return row ? JSON.parse(row.value) : null
  }

  setSetting(key, value) { this.statements.setSetting.run(key, JSON.stringify(value)) }

  enqueueAnalytics(run) {
    this.statements.enqueueAnalytics.run(run.run_id, JSON.stringify(run), new Date().toISOString())
  }
  pendingAnalytics(limit = 100) {
    return this.statements.pendingAnalytics.all(Math.max(1, Math.min(100, limit))).map((row) => JSON.parse(row.payload_json))
  }
  markAnalyticsSent(runIds) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const runId of runIds) this.statements.deleteAnalytics.run(runId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  _event(sessionId, kind, payload) {
    this.statements.event.run(id('evt'), sessionId, kind, JSON.stringify(payload), new Date().toISOString())
  }
  _session(row) { return { id: row.id, title: row.title, model: row.model, createdAt: row.created_at, updatedAt: row.updated_at } }
  _message(row) { return { id: row.id, sessionId: row.session_id, role: row.role, content: row.content, metadata: JSON.parse(row.metadata_json), createdAt: row.created_at } }
  close() { this.db.close() }
}

module.exports = { Store, id }
