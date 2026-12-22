/**
 * Thin Host routes for the standalone workbench shell (L2 Phase 3).
 *
 *   GET  /workspace-region/daemon/bootstrap   -> ensure daemon + { url, token, workspaces, ... }
 *   GET  /workspace-region/daemon/status      -> lifecycle snapshot without token
 *   POST /workspace-region/daemon/restart     -> stop + fresh child (new token/port)
 *   POST /workspace-region/daemon/shutdown    -> stop the child until next bootstrap
 *   *    /workspace-region/daemon/proxy/*     -> same-origin reverse proxy to the
 *                                               daemon (remote-Web mode only)
 *
 * The data routes every UI needs normally live on the daemon's own loopback
 * origin and are reused from `host/`. A remote Web browser cannot reach the
 * DSH host's loopback address, so in that mode bootstrap returns the same-origin
 * proxy base URL instead and this prefix streams requests to the daemon while
 * translating the UI's bearer/cookie auth (never DSH session cookies). Only
 * this lifecycle/proxy surface stays on the DSH Host; it is fenced by the same
 * connection trust check as every other plugin route and never logs the token.
 */
import { proxyDaemonRequest } from '../daemon-proxy.js'
import { FsError, respondError, writeJson } from '../wire.js'

const PROXY_PREFIX = '/workspace-region/daemon/proxy'
const LOOPBACK_V4 = [127, 0, 0, 1].join('.')

function forbidden(res) {
  writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
}

function methodNotAllowed(res) {
  writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
}

function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return false
  try {
    const host = new URL(`http://${hostHeader}`).hostname.toLowerCase()
    return (
      host === 'localhost' ||
      host === LOOPBACK_V4 ||
      host === '::1' ||
      host === '[::1]' ||
      host.startsWith('127.')
    )
  } catch {
    return false
  }
}

function wantsProxy(req, requestHost) {
  const strategy = req.headers?.['x-wsr-strategy']
  if (strategy === 'proxy') return true
  if (strategy === 'direct') return false
  return requestHost !== undefined && !isLoopbackHostHeader(requestHost)
}

function withContainer(payload, proxyMode) {
  if (!proxyMode) return { ...payload, container: 'direct' }
  return {
    ...payload,
    container: 'proxy',
    url: payload.state === 'ready' && typeof payload.url === 'string' && payload.url !== '' ? PROXY_PREFIX : payload.url,
  }
}

export async function handleDaemonShell(req, res, fence, manager) {
  if (!fence(req)) {
    forbidden(res)
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const method = req.method ?? 'GET'
  const requestHost = typeof req.headers?.host === 'string' ? req.headers.host : undefined

  if (url.pathname === PROXY_PREFIX || url.pathname.startsWith(`${PROXY_PREFIX}/`)) {
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      methodNotAllowed(res)
      return
    }
    if (url.pathname === PROXY_PREFIX) {
      res.writeHead(308, { location: `${PROXY_PREFIX}/${url.search}` })
      res.end()
      return
    }
    try {
      const status = await manager.status()
      if (status.state !== 'ready' || typeof status.url !== 'string' || status.url === '') {
        writeJson(res, 502, {
          ok: false,
          error: { code: 'daemon-unavailable', message: 'workbench daemon is not running' },
        })
        return
      }
      const suffix = url.pathname.slice(PROXY_PREFIX.length) || '/'
      await proxyDaemonRequest(req, res, status.url, suffix, url.search)
    } catch (error) {
      if (!res.headersSent) {
        writeJson(res, 502, {
          ok: false,
          error: { code: 'daemon-unavailable', message: error instanceof Error ? error.message : String(error) },
        })
      }
    }
    return
  }

  const action = url.pathname.replace(/^\/workspace-region\/daemon\/?/, '').replace(/\/+$/, '')

  try {
    if (action === 'bootstrap') {
      if (method !== 'GET') {
        methodNotAllowed(res)
        return
      }
      const payload = await manager.bootstrap(requestHost)
      writeJson(res, 200, { ...withContainer(payload, wantsProxy(req, requestHost)), via: 'host' })
      return
    }
    if (action === 'status') {
      if (method !== 'GET') {
        methodNotAllowed(res)
        return
      }
      const payload = await manager.status()
      writeJson(res, 200, { ...payload, via: 'host' })
      return
    }
    if (action === 'restart') {
      if (method !== 'POST') {
        methodNotAllowed(res)
        return
      }
      const payload = await manager.restart(requestHost)
      writeJson(res, 200, { ...withContainer(payload, wantsProxy(req, requestHost)), via: 'host' })
      return
    }
    if (action === 'shutdown') {
      if (method !== 'POST') {
        methodNotAllowed(res)
        return
      }
      const payload = await manager.stop()
      writeJson(res, 200, { ...payload, via: 'host' })
      return
    }
    throw new FsError('not-found', 'not found', 404)
  } catch (error) {
    if (error instanceof FsError) {
      respondError(res, error, 'bad-request')
      return
    }
    writeJson(res, 502, {
      ok: false,
      via: 'host',
      state: 'failed',
      error: { code: 'daemon-unavailable', message: error instanceof Error ? error.message : String(error) },
    })
  }
}
