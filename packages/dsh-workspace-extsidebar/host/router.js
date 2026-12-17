/**
 * Registration plumbing: the dual-generation connection fence, the guarded
 * route wrapper, and the defensive effect registration. `index.js` wires the
 * route table; everything here is handler-agnostic.
 */
import { logPluginError } from './log.js'

/**
 * The Connection trust fence. Host 0.3.0 renamed the admission face
 * (requestRejection -> admit) and moved the same fence into the webserver's
 * authorize step, so every request already passed trust + authentication
 * before it reaches a plugin handler. Keep a per-route re-check as defense in
 * depth: the trust fence alone (admit() would resolve the
 * `connection.authentication` sub-service, which this package does not declare
 * in its inject).
 */
export function buildConnectionFence(ctx) {
  return (req) => {
    try {
      if (typeof ctx.connection?.requestRejection === 'function') {
        return ctx.connection.requestRejection(req) === undefined
      }
      return ctx.connection?.isTrustedRequest?.(req) === true
    } catch (error) {
      logPluginError('connection-fence', error)
      return false
    }
  }
}

/** Register one effect; a failure is logged and never aborts the host boot. */
export function safeEffect(ctx, name, factory) {
  try {
    ctx.effect(factory, name)
  } catch (error) {
    logPluginError(name, error)
  }
}

/** Last-resort response when a route handler itself throws. */
export function failRequest(label, res, error) {
  logPluginError(`route:${label}`, error)
  try {
    if (res !== null && res !== undefined && !res.writableEnded && !res.destroyed) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: 'request failed' } }))
    }
  } catch (_unavailable) {
    /* the socket may already be gone */
  }
}

/**
 * Wrap every route so one bad request can never reject out of the server's
 * event loop (a rejected handler used to surface as a host-wide failure).
 */
export function guardedRoute(label, handler) {
  return (req, res) => {
    try {
      const result = handler(req, res)
      if (result !== null && result !== undefined && typeof result.catch === 'function') {
        result.catch((error) => failRequest(label, res, error))
      }
    } catch (error) {
      failRequest(label, res, error)
    }
  }
}
