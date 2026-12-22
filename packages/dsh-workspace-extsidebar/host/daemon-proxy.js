/**
 * Same-origin reverse proxy from the DSH Host to the Workbench Daemon.
 *
 * Used only for the remote-Web container mode: a browser opened through a
 * non-loopback address cannot reach the daemon's loopback listener on the DSH
 * host. The Host therefore exposes a fenced prefix on its own origin and
 * forwards it to the current daemon loopback URL. The daemon token never needs
 * to be stored here: the UI's bearer header (or the same-origin `wsr_token`
 * cookie used by raw image subresources) is translated to an Authorization
 * header, while DSH session cookies are not forwarded.
 */
import { request as httpRequest } from 'node:http'

const FORWARDED_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'authorization',
  'content-length',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'range',
]

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function cookieToken(header) {
  if (typeof header !== 'string' || header === '') return ''
  for (const part of header.split(';')) {
    const at = part.indexOf('=')
    if (at === -1) continue
    if (part.slice(0, at).trim() !== 'wsr_token') continue
    const raw = part.slice(at + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  return ''
}

function writeProxyError(res, status, code, message) {
  if (res.headersSent) {
    try {
      res.destroy()
    } catch {
      /* socket already gone */
    }
    return
  }
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify({ ok: false, error: { code, message } }))
  } catch {
    /* socket already gone */
  }
}

/**
 * Forward one request to `daemonBaseUrl`, preserving the suffix path/query.
 * Streams bodies and NDJSON responses without buffering.
 */
export function proxyDaemonRequest(req, res, daemonBaseUrl, suffixPath, search) {
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    let target
    try {
      target = new URL(daemonBaseUrl)
    } catch {
      writeProxyError(res, 502, 'daemon-unavailable', 'invalid daemon endpoint')
      finish()
      return
    }
    const cleanSuffix = typeof suffixPath === 'string' && suffixPath !== '' ? suffixPath : '/'
    target.pathname = cleanSuffix.charAt(0) === '/' ? cleanSuffix.replace(/^\/+/, '/') : `/${cleanSuffix}`
    target.search = typeof search === 'string' ? search : ''

    const headers = {}
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers[name]
      if (value !== undefined) headers[name] = value
    }
    if (typeof headers.authorization !== 'string' || headers.authorization === '') {
      const token = cookieToken(req.headers.cookie)
      if (token !== '') headers.authorization = `Bearer ${token}`
    }
    headers.host = target.host

    let upstream
    try {
      upstream = httpRequest(target, { method: req.method ?? 'GET', headers }, (upstreamRes) => {
        if (res.writableEnded || res.destroyed) {
          upstreamRes.resume()
          finish()
          return
        }
        const responseHeaders = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined || HOP_BY_HOP_RESPONSE_HEADERS.has(name.toLowerCase())) continue
          responseHeaders[name] = value
        }
        try {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, responseHeaders)
        } catch {
          upstreamRes.resume()
          finish()
          return
        }
        if ((req.method ?? 'GET') === 'HEAD') {
          upstreamRes.resume()
          res.end()
          finish()
          return
        }
        upstreamRes.on('error', () => {
          try {
            res.destroy()
          } catch {
            /* already gone */
          }
          finish()
        })
        upstreamRes.on('end', finish)
        upstreamRes.pipe(res)
      })
    } catch (error) {
      writeProxyError(res, 502, 'daemon-proxy-failed', error instanceof Error ? error.message : String(error))
      finish()
      return
    }

    upstream.on('error', (error) => {
      writeProxyError(res, 502, 'daemon-proxy-failed', error instanceof Error ? error.message : String(error))
      finish()
    })
    req.on('error', () => {
      try {
        upstream.destroy()
      } catch {
        /* already closed */
      }
      finish()
    })
    res.on('close', () => {
      if (!res.writableEnded) {
        try {
          upstream.destroy()
        } catch {
          /* already closed */
        }
      }
      finish()
    })

    if (req.method === 'GET' || req.method === 'HEAD') {
      upstream.end()
    } else {
      req.pipe(upstream)
    }
  })
}
