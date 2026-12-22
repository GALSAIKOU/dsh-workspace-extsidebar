/**
 * Standalone Workbench Daemon (L2).
 *
 * Runs the workspace workbench backend in its own process, isolated from the
 * DSH host event loop. It binds a loopback-only HTTP listener, guards every
 * data route with a per-launch random bearer token plus loopback Host/Origin
 * checks, serves the standalone UI shell, and reuses the plugin's existing
 * `host/routes/*` handlers through a small workspace-context adapter.
 *
 * Security model:
 *   - loopback binding only; Host header must name a loopback host;
 *   - Origin, when present, must match the request Host (same-origin UI only);
 *   - API data routes require `Authorization: Bearer <token>` (or x-wsr-token /
 *     optional same-origin cookie). Static shell and vendored chunks are public
 *     because they carry no workspace data;
 *   - workspace paths keep the existing lexical containment checks and the
 *     existing 8 MB JSON body limit; external paths remain token handles.
 *
 * No DSH dependency: the context adapter only answers `sessions.get` and
 * `sessionPersistence.stat` with the registered workspace roots.
 */
import { createReadStream, readFileSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleChunk } from '../host/chunks.js'
import { handleFs } from '../host/routes/fs.js'
import { handleGit } from '../host/routes/git.js'
import { handleVcs } from '../host/routes/tortoise.js'
import { handleRaw } from '../host/routes/files.js'
import { handleResource } from '../host/routes/res.js'
import { handleClientLog } from '../host/routes/clientlog.js'
import { handleWorkspaceList, handleWorkspaceWatch } from '../host/routes/daemon.js'
import { logPluginError } from '../host/log.js'
import { FsError, writeJson } from '../host/wire.js'

const LOOPBACK_V4 = [127, 0, 0, 1].join('.')
const LOOPBACK_V6 = '::1'
const STANDALONE_DIR = fileURLToPath(new URL('../standalone/', import.meta.url))
const VENDOR_REACT_DIR = fileURLToPath(new URL('../vendor/react/', import.meta.url))
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const ASSET_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
}

const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'"

function isLoopbackHostName(hostname) {
  const value = String(hostname || '').toLowerCase()
  return value === 'localhost' || value === LOOPBACK_V4 || value === LOOPBACK_V6 || value === `[${LOOPBACK_V6}]`
}

function hostnameFromHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return ''
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function baseRequestAllowed(req) {
  if (!isLoopbackHostName(hostnameFromHeader(req.headers.host))) return false
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  try {
    const parsed = new URL(origin)
    return parsed.protocol === 'http:' && parsed.host.toLowerCase() === String(req.headers.host || '').toLowerCase()
  } catch {
    return false
  }
}

function cookieToken(req) {
  const header = req.headers.cookie
  if (typeof header !== 'string' || header === '') return ''
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at === -1) continue
    if (part.slice(0, at).trim() !== 'wsr_token') continue
    try {
      return decodeURIComponent(part.slice(at + 1).trim())
    } catch {
      return part.slice(at + 1).trim()
    }
  }
  return ''
}

function tokenFromRequest(req) {
  const authorization = req.headers.authorization
  if (typeof authorization === 'string' && authorization !== '') {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match !== null) return match[1].trim()
  }
  const header = req.headers['x-wsr-token']
  if (typeof header === 'string' && header !== '') return header.trim()
  return cookieToken(req)
}

function tokenMatches(candidate, expected) {
  if (typeof candidate !== 'string' || candidate === '') return false
  const left = Buffer.from(candidate)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function normalizeWorkspaces(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('daemon: at least one workspace is required')
  }
  const seen = new Set()
  const workspaces = []
  for (const item of input) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    const rootInput = typeof item?.root === 'string' ? item.root : typeof item?.path === 'string' ? item.path : ''
    if (id === '') throw new Error('daemon: every workspace needs a non-empty id')
    if (seen.has(id)) throw new Error(`daemon: duplicate workspace id "${id}"`)
    if (rootInput === '') throw new Error(`daemon: workspace "${id}" needs a root path`)
    const root = resolve(rootInput)
    let info
    try {
      info = statSync(root)
    } catch {
      throw new Error(`daemon: workspace root does not exist: ${root}`)
    }
    if (!info.isDirectory()) throw new Error(`daemon: workspace root is not a directory: ${root}`)
    seen.add(id)
    workspaces.push(
      Object.freeze({
        id,
        title: typeof item.title === 'string' && item.title !== '' ? item.title : basename(root),
        root,
      }),
    )
  }
  return workspaces
}

