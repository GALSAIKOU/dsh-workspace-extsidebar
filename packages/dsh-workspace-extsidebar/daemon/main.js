/**
 * CLI entry for the standalone Workbench Daemon.
 *
 * Prints one JSON line to stdout when ready:
 *   {"type":"ready","url":...,"port":...,"token":...,"pid":...,"workspaces":[...]}
 * Launchers can send the token on stdin instead of argv (`--token-stdin`):
 * write one line `{"type":"init","token":"..."}` (or the raw token) and keep
 * the pipe open together with `--exit-on-stdin-end` so the daemon lives
 * exactly as long as its parent shell.
 *
 * Examples:
 *   echo '{"type":"init","token":"..."}' | node daemon/main.js --workspace demo=<root> --token-stdin --exit-on-stdin-end
 *   node daemon/main.js --config daemon.json --port 0 --log-dir <dir>
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { createDaemon } from './server.js'

const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

function usage() {
  return [
    'Usage: node daemon/main.js (--workspace <id>=<root> ... | --config <file>) [options]',
    '',
    'Options:',
    '  --workspace <id>=<root>   Register a workspace (repeatable)',
    '  --config <file>           JSON config: {workspaces:[{id,title?,root}], port?, host?, token?, logDir?, instanceFile?}',
    '  --port <n>                Listen port (default 0 = ephemeral)',
    '  --host <loopback>         Loopback bind address (default IPv4 loopback)',
    '  --token <value>           Override the generated access token (visible in argv; prefer --token-stdin)',
    '  --token-stdin             Read the token from the first stdin line (JSON {"token"} or raw token)',
    '  --exit-on-stdin-end       Exit when the parent closes our stdin pipe',
    '  --rg <file>               Explicit ripgrep executable (otherwise env/bundled resolution)',
    '  --log-dir <dir>           Daemon-owned log directory (default: OS temp workspace daemon logs)',
    '  --instance-file <path>    Single-instance lock file (contains pid/url, never the token)',
    '  --help                    Show this help',
  ].join('\n')
}

function parseArgs(argv) {
  const result = {
    workspaces: [],
    port: undefined,
    host: undefined,
    token: undefined,
    tokenStdin: false,
    config: undefined,
    exitOnStdinEnd: false,
    rg: undefined,
    logDir: undefined,
    instanceFile: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      result.help = true
      continue
    }
    if (arg === '--exit-on-stdin-end') {
      result.exitOnStdinEnd = true
      continue
    }
    if (arg === '--token-stdin') {
      result.tokenStdin = true
      continue
    }
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`missing value for ${arg}`)
    if (arg === '--workspace') {
      const at = value.indexOf('=')
      if (at > 0) {
        const id = value.slice(0, at).trim()
        const root = value.slice(at + 1).trim()
        if (id === '' || root === '') throw new Error('--workspace expects <id>=<root>')
        result.workspaces.push({ id, root })
      } else {
        const root = value.trim()
        if (root === '') throw new Error('--workspace expects <id>=<root>')
        result.workspaces.push({ id: basename(resolve(root)), root })
      }
      index += 1
      continue
    }
    if (arg === '--config') {
      result.config = value
      index += 1
      continue
    }
    if (arg === '--port') {
      const port = Number(value)
      if (!Number.isFinite(port) || port < 0) throw new Error('--port must be a non-negative number')
      result.port = Math.floor(port)
      index += 1
      continue
    }
    if (arg === '--host') {
      result.host = value
      index += 1
      continue
    }
    if (arg === '--token') {
      result.token = value
      index += 1
      continue
    }
    if (arg === '--log-dir') {
      result.logDir = value
      index += 1
      continue
    }
    if (arg === '--rg') {
      if (value.trim() === '') throw new Error('--rg expects a path')
      result.rg = value.trim()
      index += 1
      continue
    }
    if (arg === '--instance-file') {
      result.instanceFile = value
      index += 1
      continue
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return result
}

function loadConfig(configPath) {
  const raw = readFileSync(resolve(configPath), 'utf8')
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object') throw new Error('daemon config must be a JSON object')
  if (parsed.workspaces !== undefined && !Array.isArray(parsed.workspaces)) {
    throw new Error('daemon config workspaces must be an array')
  }
  return parsed
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

function readInstanceFile(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined
  } catch {
    return undefined
  }
}

function acquireInstanceFile(lockPath, info) {
  mkdirSync(dirname(lockPath), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockPath, JSON.stringify(info), { flag: 'wx', mode: 0o600 })
      return { path: lockPath }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      const existing = readInstanceFile(lockPath)
      if (existing !== undefined && existing.pid !== process.pid && processAlive(existing.pid)) {
        const label = existing.url ? `, url ${String(existing.url)}` : ''
        const failure = new Error(`another daemon is already running (pid ${String(existing.pid)}${label})`)
        failure.code = 'instance-running'
        failure.existing = existing
        throw failure
      }
      try {
        rmSync(lockPath, { force: true })
      } catch {
        /* retry once */
      }
    }
  }
  throw new Error(`cannot acquire instance file: ${lockPath}`)
}

