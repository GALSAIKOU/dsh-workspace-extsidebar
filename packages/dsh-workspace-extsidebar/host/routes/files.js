/**
 * Inline raw file route: `GET /workspace-region/raw?sessionId&path`. Serves
 * workspace-contained bytes with the right content type and an inline
 * disposition so the browser can render images (and other previewable types)
 * directly. `contentTypeOf` is also used by the res route's token raw route.
 */
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { containedPath, workspaceRootOf } from '../workspace.js'
import { FsError, respondError, writeJson } from '../wire.js'

const RAW_CONTENT_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  ndjson: 'application/x-ndjson',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  ts: 'text/plain; charset=utf-8',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
}

export function contentTypeOf(name) {
  const at = name.lastIndexOf('.')
  const ext = at <= 0 ? '' : name.slice(at + 1).toLowerCase()
  return RAW_CONTENT_TYPES[ext] || 'application/octet-stream'
}

/**
 * Pipe a file to the response, settling exactly once on stream error,
 * response finish, or response close. Exported for the res route's
 * token-based raw subroute.
 */
export function pipeFileToRes(res, abs) {
  return new Promise((resolve) => {
    const stream = createReadStream(abs)
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      resolve()
    }
    stream.on('error', () => {
      res.destroy()
      settle()
    })
    res.on('finish', settle)
    res.on('close', settle)
    stream.pipe(res)
  })
}

/**
 * Inline raw file: GET /workspace-region/raw?sessionId&path. Workspace
 * containment + session fence, with the correct content type and an inline
 * disposition so the browser can render images (and other previewable types)
 * directly instead of downloading them.
 */
export async function handleRaw(req, res, ctx, fence) {
  if (!fence(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionId = url.searchParams.get('sessionId')
  const path = url.searchParams.get('path') ?? ''
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  try {
    const root = await workspaceRootOf(ctx, sessionId)
    const target = containedPath(root, path)
    if (target.rel === '') throw new FsError('fs-error', 'cannot serve the workspace root', 400)
    const info = await lstat(target.abs)
    if (!info.isFile()) throw new FsError('fs-error', `"${path}" is not a file`, 400)
    res.writeHead(200, {
      'content-type': contentTypeOf(target.abs),
      'content-length': info.size,
      'cache-control': 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    await pipeFileToRes(res, target.abs)
  } catch (error) {
    respondError(res, error, 'fs-error')
  }
}