function createWorkspaceContext(workspaces) {
  const sessions = new Map()
  for (const workspace of workspaces) {
    sessions.set(workspace.id, {
      header: { cwd: workspace.root, id: workspace.id, title: workspace.title },
    })
  }
  return {
    sessions: {
      get(sessionId) {
        return sessions.get(sessionId)
      },
    },
    get(name) {
      if (name === 'sessionPersistence') {
        return {
          async stat(sessionId) {
            const row = sessions.get(sessionId)
            return row === undefined ? undefined : { header: row.header }
          },
        }
      }
      return undefined
    },
  }
}

function errorResponse(res, status, code, message) {
  if (res.headersSent) {
    try {
      res.destroy()
    } catch {
      /* socket already gone */
    }
    return
  }
  writeJson(res, status, { ok: false, error: { code, message } })
}

async function serveStaticFile(req, res, rootDir, relativeName) {
  const safeName = relativeName.replace(/^\/+/, '')
  if (safeName === '' || safeName.includes('..') || safeName.includes('\\')) {
    errorResponse(res, 404, 'not-found', 'not found')
    return
  }
  const rootAbs = resolve(rootDir)
  const absolute = resolve(rootAbs, safeName)
  const rootWithSep = rootAbs + sep
  if (!absolute.startsWith(rootWithSep)) {
    errorResponse(res, 404, 'not-found', 'not found')
    return
  }
  const type = ASSET_TYPES[extname(absolute).toLowerCase()]
  if (type === undefined) {
    errorResponse(res, 404, 'not-found', 'not found')
    return
  }
  let info
  try {
    info = await stat(absolute)
  } catch {
    errorResponse(res, 404, 'not-found', 'not found')
    return
  }
  if (!info.isFile()) {
    errorResponse(res, 404, 'not-found', 'not found')
    return
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': info.size,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(relativeName.endsWith('.html') ? { 'content-security-policy': HTML_CSP } : {}),
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  await new Promise((resolveDone) => {
    const stream = createReadStream(absolute)
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolveDone()
    }
    stream.on('error', () => {
      res.destroy()
      finish()
    })
    stream.on('end', finish)
    stream.pipe(res)
  })
}

function normalizeAssetName(pathname) {
  try {
    const decoded = decodeURIComponent(pathname)
    return decoded.startsWith('/assets/') ? decoded.slice('/assets/'.length) : ''
  } catch {
    return ''
  }
}

/**
 * Create and start one daemon instance.
 *
 * @param {object} options
 * @param {Array<{id: string, root: string, title?: string}>} options.workspaces
 * @param {number} [options.port=0]
 * @param {string} [options.host] loopback address only
 * @param {string} [options.token] override token (tests/launcher); generated when absent
 * @returns {Promise<{server: import('node:http').Server, port: number, url: string, token: string, workspaces: Array<{id:string,title:string,root:string,sessionId:string}>, close: () => Promise<void>}>}
 */