function updateInstanceFile(lock, info) {
  if (lock === null) return
  try {
    writeFileSync(lock.path, JSON.stringify(info), { mode: 0o600 })
  } catch {
    /* best effort; the pid entry already guards single-instance */
  }
}

function releaseInstanceFile(lock) {
  if (lock === null) return
  try {
    const existing = readInstanceFile(lock.path)
    if (existing === undefined || existing.pid === process.pid) rmSync(lock.path, { force: true })
  } catch {
    /* best effort */
  }
}

function parseHandshakeLine(line) {
  const trimmed = line.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed)
    const token =
      typeof parsed?.token === 'string'
        ? parsed.token
        : typeof parsed?.accessToken === 'string'
          ? parsed.accessToken
          : ''
    return token
  }
  return trimmed
}

/**
 * Read the token handshake from stdin. After resolving, the data listener is
 * removed but the end/close listener stays so `onClosed` can note that the
 * parent pipe closed while the daemon was still starting.
 */
function readTokenFromStdin(onClosed) {
  return new Promise((resolveToken, rejectToken) => {
    let buffer = ''
    let settled = false
    const onData = (chunk) => {
      buffer += chunk.toString('utf8')
      const at = buffer.indexOf('\n')
      if (at === -1) {
        if (buffer.length > 64 * 1024) {
          settleError('handshake line too long')
        }
        return
      }
      let token
      try {
        token = parseHandshakeLine(buffer.slice(0, at))
      } catch (error) {
        settleError(error instanceof Error ? error.message : String(error))
        return
      }
      if (token === '') {
        settleError('handshake token missing')
        return
      }
      settled = true
      process.stdin.off('data', onData)
      resolveToken(token)
    }
    const onEnd = () => {
      if (!settled) {
        settleError('stdin closed before token handshake')
        return
      }
      onClosed()
    }
    const onError = (error) => {
      if (!settled) settleError(error instanceof Error ? error.message : 'stdin error')
      else onClosed()
    }
    const settleError = (message) => {
      if (settled) return
      settled = true
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
      process.stdin.off('close', onEnd)
      process.stdin.off('error', onError)
      rejectToken(new Error(message))
    }
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
    process.stdin.on('close', onEnd)
    process.stdin.on('error', onError)
    process.stdin.resume()
  })
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n${usage()}\n`)
    process.exitCode = 2
    return
  }
  if (args.help) {
    process.stdout.write(`${usage()}\n`)
    return
  }
  let config = {}
  if (args.config !== undefined) {
    try {
      config = loadConfig(args.config)
    } catch (error) {
      process.stderr.write(`daemon: cannot read config: ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 2
      return
    }
  }
  const workspaces = [...(Array.isArray(config.workspaces) ? config.workspaces : []), ...args.workspaces]
  if (workspaces.length === 0) {
    process.stderr.write(`daemon: no workspaces configured\n${usage()}\n`)
    process.exitCode = 2
    return
  }
  const configToken = typeof config.token === 'string' && config.token !== '' ? config.token : undefined
  if (args.tokenStdin && (args.token !== undefined || configToken !== undefined)) {
    process.stderr.write('daemon: --token-stdin cannot be combined with --token or config.token\n')
    process.exitCode = 2
    return
  }
  const logDir = args.logDir ?? (typeof config.logDir === 'string' && config.logDir !== '' ? config.logDir : undefined)
  const rgInput = args.rg ?? (typeof config.rg === 'string' && config.rg !== '' ? config.rg : undefined)
  if (rgInput !== undefined) {
    const rgPath = resolve(rgInput)
    if (!existsSync(rgPath)) {
      process.stderr.write(`daemon: ripgrep executable does not exist: ${rgPath}\n`)
      process.exitCode = 2
      return
    }
    // Reused host routes resolve ripgrep through this environment hook.
    process.env.DSH_WORKSPACE_REGION_RG = rgPath
  }
  const instanceFileInput =
    args.instanceFile ?? (typeof config.instanceFile === 'string' && config.instanceFile !== '' ? config.instanceFile : undefined)
  const instanceFilePath = instanceFileInput === undefined ? undefined : resolve(instanceFileInput)

  let lock = null
  let daemon = null
  let stopping = false
  let stdinClosedDuringHandshake = false
  const releaseLock = () => {
    if (lock === null) return
    releaseInstanceFile(lock)
    lock = null
  }
  const shutdown = (exitCode = 0) => {
    if (stopping) return
    stopping = true
    const finish = () => {
      releaseLock()
      process.exit(exitCode)
    }
    if (daemon === null) {
      finish()
      return
    }
    daemon
      .close()
      .catch(() => {})
      .finally(finish)
  }
  process.on('exit', releaseLock)

  try {
    if (instanceFilePath !== undefined) {
      try {
        lock = acquireInstanceFile(instanceFilePath, {
          pid: process.pid,
          version: PACKAGE_VERSION,
          startedAt: new Date().toISOString(),
        })
      } catch (error) {
        if (error && error.code === 'instance-running') {
          process.stderr.write(`daemon: ${error.message}\n`)
          process.exitCode = 3
          return
        }
        throw error
      }
    }
    let token = args.token ?? configToken
    if (args.tokenStdin) {
      try {
        token = await readTokenFromStdin(() => {
          stdinClosedDuringHandshake = true
        })
      } catch (error) {
        process.stderr.write(`daemon: token handshake failed: ${error instanceof Error ? error.message : String(error)}\n`)
        releaseLock()
        process.exitCode = 2
        return
      }
    }
    const options = {
      workspaces,
      port: args.port ?? (typeof config.port === 'number' ? config.port : 0),
      token,
    }
    const host = args.host ?? (typeof config.host === 'string' ? config.host : undefined)
    if (host !== undefined) options.host = host
    if (logDir !== undefined) options.logDir = logDir
    daemon = await createDaemon(options)
  } catch (error) {
    releaseLock()
    process.stderr.write(`daemon: failed to start: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
    return
  }

  const ready = {
    type: 'ready',
    url: daemon.url,
    port: daemon.port,
    token: daemon.token,
    pid: process.pid,
    version: PACKAGE_VERSION,
    workspaces: daemon.workspaces,
    logDir: daemon.logDir,
  }
  process.stdout.write(`${JSON.stringify(ready)}\n`)
  if (lock !== null) {
    lock = {
      path: lock.path,
    }
    updateInstanceFile(lock, {
      pid: process.pid,
      version: PACKAGE_VERSION,
      startedAt: new Date().toISOString(),
      url: daemon.url,
      port: daemon.port,
      workspaceCount: daemon.workspaces.length,
    })
  }

  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))
  if (args.exitOnStdinEnd) {
    process.stdin.on('end', () => shutdown(0))
    process.stdin.on('close', () => shutdown(0))
    if (stdinClosedDuringHandshake) {
      shutdown(0)
      return
    }
    process.stdin.resume()
  } else if (args.tokenStdin) {
    process.stdin.pause()
    if (typeof process.stdin.unref === 'function') process.stdin.unref()
  }
}

main().catch((error) => {
  process.stderr.write(`daemon: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exitCode = 1
})
