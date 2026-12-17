/**
 * Byte-serving routes out of the workspace: archive (zip via system tar),
 * download (attachment) and raw (inline, previewable types). All three share
 * the same stream-pipe/settle pattern; `contentTypeOf` is also used by the
 * res route's token-based raw subroute.
 */
import { spawn } from 'node:child_process'
import { createReadStream, existsSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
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
 * response finish, or response close. `cleanup` (used by the archive route's
 * temp file) runs on both the error path and the settle path, mirroring the
 * original handlers. Exported for the res route's token-based raw subroute.
 */
export function pipeFileToRes(res, abs, cleanup) {
  return new Promise((resolve) => {
    const stream = createReadStream(abs)
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      if (cleanup !== undefined) cleanup()
      resolve()
    }
    stream.on('error', () => {
      if (cleanup !== undefined) cleanup()
      res.destroy()
      settle()
    })
    res.on('finish', settle)
    res.on('close', settle)
    stream.pipe(res)
  })
}

/**
 * Archive: `POST /workspace-region/archive?sessionId&name&paths` where `paths`
 * is a comma-separated list of workspace-relative paths (empty = the workspace
 * root). Builds a zip with the system `tar` into a temp file, streams it, then
 * removes the temp file. Every path passes the containment check.
 */
export async function handleArchive(req, res, ctx, fence) {
  if (!fence(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.writeHead(405)
    res.end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionId = url.searchParams.get('sessionId')
  const name = url.searchParams.get('name') ?? 'workspace.zip'
  const rawPaths = url.searchParams.get('paths') ?? ''
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  try {
    const root = await workspaceRootOf(ctx, sessionId)
    const paths = rawPaths === '' ? [] : rawPaths.split(',').map((item) => item.trim()).filter((item) => item !== '')
    for (const path of paths) containedPath(root, path)
    const tmp = join(tmpdir(), `wsr-archive-${randomUUID()}.zip`)
    const args = ['-a', '-c', '-f', tmp, '-C', root, ...(paths.length === 0 ? ['.'] : paths)]
    // Windows ships bsdtar in System32, which understands drive letters. A
    // GNU tar first in PATH (e.g. Git for Windows) reads `-f C:\…` as a
    // remote host ("Cannot connect to C: resolve failed") and the route 400s,
    // so prefer the System32 binary when it exists.
    const systemTar = process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
    await new Promise((resolve, reject) => {
      const child = spawn(existsSync(systemTar) ? systemTar : 'tar', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
      })
      child.on('error', (error) => reject(new FsError('fs-error', `cannot run tar: ${error.message}`)))
      child.on('close', (code) => {
        if (code === 0) resolve()
        else reject(new FsError('fs-error', stderr.trim() || `tar exited ${String(code)}`))
      })
    })
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${name.replace(/["\r\n]/g, '_')}"`,
      'cache-control': 'no-store',
    })
    // Stream the finished archive instead of reading it whole into the host's
    // memory; the temp file is removed on finish/close/error.
    await pipeFileToRes(res, tmp, () => {
      rm(tmp, { force: true }).catch(() => {})
    })
  } catch (error) {
    respondError(res, error, 'fs-error')
  }
}

/**
 * Single-file download: `GET /workspace-region/download?sessionId&path`. Streams
 * the file with an attachment disposition; directories are refused (use the
 * archive route for those).
 */
export async function handleDownload(req, res, ctx, fence) {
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
    if (target.rel === '') throw new FsError('fs-error', 'cannot download the workspace root', 400)
    const info = await lstat(target.abs)
    if (!info.isFile()) throw new FsError('fs-error', `"${path}" is not a file`, 400)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(target.abs))}`,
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

/**
 * Inline raw file: GET /workspace-region/raw?sessionId&path. Same workspace
 * containment + session fence as the download route, but the correct content
 * type and an inline disposition so the browser can render images (and other
 * previewable types) directly instead of downloading them.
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
