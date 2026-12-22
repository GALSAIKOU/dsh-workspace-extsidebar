/**
 * Standalone daemon workspace routes.
 *
 * These replace the DSH core `workspaceFiles.list` / `workspaceFiles.changes`
 * calls for the standalone UI:
 *
 *   POST /workspace-region/daemon/list   { sessionId, path }
 *        -> { ok, path, entries: [{ path, name, type, size? }], truncated }
 *   GET|POST /workspace-region/daemon/watch  { sessionId, path }
 *        -> NDJSON frames: { kind: "ready" | "change" | "error", ... }
 *
 * Containment and the caller fence are the same ones every other plugin route
 * uses; the daemon supplies its own ctx (workspace root registry) and fence.
 */
import { watch } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { sep } from 'node:path'
import { containedPath, workspaceRootOf } from '../workspace.js'
import { FsError, ndjsonStream, readJsonBody, respondError, writeJson } from '../wire.js'

function posixPath(value) {
  return value.split(sep).join('/')
}

function forbidden(res) {
  writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
}

function watchTargetsOf(req, url) {
  if (req.method === 'POST') {
    return readJsonBody(req).then((body) => {
      if (Array.isArray(body.paths)) {
        return {
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
          paths: body.paths,
        }
      }
      return {
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
        paths: [typeof body.path === 'string' ? body.path : ''],
      }
    })
  }
  const listed = url.searchParams.getAll('path')
  return Promise.resolve({
    sessionId: url.searchParams.get('sessionId') ?? '',
    paths: listed.length > 0 ? listed : [''],
  })
}

export async function handleWorkspaceList(req, res, ctx, fence) {
  if (!fence(req)) {
    forbidden(res)
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  try {
    const body = await readJsonBody(req)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const path = typeof body.path === 'string' ? body.path : ''
    if (sessionId === '') throw new FsError('bad-request', 'sessionId is required')
    const root = await workspaceRootOf(ctx, sessionId)
    const target = containedPath(root, path)
    let info
    try {
      info = await stat(target.abs)
    } catch (error) {
      if (error && error.code === 'ENOENT') throw new FsError('not-found', `"${path}" does not exist`, 404)
      throw error
    }
    if (!info.isDirectory()) throw new FsError('not-a-directory', `"${path}" is not a directory`, 400)
    const found = await readdir(target.abs, { withFileTypes: true })
    const dirRel = posixPath(target.rel)
    const entries = found.map((entry) => {
      const isDirectory = entry.isDirectory()
      return {
        path: dirRel === '' ? entry.name : `${dirRel}/${entry.name}`,
        name: entry.name,
        type: isDirectory ? 'directory' : 'file',
      }
    })
    entries.sort((left, right) => {
      if (left.type !== right.type) return left.type === 'directory' ? -1 : 1
      return left.name.localeCompare(right.name)
    })
    writeJson(res, 200, { ok: true, path: dirRel, entries, truncated: false })
  } catch (error) {
    respondError(res, error, 'fs-error')
  }
}

export async function handleWorkspaceWatch(req, res, ctx, fence) {
  if (!fence(req)) {
    forbidden(res)
    return
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  let targets
  try {
    const fields = await watchTargetsOf(req, url)
    if (fields.sessionId === '') throw new FsError('bad-request', 'sessionId is required')
    if (!Array.isArray(fields.paths) || fields.paths.length === 0) {
      throw new FsError('bad-request', 'paths must contain at least one directory')
    }
    const root = await workspaceRootOf(ctx, fields.sessionId)
    const seen = new Set()
    targets = []
    for (const rawPath of fields.paths) {
      if (typeof rawPath !== 'string') throw new FsError('bad-request', 'paths must be strings')
      const contained = containedPath(root, rawPath)
      const rel = posixPath(contained.rel)
      if (seen.has(contained.abs)) continue
      seen.add(contained.abs)
      const info = await stat(contained.abs).catch((error) => {
        if (error && error.code === 'ENOENT') throw new FsError('not-found', `"${rawPath}" does not exist`, 404)
        throw error
      })
      if (!info.isDirectory()) throw new FsError('not-a-directory', `"${rawPath}" is not a directory`, 400)
      targets.push({ abs: contained.abs, rel })
    }
  } catch (error) {
    respondError(res, error, 'fs-error')
    return
  }

  const write = ndjsonStream(res)
  write(
    targets.length === 1
      ? { kind: 'ready', path: targets[0].rel, paths: [targets[0].rel] }
      : { kind: 'ready', paths: targets.map((target) => target.rel) },
  )
  let closed = false
  const watchers = []
  const pending = new Map()
  let timer = null
  const cleanup = () => {
    if (closed) return
    closed = true
    if (timer !== null) clearTimeout(timer)
    timer = null
    for (const watcher of watchers) {
      try {
        watcher.close()
      } catch {
        /* already closed */
      }
    }
    watchers.length = 0
    if (!res.writableEnded && !res.destroyed) {
      try {
        res.end()
      } catch {
        /* socket already gone */
      }
    }
  }
  res.on('close', cleanup)
  res.on('error', cleanup)
  const fail = (error) => {
    if (closed) return
    try {
      write({ kind: 'error', code: 'watch-failed', message: error instanceof Error ? error.message : String(error) })
    } catch {
      /* stream already gone */
    }
    cleanup()
  }
  try {
    for (const target of targets) {
      const watcher = watch(target.abs, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        let names = pending.get(target.rel)
        if (names === undefined) {
          names = new Set()
          pending.set(target.rel, names)
        }
        if (filename !== null && filename !== undefined) names.add(String(filename))
        if (timer !== null) return
        timer = setTimeout(() => {
          timer = null
          if (closed) return
          for (const [rel, changed] of pending) {
            try {
              write({ kind: 'change', path: rel, names: [...changed] })
            } catch {
              return
            }
          }
          pending.clear()
        }, 60)
      })
      watchers.push(watcher)
      watcher.on('error', fail)
    }
  } catch (error) {
    fail(error)
  }
}
