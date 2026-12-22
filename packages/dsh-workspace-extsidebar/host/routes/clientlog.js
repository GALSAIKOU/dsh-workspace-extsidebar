/**
 * Client error log: `POST /workspace-region/clientlog` with
 * `{scope, message, stack}`. The client cannot write files, so it forwards
 * initialization/render failures here and they land in the same persistent
 * log as host failures. Body size and message/stack lengths are bounded.
 */
import { errorText, logPluginError } from '../log.js'
import { readJsonBody, writeJson } from '../wire.js'

export async function handleClientLog(req, res, fence, options) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  try {
    const payload = await readJsonBody(req)
    const scope = typeof payload.scope === 'string' ? payload.scope.slice(0, 120) : 'client'
    const message = typeof payload.message === 'string' ? payload.message.slice(0, 2000) : 'unknown error'
    const stack = typeof payload.stack === 'string' ? payload.stack.slice(0, 4000) : ''
    logPluginError(`client:${scope}`, new Error(stack === '' ? message : `${message}\n${stack}`), options)
    writeJson(res, 200, { ok: true })
  } catch (error) {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: errorText(error).slice(0, 500) } })
  }
}
