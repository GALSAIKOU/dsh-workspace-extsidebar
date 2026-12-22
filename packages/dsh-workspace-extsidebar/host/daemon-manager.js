/**
 * Workbench daemon lifecycle for the DSH Host half (L2 Phase 3).
 *
 * The Host process owns one loopback-only Workbench Daemon child process:
 *   - lazy start on the first shell bootstrap request (no work when unused);
 *   - workspace registry snapshot handed to the daemon at launch;
 *   - restart when the workspace set changes or when the shell asks for it;
 *   - graceful exit on plugin disposal (stdin close + bounded kill fallback).
 *
 * The daemon token is generated here, passed to the child on stdin
 * (`--token-stdin`), and returned only by the authenticated Host bootstrap
 * route to the same-origin shell. It never appears in argv, logs, URLs or the
 * instance metadata. Status snapshots omit it.
 *
 * The loopback bind address is chosen opposite to the DSH page's own host
 * family when possible (IPv4 page -> IPv6 daemon and vice versa) so a local
 * Web page gets a cross-site iframe (OOPIF) instead of sharing the DSH
 * renderer process. If that family cannot start, the other loopback family is
 * tried as a fallback. Desktop (`dsh-app://app`) is already cross-site to any
 * loopback address.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRipgrep } from './ripgrep.js'

const LOOPBACK_V4 = [127, 0, 0, 1].join('.')
const LOOPBACK_V6 = '::1'
const DEFAULT_DAEMON_ENTRY = fileURLToPath(new URL('../daemon/main.js', import.meta.url))
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') return error.message
  try {
    return String(error)
  } catch {
    return 'unprintable error'
  }
}

function hostnameOfHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return ''
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isIPv6LoopbackName(value) {
  return value === LOOPBACK_V6 || value === `[${LOOPBACK_V6}]`
}

function normalizeHostChoice(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (raw === LOOPBACK_V6 || raw === 'ipv6') return LOOPBACK_V6
  if (raw === LOOPBACK_V4 || raw === 'ipv4') return LOOPBACK_V4
  return undefined
}

/**
 * Collect the Host workspace registry into the daemon's root list. Missing or
 * unknown registry services simply yield no workspaces (the shell shows its
 * empty/failure card instead of any guess).
 */
export function collectHostWorkspaces(ctx, options = {}) {
  const registry = (() => {
    try {
      const live = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      return live ?? ctx?.workspaceRegistry
    } catch {
      return undefined
    }
  })()
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return []
  let entities
  try {
    entities = registry.list()
  } catch {
    return []
  }
  if (!Array.isArray(entities)) return []
  const seen = new Set()
  const workspaces = []
  for (const entity of entities) {
    if (entity === null || entity === undefined) continue
    let id = ''
    let root = ''
    let title = ''
    try {
      id = typeof entity.id === 'string' ? entity.id.trim() : ''
      root = typeof entity.path === 'string' ? entity.path.trim() : ''
      title = typeof entity.title === 'string' && entity.title.trim() !== '' ? entity.title.trim() : ''
    } catch {
      continue
    }
    if (id === '' || root === '' || seen.has(id)) continue
    let ok = false
    try {
      ok = statSync(root).isDirectory()
    } catch {
      ok = false
    }
    if (!ok) continue
    seen.add(id)
    workspaces.push({ id, title: title || basename(root), root })
  }
  return workspaces
}

function normalizeWorkspaces(raw) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (item === null || item === undefined || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const root = typeof item.root === 'string' ? item.root.trim() : ''
    if (id === '' || root === '' || seen.has(id)) continue
    seen.add(id)
    const title = typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim() : basename(root)
    out.push({ id, title, root })
  }
  return out
}

function fingerprintOf(workspaces) {
  return workspaces.map((item) => [item.id, item.title, item.root])
}