export async function createDaemon(options = {}) {
  const workspaces = normalizeWorkspaces(options.workspaces)
  const host = options.host === undefined ? LOOPBACK_V4 : String(options.host)
  if (host !== LOOPBACK_V4 && host !== LOOPBACK_V6) {
    throw new Error('daemon: host must be a loopback address')
  }
  const token = typeof options.token === 'string' && options.token !== '' ? options.token : randomBytes(32).toString('hex')
  const port = Number.isFinite(options.port) ? Math.max(0, Math.floor(options.port)) : 0
  const logDir =
    typeof options.logDir === 'string' && options.logDir !== ''
      ? resolve(options.logDir)
      : join(tmpdir(), 'dsh-workspace-extsidebar-daemon', 'logs')
  const startedAt = Date.now()
  const ctx = createWorkspaceContext(workspaces)
  const publicWorkspaces = workspaces.map((workspace) => ({
    id: workspace.id,
    title: workspace.title,
    rootPath: workspace.root,
    sessionId: workspace.id,
  }))

  const fence = (req) => baseRequestAllowed(req) && tokenMatches(tokenFromRequest(req), token)
  const publicFence = (req) => baseRequestAllowed(req)

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      const expected = error instanceof FsError
      const status = expected ? error.status : 500
      const code = expected ? error.code : 'internal'
      if (!expected) logPluginError('daemon-route', error, { logDir })
      if (process.env.DSH_WSR_DAEMON_DEBUG === '1') console.error('wsr-daemon route error:', error)
      if (res.headersSent) {
        try {
          res.destroy()
        } catch {
          /* already gone */
        }
      } else {
        errorResponse(res, status, code, error instanceof Error ? error.message : String(error))
      }
    })
  })

  async function route(req, res) {
    if (!baseRequestAllowed(req)) {
      errorResponse(res, 403, 'forbidden', 'forbidden')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        errorResponse(res, 405, 'method-error', 'method not allowed')
        return
      }
      await serveStaticFile(req, res, STANDALONE_DIR, 'index.html')
      return
    }
    if (pathname.startsWith('/assets/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        errorResponse(res, 405, 'method-error', 'method not allowed')
        return
      }
      const assetName = normalizeAssetName(pathname)
      if (assetName.startsWith('vendor/')) {
        await serveStaticFile(req, res, VENDOR_REACT_DIR, assetName.slice('vendor/'.length))
      } else {
        await serveStaticFile(req, res, STANDALONE_DIR, assetName)
      }
      return
    }
    if (pathname.startsWith('/workspace-region/bundle/')) {
      await handleChunk(req, res, publicFence)
      return
    }
    if (pathname === '/workspace-region/daemon/health') {
      if (method !== 'GET') {
        errorResponse(res, 405, 'method-error', 'method not allowed')
        return
      }
      if (!fence(req)) {
        errorResponse(res, 403, 'forbidden', 'forbidden')
        return
      }
      writeJson(res, 200, {
        ok: true,
        name: 'dsh-workspace-extsidebar',
        version: PACKAGE_VERSION,
        protocol: 1,
        standalone: true,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        workspaces: publicWorkspaces.length,
      })
      return
    }
    if (pathname === '/workspace-region/daemon/bootstrap') {
      if (method !== 'GET' && method !== 'POST') {
        errorResponse(res, 405, 'method-error', 'method not allowed')
        return
      }
      if (!fence(req)) {
        errorResponse(res, 403, 'forbidden', 'forbidden')
        return
      }
      writeJson(res, 200, {
        ok: true,
        name: 'dsh-workspace-extsidebar',
        version: PACKAGE_VERSION,
        protocol: 1,
        standalone: true,
        workspaces: publicWorkspaces,
      })
      return
    }
    if (pathname === '/workspace-region/daemon/list') {
      await handleWorkspaceList(req, res, ctx, fence)
      return
    }
    if (pathname === '/workspace-region/daemon/watch') {
      await handleWorkspaceWatch(req, res, ctx, fence)
      return
    }
    if (pathname.startsWith('/workspace-region/fs')) {
      await handleFs(req, res, ctx, fence)
      return
    }
    if (pathname.startsWith('/workspace-region/git')) {
      await handleGit(req, res, ctx, fence)
      return
    }
    if (pathname.startsWith('/workspace-region/vcs')) {
      await handleVcs(req, res, ctx, fence)
      return
    }
    if (pathname === '/workspace-region/raw') {
      await handleRaw(req, res, ctx, fence)
      return
    }
    if (pathname.startsWith('/workspace-region/res')) {
      await handleResource(req, res, ctx, fence)
      return
    }
    if (pathname === '/workspace-region/clientlog') {
      await handleClientLog(req, res, fence, { logDir })
      return
    }
    errorResponse(res, 404, 'not-found', 'not found')
  }

  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      server.off('listening', onListening)
      rejectListen(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolveListen()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  const urlHost = host === LOOPBACK_V6 ? `[${host}]` : host
  const url = `http://${urlHost}:${actualPort}`

  async function close() {
    for (const socket of [...sockets]) {
      try {
        socket.destroy()
      } catch {
        /* already closed */
      }
    }
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolveClose) => {
      server.close(() => resolveClose())
    })
  }

  return { server, port: actualPort, url, token, workspaces: publicWorkspaces, logDir, close }
}
