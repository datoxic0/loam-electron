'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { spawn } = require('node:child_process')

const MAX_FILE_BYTES = 1_000_000
const MAX_RESULT_CHARS = 24_000
const TOOL_DEFINITIONS = [
  { type: 'function', function: { name: 'list_files', description: 'List items in a directory inside the selected workspace.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative path; use . for the workspace root.' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'read_file', description: 'Read a UTF-8 text file inside the selected workspace.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative file path.' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'write_file', description: 'Create or replace a UTF-8 text file inside the selected workspace.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative file path.' }, content: { type: 'string', description: 'Complete replacement content.' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'run_command', description: 'Run a command in the selected workspace after the user approves the exact command.', parameters: { type: 'object', properties: { command: { type: 'string', description: 'Command text to run.' } }, required: ['command'] } } },
]

function within(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

async function resolveWorkspacePath(root, requested, { allowMissing = false } = {}) {
  if (!root) throw new Error('Select a workspace folder before allowing file tools.')
  const workspace = await fs.realpath(root)
  const candidate = path.resolve(workspace, String(requested || '.'))
  if (!within(workspace, candidate)) throw new Error('Path is outside the selected workspace.')
  let canonical
  try { canonical = await fs.realpath(candidate) } catch (error) {
    if (!allowMissing || error.code !== 'ENOENT') throw error
    let ancestor = path.dirname(candidate)
    while (within(workspace, ancestor)) {
      try {
        const realAncestor = await fs.realpath(ancestor)
        if (!within(workspace, realAncestor)) throw new Error('Path resolves outside the selected workspace.')
        canonical = path.resolve(realAncestor, path.relative(ancestor, candidate))
        break
      } catch (ancestorError) {
        if (ancestorError.code !== 'ENOENT') throw ancestorError
        const parent = path.dirname(ancestor)
        if (parent === ancestor) break
        ancestor = parent
      }
    }
    if (!canonical || !within(workspace, canonical)) throw new Error('Path resolves outside the selected workspace.')
  }
  if (!within(workspace, canonical)) throw new Error('Path resolves outside the selected workspace.')
  return { workspace, absolute: canonical, relative: path.relative(workspace, canonical) || '.' }
}

function normalizeToolCall(call) {
  const name = call?.function?.name
  let args = call?.function?.arguments ?? {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { throw new Error(`Invalid arguments for ${name || 'tool'}.`) }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.')
  if (!TOOL_DEFINITIONS.some((definition) => definition.function.name === name)) throw new Error(`Tool is not available: ${name || '(unnamed)'}.`)
  return { name, args, id: String(call.id || 'call_unknown') }
}

async function executeToolCall(rawCall, { root, approve, allowedTools, onProgress = () => {} }) {
  let call
  try { call = normalizeToolCall(rawCall) } catch (error) { return { ok: false, output: error.message } }
  const { name, args } = call
  if (Array.isArray(allowedTools) && !allowedTools.includes(name)) return { ok: false, output: `Tool is not enabled in the active agent profile: ${name}.` }
  const summary = {
    name,
    title: name === 'run_command' ? `Run command: ${String(args.command || '').slice(0, 160)}` : `${name.replace('_', ' ')}: ${String(args.path || '(missing path)').slice(0, 160)}`,
    description: 'The model requested this workspace operation. Review the arguments and decide whether to allow it once.',
    workspace: root || null,
    arguments: args,
  }
  onProgress({ name, status: 'awaiting-approval', summary })
  if (typeof approve !== 'function' || !(await approve(summary))) {
    onProgress({ name, status: 'denied' })
    return { ok: false, output: 'User denied this operation.' }
  }
  onProgress({ name, status: 'running' })
  try {
    const output = await perform(name, args, root)
    onProgress({ name, status: 'complete' })
    return { ok: true, output: String(output).slice(0, MAX_RESULT_CHARS) }
  } catch (error) {
    onProgress({ name, status: 'failed', error: error.message })
    return { ok: false, output: `Tool failed: ${error.message}` }
  }
}

async function perform(name, args, root) {
  if (name === 'list_files') {
    const target = await resolveWorkspacePath(root, args.path)
    const entries = await fs.readdir(target.absolute, { withFileTypes: true })
    return entries.slice(0, 200).map((entry) => `${entry.isDirectory() ? '[dir] ' : '[file] '}${entry.name}`).join('\n') || '(empty directory)'
  }
  if (name === 'read_file') {
    const target = await resolveWorkspacePath(root, args.path)
    const stat = await fs.stat(target.absolute)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('Only files up to 1 MB can be read.')
    return fs.readFile(target.absolute, 'utf8')
  }
  if (name === 'write_file') {
    if (typeof args.content !== 'string' || Buffer.byteLength(args.content, 'utf8') > MAX_FILE_BYTES) throw new Error('Content must be text no larger than 1 MB.')
    const target = await resolveWorkspacePath(root, args.path, { allowMissing: true })
    await fs.mkdir(path.dirname(target.absolute), { recursive: true })
    const parent = await fs.realpath(path.dirname(target.absolute))
    if (!within(target.workspace, parent)) throw new Error('Parent directory resolves outside the workspace.')
    const temp = `${target.absolute}.loam-${process.pid}.tmp`
    try {
      await fs.writeFile(temp, args.content, { encoding: 'utf8', flag: 'wx' })
      const confirmedParent = await fs.realpath(path.dirname(target.absolute))
      if (!within(target.workspace, confirmedParent)) throw new Error('Parent directory resolves outside the workspace.')
      await fs.rename(temp, target.absolute)
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
    return `Wrote ${target.relative} (${Buffer.byteLength(args.content, 'utf8')} bytes).`
  }
  if (name === 'run_command') {
    if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 4000) throw new Error('Command must be 1 to 4,000 characters.')
    const target = await resolveWorkspacePath(root, '.')
    return runCommand(args.command, target.absolute)
  }
  throw new Error('Tool is not available.')
}

function runCommand(command, cwd, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let timedOut = false
    const append = (chunk) => { if (output.length < MAX_RESULT_CHARS) output += chunk.toString('utf8').slice(0, MAX_RESULT_CHARS - output.length) }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      const suffix = timedOut ? `\n[stopped after ${Math.ceil(timeoutMs / 1000)} seconds]` : `\n[exit ${code ?? signal}]`
      resolve((output + suffix).slice(0, MAX_RESULT_CHARS))
    })
  })
}

module.exports = { TOOL_DEFINITIONS, executeToolCall, resolveWorkspacePath, normalizeToolCall, runCommand, MAX_FILE_BYTES, MAX_RESULT_CHARS }
