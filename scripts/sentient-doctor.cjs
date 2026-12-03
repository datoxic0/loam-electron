'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const loamRoot = path.resolve(__dirname, '..')
const projectRoot = path.resolve(loamRoot, '..')
const palaceRoot = path.join(projectRoot, 'localpalace')
const electronExe = path.join(loamRoot, 'node_modules', 'electron', 'dist', 'electron.exe')
let critical = 0
let warnings = 0

function log(level, message) {
  console.log(`[${level}] ${message}`)
}

function requirePath(file, label) {
  if (fs.existsSync(file)) log('OK', `${label}: ${file}`)
  else { log('CRITICAL', `${label} is missing: ${file}`); critical += 1 }
}

async function main() {
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)
  if (nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 22)) log('OK', `Node.js ${process.versions.node}`)
  else { log('CRITICAL', `Node.js ${process.versions.node} is below required 24.22`); critical += 1 }

  requirePath(path.join(loamRoot, 'package.json'), 'Loam project')
  requirePath(path.join(loamRoot, 'node_modules', 'electron', 'package.json'), 'Electron package')
  requirePath(electronExe, 'Electron executable')
  requirePath(path.join(palaceRoot, '__main__.py'), 'Sibling LocalPalace project')
  requirePath(path.join(palaceRoot, 'pyproject.toml'), 'LocalPalace dependency manifest')

  const python = spawnSync('python', ['-c', 'import sys; import fastapi, uvicorn, pydantic, psutil, duckdb; sys.exit(0 if sys.version_info >= (3, 10) else 2)'], {
    cwd: projectRoot, encoding: 'utf8', windowsHide: true,
  })
  if (python.error) { log('CRITICAL', `Python check could not start: ${python.error.message}`); critical += 1 }
  else if (python.status === 0) log('OK', 'Python 3.10+ and LocalPalace runtime packages')
  else { log('WARNING', 'Python or LocalPalace runtime packages are missing; choose Repair project dependencies.'); warnings += 1 }

  if (fs.existsSync(electronExe)) {
    const probe = spawnSync(electronExe, ['--version'], { cwd: loamRoot, encoding: 'utf8', windowsHide: true, timeout: 15000 })
    if (probe.error) {
      log('CRITICAL', `Windows could not start Electron: ${probe.error.message}`)
      log('INFO', 'If this is an Application Control block, have the device administrator approve the Electron executable.')
      critical += 1
    } else if (probe.status === 0) log('OK', `Electron launch probe: ${(probe.stdout || '').trim()}`)
    else { log('CRITICAL', `Electron launch probe exited with code ${probe.status}`); critical += 1 }
  }

  try {
    const response = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(1500) })
    const payload = await response.json().catch(() => ({}))
    if (response.ok && payload.service === 'localpalace') log('OK', 'LocalPalace health check at 127.0.0.1:8000')
    else { log('WARNING', 'Port 8000 is responding, but it is not LocalPalace. The launcher will not stop it.'); warnings += 1 }
  } catch { log('WARNING', 'LocalPalace is not running yet; the launcher will start it.'); warnings += 1 }

  console.log('-'.repeat(60))
  console.log(`Summary: ${critical} critical, ${warnings} warning(s)`)
  process.exitCode = critical ? 1 : 0
}

main().catch((error) => {
  log('CRITICAL', error.message)
  process.exitCode = 1
})
