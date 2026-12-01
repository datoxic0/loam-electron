'use strict'

const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs/promises')
const { spawn } = require('node:child_process')

const PROJECT = path.resolve(__dirname, '..')
const MAX_LOG = 1_000_000

async function main() {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'loam-electron-self-check-'))
  let chatRequestCount = 0
  let toolResultSeen = false
  const requestLog = []
  let stdout = ''
  let stderr = ''
  let child
  let timeout
  const server = http.createServer(async (request, response) => {
    requestLog.push(`${request.method} ${request.url}`)
    if (request.url === '/api/version') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"version":"self-check"}')
      return
    }
    if (request.url === '/api/tags') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ models: [{ name: 'loam-self-check', size: 99_000_000_000, details: { parameter_size: 'test', quantization_level: 'Q4', family: 'test' } }] }))
      return
    }
    if (request.url === '/api/chat' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const payload = JSON.parse(body)
      chatRequestCount += 1
      toolResultSeen = toolResultSeen || payload.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'call-self-check')
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' })
      if (chatRequestCount === 1) {
        response.end(`${JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ id: 'call-self-check', type: 'function', function: { name: 'list_files', arguments: { path: '.' } } }] }, done: true, prompt_eval_count: 4, eval_count: 0 })}\n`)
        return
      }
      if (!payload.messages.some((message) => message.role === 'tool' && message.tool_call_id === 'call-self-check')) {
        response.write(`${JSON.stringify({ error: 'Expected tool result in follow-up request.' })}\n`)
        response.end()
        return
      }
      response.write(`${JSON.stringify({ message: { role: 'assistant', content: 'Loam local round trip ' }, done: false })}\n`)
      setTimeout(() => {
        response.end(`${JSON.stringify({ message: { role: 'assistant', content: 'complete.' }, done: true, prompt_eval_count: 12, eval_count: 5 })}\n`)
      }, 40)
      return
    }
    response.writeHead(404).end('Not found')
  })
  try {
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
    const endpoint = `http://127.0.0.1:${server.address().port}`
    const electron = require('electron')
    child = spawn(electron, ['--self-check', PROJECT], {
      cwd: PROJECT,
      env: { ...process.env, LOAM_SELF_CHECK_BASE_URL: endpoint, LOAM_SELF_CHECK_USER_DATA: userData },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.on('data', (chunk) => { if (stdout.length < MAX_LOG) stdout += chunk.toString('utf8').slice(0, MAX_LOG - stdout.length) })
    child.stderr.on('data', (chunk) => { if (stderr.length < MAX_LOG) stderr += chunk.toString('utf8').slice(0, MAX_LOG - stderr.length) })
    timeout = setTimeout(() => child.kill(), 45_000)
    const result = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error: error.message }))
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    if (result.code !== 0 || result.error || !stdout.includes('[SELF-CHECK] {"passed":true') || chatRequestCount !== 2) {
      throw new Error(`Electron exit: ${JSON.stringify(result)}; chat requests: ${chatRequestCount}; tool result seen: ${toolResultSeen}; requests: ${requestLog.join(', ')}\n${stdout}\n${stderr}`)
    }
    process.stdout.write(`${stdout.trim()}\nPASS TEST-001 real Electron UI, local connection, approved tool round trip, streamed response, and SQLite persistence\n`)
  } catch (error) {
    process.stderr.write(`${error.stack || error.message}\n`)
    process.exitCode = 1
  } finally {
    clearTimeout(timeout)
    if (child && child.exitCode === null) child.kill()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    await fs.rm(userData, { recursive: true, force: true })
  }
}

main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1 })