/**
 * Create the per-Host daemon lifecycle manager.
 *
 * @param {object} [options]
 * @param {() => Array<{id:string,title?:string,root:string}>|Promise<Array<{id:string,title?:string,root:string}>>} [options.workspacesProvider]
 * @param {() => Promise<string|undefined>|string|undefined} [options.resolveRipgrep]
 * @param {(scope: string, error: unknown) => void} [options.logError]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.daemonEntry]
 * @param {string} [options.nodeExecutable]
 * @param {NodeJS.Process} [options.processRef]
 * @param {typeof spawn} [options.spawnImpl]
 * @param {number} [options.startupTimeoutMs]
 * @param {number} [options.stopTimeoutMs]
 * @param {string} [options.logDir]
 * @param {string} [options.host] fixed loopback host override (`ipv4`/`ipv6` accepted)
 * @param {() => string} [options.tokenGenerator]
 */
export function createDaemonManager(options = {}) {
  const daemonEntry = options.daemonEntry ?? DEFAULT_DAEMON_ENTRY
  const nodeExecutable = options.nodeExecutable ?? process.execPath
  const processRef = options.processRef ?? process
  const spawnImpl = options.spawnImpl ?? spawn
  const workspacesProvider = options.workspacesProvider ?? (() => [])
  const resolveRipgrepHook =
    options.resolveRipgrep !== undefined ? options.resolveRipgrep : () => resolveRipgrep()
  const logError = typeof options.logError === 'function' ? options.logError : () => {}
  const envBase = options.env ?? process.env
  const startupTimeoutMs = Number.isFinite(options.startupTimeoutMs) ? Math.max(100, options.startupTimeoutMs) : 12000
  const stopTimeoutMs = Number.isFinite(options.stopTimeoutMs) ? Math.max(50, options.stopTimeoutMs) : 1500
  const explicitHost = normalizeHostChoice(options.host) ?? normalizeHostChoice(envBase.DSH_WORKSPACE_REGION_DAEMON_HOST)
  const tokenGenerator = options.tokenGenerator ?? (() => randomBytes(32).toString('hex'))
  const logDir = typeof options.logDir === 'string' && options.logDir !== '' ? resolve(options.logDir) : undefined

  let current = null
  let state = {
    status: 'idle',
    host: null,
    port: null,
    pid: null,
    url: null,
    token: null,
    workspaces: [],
    startedAt: null,
    lastError: null,
    lastExit: null,
    restarts: 0,
  }
  let queue = Promise.resolve()

  function serialize(task) {
    const run = queue.then(task, task)
    queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function snapshot(includeToken) {
    const info = {
      ok: true,
      name: 'dsh-workspace-extsidebar',
      version: PACKAGE_VERSION,
      protocol: 1,
      state: state.status,
      workspaces: state.workspaces.map((item) => ({
        id: item.id,
        title: item.title,
        rootPath: item.root,
        sessionId: item.id,
      })),
      host: state.host,
      port: state.port,
      pid: state.pid,
      url: state.url,
      startedAt: state.startedAt,
      restarts: state.restarts,
      lastError: state.lastError,
      lastExit: state.lastExit,
    }
    if (includeToken === true) info.token = state.token
    return info
  }

  function candidatesFor(requestHost) {
    if (explicitHost !== undefined) return [explicitHost]
    const pageHost = hostnameOfHostHeader(requestHost)
    if (isIPv6LoopbackName(pageHost)) return [LOOPBACK_V4, LOOPBACK_V6]
    return [LOOPBACK_V6, LOOPBACK_V4]
  }

  async function loadWorkspaces() {
    try {
      const raw = await workspacesProvider()
      return normalizeWorkspaces(raw)
    } catch (error) {
      logError('daemon-workspaces', error)
      throw new Error(`无法读取工作区列表：${errorText(error)}`)
    }
  }

  async function resolveRgPath() {
    try {
      const value = await resolveRipgrepHook()
      if (typeof value === 'string' && value !== '' && existsSync(value)) return value
    } catch {
      /* daemon falls back to its own resolver */
    }
    return undefined
  }

  function launchOnce({ host, workspaces, token, rgPath }) {
    return new Promise((resolveLaunch, rejectLaunch) => {
      const args = [daemonEntry]
      for (const workspace of workspaces) {
        args.push('--workspace', `${workspace.id}=${workspace.root}`)
      }
      args.push('--port', '0', '--host', host, '--token-stdin', '--exit-on-stdin-end')
      if (rgPath !== undefined) args.push('--rg', rgPath)
      if (logDir !== undefined) args.push('--log-dir', logDir)
      const env = { ...envBase, ELECTRON_RUN_AS_NODE: '1' }

      let child
      try {
        child = spawnImpl(nodeExecutable, args, {
          cwd: dirname(daemonEntry),
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        rejectLaunch(new Error(`无法启动独立工作台进程：${errorText(error)}`))
        return
      }

      let settled = false
      let stdoutBuffer = ''
      let stderrTail = ''
      const timer = setTimeout(() => {
        failStartup(new Error(`独立工作台启动超时（${startupTimeoutMs}ms）${stderrTail === '' ? '' : `：${stderrTail}`}`))
      }, startupTimeoutMs)

      const failStartup = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          child.kill()
        } catch {
          /* already gone */
        }
        rejectLaunch(error)
      }

      child.once('error', (error) => {
        failStartup(new Error(`无法启动独立工作台进程：${errorText(error)}`))
      })
      child.once('exit', (code, signal) => {
        if (!settled) {
          const detail = stderrTail === '' ? '' : `；stderr=${stderrTail}`
          failStartup(
            new Error(`独立工作台提前退出（code=${String(code)} signal=${String(signal)}）${detail}`),
          )
        }
      })
      if (child.stderr !== null && child.stderr !== undefined) {
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (chunk) => {
          stderrTail = `${stderrTail}${chunk}`.slice(-4000)
        })
      }
      if (child.stdout === null || child.stdout === undefined) {
        failStartup(new Error('独立工作台缺少 stdout 管道'))
        return
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        if (settled) return
        stdoutBuffer += chunk
        let newline = stdoutBuffer.indexOf('\n')
        while (newline !== -1) {
          const line = stdoutBuffer.slice(0, newline).trim()
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          if (line !== '') {
            let message = null
            try {
              message = JSON.parse(line)
            } catch {
              message = null
            }
            if (message !== null && message.type === 'ready') {
              if (message.token !== token) {
                failStartup(new Error('独立工作台握手校验失败'))
                return
              }
              if (typeof message.url !== 'string' || !message.url.startsWith('http://')) {
                failStartup(new Error('独立工作台未返回有效地址'))
                return
              }
              settled = true
              clearTimeout(timer)
              child.stdout.removeAllListeners('data')
              child.stdout.resume()
              const record = {
                child,
                host,
                token,
                url: message.url,
                port: typeof message.port === 'number' ? message.port : null,
                pid: typeof message.pid === 'number' ? message.pid : child.pid ?? null,
                workspaces,
                startedAt: Date.now(),
                stopping: false,
                exitInfo: null,
                exitResolvers: [],
              }
              record.exitPromise = new Promise((resolveExit) => {
                const onExit = (code, signal) => {
                  record.exitInfo = { code: code === null ? null : Number(code), signal: signal === null ? null : String(signal) }
                  for (const resolveOne of record.exitResolvers.splice(0)) resolveOne(record.exitInfo)
                  resolveExit(record.exitInfo)
                }
                child.once('exit', onExit)
              })
              record.exitPromise.then((exitInfo) => {
                if (record.stopping) return
                if (current !== record) return
                current = null
                state.status = 'failed'
                state.lastError = `独立工作台已退出（code=${String(exitInfo.code)} signal=${String(exitInfo.signal)}）`
                state.lastExit = { ...exitInfo, at: Date.now() }
                state.token = null
                state.url = null
                state.port = null
                state.pid = null
                state.host = null
                logError('daemon-exit', new Error(state.lastError))
              })
              resolveLaunch({ record, ready: message })
              return
            }
          }
          newline = stdoutBuffer.indexOf('\n')
        }
      })

      if (child.stdin === null || child.stdin === undefined) {
        failStartup(new Error('独立工作台缺少 stdin 管道'))
        return
      }
      child.stdin.on('error', () => {
        /* the child may already be gone; the exit listener reports it */
      })
      try {
        child.stdin.write(`${JSON.stringify({ type: 'init', token })}\n`)
      } catch (error) {
        failStartup(new Error(`独立工作台鉴权握手失败：${errorText(error)}`))
      }
    })
  }

  async function stopRecord(record) {
    if (record === null || record === undefined) return
    record.stopping = true
    try {
      if (record.child.stdin !== null && record.child.stdin !== undefined && !record.child.stdin.destroyed) {
        record.child.stdin.end()
      }
    } catch {
      /* already closed */
    }
    const exited = await Promise.race([
      record.exitPromise.then(() => true),
      new Promise((resolveWait) => {
        const timer = setTimeout(() => resolveWait(false), stopTimeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
    if (!exited) {
      try {
        record.child.kill()
      } catch {
        /* already gone */
      }
      await Promise.race([
        record.exitPromise,
        new Promise((resolveWait) => {
          const timer = setTimeout(resolveWait, 500)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
    }
  }

  async function stopCurrent() {
    const record = current
    current = null
    if (record !== null) await stopRecord(record)
  }

  async function startFor(requestHost, workspaces) {
    const token = tokenGenerator()
    const rgPath = await resolveRgPath()
    const hosts = candidatesFor(requestHost)
    let lastError = null
    for (const host of hosts) {
      try {
        const { record } = await launchOnce({ host, workspaces, token, rgPath })
        current = record
        state = {
          ...state,
          status: 'ready',
          host,
          port: record.port,
          pid: record.pid,
          url: record.url,
          token,
          workspaces,
          startedAt: record.startedAt,
          lastError: null,
          lastExit: null,
        }
        return
      } catch (error) {
        lastError = error
      }
    }
    state = {
      ...state,
      status: 'failed',
      host: null,
      port: null,
      pid: null,
      url: null,
      token: null,
      workspaces,
      lastError: errorText(lastError),
      lastExit: null,
    }
    logError('daemon-start', lastError)
    throw new Error(errorText(lastError))
  }

  async function ensureStartedInternal(requestHost) {
    let workspaces
    try {
      workspaces = await loadWorkspaces()
    } catch (error) {
      await stopCurrent()
      state = { ...state, status: 'failed', token: null, url: null, port: null, pid: null, host: null, lastError: errorText(error) }
      throw error
    }
    if (workspaces.length === 0) {
      await stopCurrent()
      state = {
        ...state,
        status: 'no-workspace',
        host: null,
        port: null,
        pid: null,
        url: null,
        token: null,
        workspaces: [],
        lastError: null,
        lastExit: null,
      }
      return
    }
    const nextFingerprint = JSON.stringify(fingerprintOf(workspaces))
    if (
      current !== null &&
      state.status === 'ready' &&
      state.token !== null &&
      current.exitInfo === null &&
      JSON.stringify(fingerprintOf(current.workspaces)) === nextFingerprint
    ) {
      return
    }
    await stopCurrent()
    state = { ...state, status: 'starting', workspaces, lastError: null }
    await startFor(requestHost, workspaces)
    if (current !== null) current.fingerprint = nextFingerprint
  }

  return {
    /** Ensure a daemon is running for the current workspace set and return bootstrap info (with token). */
    bootstrap(requestHost) {
      return serialize(async () => {
        await ensureStartedInternal(requestHost)
        return snapshot(true)
      })
    },
    /** Lifecycle snapshot without the access token. */
    status() {
      return serialize(async () => snapshot(false))
    },
    /** Stop the current child (if any) and start a fresh one with a new token/port. */
    restart(requestHost) {
      return serialize(async () => {
        await stopCurrent()
        state = { ...state, status: 'idle', restarts: state.restarts + 1 }
        await ensureStartedInternal(requestHost)
        return snapshot(true)
      })
    },
    /** Stop the current child and leave the manager stopped. */
    stop() {
      return serialize(async () => {
        await stopCurrent()
        state = {
          ...state,
          status: 'stopped',
          host: null,
          port: null,
          pid: null,
          url: null,
          token: null,
          workspaces: [],
          lastError: null,
          lastExit: null,
        }
        return snapshot(false)
      })
    },
  }
}
