/**
 * Wire protocol shared by every route: the FsError vocabulary, JSON body
 * reading with its 8 MB cap, JSON responses, the NDJSON streaming pair, and
 * the one FsError-to-JSON catch shape all handlers converge on.
 */
export const MAX_BODY_BYTES = 8 * 1024 * 1024

/** A wire error: `{ ok:false, error:{ code, message } }` with an HTTP status. */
export class FsError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

export function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

export async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.byteLength
    if (total > MAX_BODY_BYTES) throw new FsError('bad-request', 'request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new FsError('bad-request', 'request body is not valid JSON')
  }
}

/**
 * The standard catch shape shared by every JSON route: an FsError maps to its
 * own status/code; anything else is a 500 carrying the route's fallback code.
 */
export function respondError(res, error, fallbackCode) {
  if (error instanceof FsError) {
    writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  writeJson(res, 500, { ok: false, error: { code: fallbackCode, message } })
}

/**
 * Begin an NDJSON response (200, no buffering) and return a backpressure-aware
 * writer: `write` reports `false` when the socket buffer is full, `waitForDrain`
 * resolves `true` once it can accept more (or `false` if the response closes),
 * and `writable()` reports whether frames can still be emitted. Producers that
 * run asynchronously (ripgrep stdout, replace pools) use these to pause instead
 * of buffering unbounded output in the daemon process.
 */
export function createNdjsonWriter(res) {
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    // No compression and no buffering: records must reach the client as
    // the producer emits them.
    'x-accel-buffering': 'no',
  })
  let waiters = []
  const settle = (value) => {
    if (waiters.length === 0) return
    const pending = waiters
    waiters = []
    for (const resolve of pending) resolve(value)
  }
  const writable = () => !(res.writableEnded || res.destroyed)
  if (typeof res.on === 'function') {
    res.on('drain', () => settle(true))
    res.on('close', () => settle(false))
    res.on('error', () => settle(false))
  }
  const write = (payload) => {
    if (!writable()) return false
    try {
      return res.write(`${JSON.stringify(payload)}\n`) !== false
    } catch {
      return false
    }
  }
  const waitForDrain = () => {
    if (!writable()) return Promise.resolve(false)
    return new Promise((resolve) => {
      waiters.push(resolve)
    })
  }
  return { write, waitForDrain, writable }
}

/**
 * Legacy convenience wrapper: returns the frame writer function only.
 * New streaming handlers should use `createNdjsonWriter` so they can pause
 * producers while the socket drains.
 */
export function ndjsonStream(res) {
  return createNdjsonWriter(res).write
}
