/**
 * Unified resource route
 *
 * One prefix serves every file the workbench can show, in or out of
 * the Session's workspace, because the fourth column must open a full
 * path as an ordinary TAB (not hand it to the system application):
 *
 *   POST /workspace-region/res/open     {sessionId, path}
 *        Resolve a typed path to a canonical absolute file and       *
 *        register it, so a path OUTSIDE the workspace keeps the same *
 *        read/write/save/conflict semantics as one inside it.
 *   POST /workspace-region/res/read     {token|path, offset, limit}
 *        One page of lines (the same shape the client already reads).
 *   GET  /workspace-region/res/raw      ?token  absolute image bytes
 *   GET  /workspace-region/res/content  ?sessionId&q&…  NDJSON stream
 *
 * Security: a token is an opaque, per-process random handle for ONE
 * resolved absolute file. It can only be minted by `open`, which
 * requires the Connection fence and an existing regular file; it
 * grants nothing but reading/writing that single path. A workspace
 * path still resolves inside the Session root, so containment is
 * unchanged for everything the tree can reach.
 */
import { createReadStream } from 'node:fs'
import { readFile, lstat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { contentTypeOf, pipeFileToRes } from './files.js'
import { handleContentSearch } from './content-search.js'
import { handleNameSearch } from './name-search.js'
import { containedPath, workspaceRootOf } from '../workspace.js'
import { FsError, readJsonBody, respondError, writeJson } from '../wire.js'

/** Opaque external-file handles; per process, so a restart invalidates them. */
const externalFiles = new Map()
const EXTERNAL_TOKEN_TTL_MS = 12 * 60 * 60 * 1000
const EXTERNAL_TOKEN_MAX = 512

function mintExternalToken(abs) {
  const now = Date.now()
  // Bound the table: drop expired entries, then the oldest survivors.
  if (externalFiles.size >= EXTERNAL_TOKEN_MAX) {
    for (const [key, entry] of externalFiles) {
      if (now - entry.at > EXTERNAL_TOKEN_TTL_MS) externalFiles.delete(key)
    }
    while (externalFiles.size >= EXTERNAL_TOKEN_MAX) {
      const oldest = externalFiles.keys().next()
      if (oldest.done === true) break
      externalFiles.delete(oldest.value)
    }
  }
  const token = randomUUID()
  externalFiles.set(token, { abs, at: now })
  return token
}

/**
 * Resolve an external-file token to its ONE absolute path, refreshing the
 * TTL the same way a paged read does. Unknown/expired handles throw the same
 * `unknown-token` error as `read`, so the client re-opens the file. This is
 * the only gate in front of writing a path outside the workspace: the token
 * exists solely because `open` already resolved and stat'ed that exact file.
 */
function touchExternalToken(token) {
  const entry = externalFiles.get(token)
  if (entry === undefined) return undefined
  const now = Date.now()
  if (now - entry.at > EXTERNAL_TOKEN_TTL_MS) {
    externalFiles.delete(token)
    return undefined
  }
  entry.at = now
  // Re-insert so Map iteration order is least-recently-used, matching eviction.
  externalFiles.delete(token)
  externalFiles.set(token, entry)
  return entry
}

export function externalTargetOf(token) {
  const entry = touchExternalToken(token)
  if (entry === undefined) throw new FsError('unknown-token', 'this path handle expired; open the file again', 404)
  return entry.abs
}

/** ``~/x``, ``~\\x`` and a bare ``~`` expand to the serving user's home. */
function expandHome(input) {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return input
}

/**
 * Resolve one client-supplied target to an absolute path.
 * A workspace-relative path resolves under the Session root (containment
 * enforced exactly as the write routes do); an absolute or home-relative path
 * is taken as written, because reading a named file outside the workspace is
 * the point of this route.
 */
async function resolveTarget(ctx, body) {
  const raw = typeof body.path === 'string' ? body.path.trim() : ''
  if (raw === '') throw new FsError('bad-request', 'path is required')
  const expanded = expandHome(raw)
  if (isAbsolute(expanded)) return resolve(expanded)
  const root = await workspaceRootOf(ctx, body.sessionId)
  const contained = containedPath(root, expanded)
  return contained.abs
}

/** Stat a resolved target as a file, or report a friendly FsError. */
async function statTargetFile(abs) {
  let info
  try {
    info = await lstat(abs)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new FsError('not-found', `"${abs}" does not exist`, 404)
    throw new FsError('fs-error', `cannot stat "${abs}": ${error instanceof Error ? error.message : String(error)}`)
  }
  if (info.isDirectory()) throw new FsError('is-directory', `"${abs}" is a directory`, 400)
  if (!info.isFile()) throw new FsError('not-a-file', `"${abs}" is not a regular file`, 400)
  return info
}

/** Whether `abs` sits inside `root` (used to label a path as in-workspace). */
function withinRoot(root, abs) {
  if (typeof root !== 'string' || root === '') return false
  const rel = relative(resolve(root), resolve(abs))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Split text into pages of at most `limit` lines, mirroring read's shape. */
function pageText(text, offset, limit) {
  if (text === '') return { offset, text: '', lines: 0, eof: true }
  const all = text.split('\n')
  // A trailing newline terminates the last line instead of starting one, so
  // it is not counted as an extra physical line (same contract as the host's
  // workspace-file read: the page text joins its lines without a final one).
  if (text.endsWith('\n')) all.pop()
  const last = all.length
  if (offset > last) return { offset, text: '', lines: 0, eof: true }
  const start = Math.max(1, offset)
  const slice = all.slice(start - 1, start - 1 + limit)
  return {
    offset: start,
    text: slice.join('\n'),
    lines: slice.length,
    eof: start - 1 + slice.length >= last,
  }
}

const READ_PAGE_LINES = 2000

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))
}

function requestAborted() {
  return new FsError('aborted', 'request aborted', 499)
}

/**
 * Stream one page of physical lines out of a large file without loading the
 * whole file into memory. Mirrors `pageText`: lines split on `\n` (a trailing
 * newline terminates the last line instead of starting one), CR bytes stay in
 * the line text, and `eof` is false only when another line exists past the page.
 * The scan stops as soon as one extra line (or byte) is seen after the page.
 */
async function readPageStreaming(abs, offset, limit, signal) {
  const collected = []
  let lineNo = 0
  let current = ''
  let eof = true
  let pageFull = false
  const considerLine = (line) => {
    lineNo += 1
    if (lineNo >= offset && lineNo < offset + limit && collected.length < limit) {
      collected.push(line)
      if (collected.length >= limit) pageFull = true
    }
  }
  const stream = createReadStream(abs, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
    ...(signal === undefined ? {} : { signal }),
  })
  try {
    for await (const chunk of stream) {
      if (pageFull) {
        // The previous chunk ended exactly at the page boundary, yet more
        // bytes exist: there is at least one further line.
        eof = false
        break
      }
      let start = 0
      let stop = false
      while (start <= chunk.length) {
        const at = chunk.indexOf('\n', start)
        if (at === -1) {
          current += chunk.slice(start)
          break
        }
        considerLine(current + chunk.slice(start, at))
        current = ''
        start = at + 1
        if (pageFull) {
          if (start < chunk.length) {
            eof = false
            stop = true
          }
          break
        }
      }
      if (stop) break
    }
  } catch (error) {
    if (isAbortError(error) || (signal !== undefined && signal.aborted)) throw requestAborted()
    throw new FsError('fs-error', `cannot read "${abs}": ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    stream.destroy()
  }
  // A trailing non-newline fragment is one more physical line.
  if (!pageFull && current !== '') {
    considerLine(current)
  }
  return {
    offset,
    text: collected.join('\n'),
    lines: collected.length,
    eof,
  }
}

/**
 * Byte cache for paged resource reads (feedback #2): every page used to
 * re-read the WHOLE file from disk, so paging through an external file cost
 * O(pages × size). `open` snapshots the bytes once; pages slice memory and
 * re-stat only for mtime/size, invalidating the snapshot when they differ.
 * Bounded: one file ≤ 8 MB, total ≤ 32 MB (LRU).
 */
const RES_READ_CACHE_FILE_MAX = 8 * 1024 * 1024
const RES_READ_CACHE_TOTAL_MAX = 32 * 1024 * 1024
const resReadCache = new Map() // token -> { abs, bytes, mtimeMs, size }

function resReadCacheTouch(token, entry) {
  resReadCache.delete(token)
  resReadCache.set(token, entry)
  let total = 0
  for (const item of resReadCache.values()) total += item.bytes.length
  while (total > RES_READ_CACHE_TOTAL_MAX && resReadCache.size > 1) {
    const oldest = resReadCache.keys().next()
    if (oldest.done) break
    const evicted = resReadCache.get(oldest.value)
    total -= evicted ? evicted.bytes.length : 0
    resReadCache.delete(oldest.value)
  }
}

async function resourceHandlers(ctx) {
  return {
    /** Resolve + register one path; answer what the client needs to draw it. */
    async open(body, request) {
      const abs = await resolveTarget(ctx, body)
      const info = await statTargetFile(abs)
      const root = await workspaceRootOf(ctx, body.sessionId).catch(() => undefined)
      const token = mintExternalToken(abs)
      // Snapshot the bytes so the first paged read does not re-read the file.
      const signal = request === undefined ? undefined : request.signal
      if (info.size <= RES_READ_CACHE_FILE_MAX) {
        try {
          const bytes = await readFile(abs, signal === undefined ? {} : { signal })
          resReadCacheTouch(token, {
            abs,
            bytes,
            mtimeMs: info.mtimeMs,
            size: info.size,
          })
        } catch (error) {
          if (isAbortError(error) || (signal !== undefined && signal.aborted)) {
            externalFiles.delete(token)
            throw requestAborted()
          }
          /* unreadable here: the paged read reports the real error */
        }
      }
      return {
        token,
        absolutePath: abs,
        name: basename(abs),
        mtimeMs: info.mtimeMs,
        bytes: info.size,
        inWorkspace: withinRoot(root, abs),
      }
    },
    /** Resolve one path WITHOUT registering it (search-box path probing). */
    async stat(body) {
      const abs = await resolveTarget(ctx, body)
      const info = await statTargetFile(abs)
      const root = await workspaceRootOf(ctx, body.sessionId).catch(() => undefined)
      return {
        absolutePath: abs,
        name: basename(abs),
        mtimeMs: info.mtimeMs,
        bytes: info.size,
        inWorkspace: withinRoot(root, abs),
      }
    },
    /**
     * One page of lines. A token names an external file; a relative path names
     * a workspace file and is read through the same lstat path. A cached
     * snapshot (from `open`, <= 8 MB) serves the page from memory; files above
     * that stream only the requested page so a huge file is never whole-read
     * per page. A changed file invalidates the snapshot and re-reads.
     */
    async read(body, request) {
      const offset = Number.isFinite(body.offset) ? Math.max(1, Math.floor(body.offset)) : 1
      const limit = Number.isFinite(body.limit)
        ? Math.max(1, Math.min(READ_PAGE_LINES, Math.floor(body.limit)))
        : READ_PAGE_LINES
      const token = typeof body.token === 'string' ? body.token : ''
      let abs
      if (token !== '') {
        const entry = touchExternalToken(token)
        if (entry === undefined) throw new FsError('unknown-token', 'this path handle expired; open the file again', 404)
        abs = entry.abs
      } else {
        abs = await resolveTarget(ctx, body)
      }
      const info = await statTargetFile(abs)
      const signal = request === undefined ? undefined : request.signal
      if (signal !== undefined && signal.aborted) throw requestAborted()
      const cached = token !== '' ? resReadCache.get(token) : undefined
      if (cached !== undefined && cached.abs === abs && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        resReadCacheTouch(token, cached)
        const page = pageText(cached.bytes.toString('utf8'), offset, limit)
        return {
          offset: page.offset,
          text: page.text,
          lines: page.lines,
          eof: page.eof,
          mtimeMs: info.mtimeMs,
          bytes: info.size,
          absolutePath: abs,
        }
      }
      if (cached !== undefined && token !== '') resReadCache.delete(token)
      let page
      if (info.size <= RES_READ_CACHE_FILE_MAX) {
        let bytes
        try {
          bytes = await readFile(abs, signal === undefined ? {} : { signal })
        } catch (error) {
          if (isAbortError(error) || (signal !== undefined && signal.aborted)) throw requestAborted()
          throw new FsError('fs-error', `cannot read "${abs}": ${error instanceof Error ? error.message : String(error)}`)
        }
        if (token !== '') {
          try {
            resReadCacheTouch(token, {
              abs,
              bytes,
              mtimeMs: info.mtimeMs,
              size: info.size,
            })
          } catch {
            /* best effort */
          }
        }
        page = pageText(bytes.toString('utf8'), offset, limit)
      } else {
        page = await readPageStreaming(abs, offset, limit, signal)
      }
      return {
        offset: page.offset,
        text: page.text,
        lines: page.lines,
        eof: page.eof,
        mtimeMs: info.mtimeMs,
        bytes: info.size,
        absolutePath: abs,
      }
    },
  }
}

export async function handleResource(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  const abortController = new AbortController()
  const onResponseClose = () => {
    if (!res.writableEnded) abortController.abort()
  }
  if (typeof res.on === 'function') res.on('close', onResponseClose)
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const method = url.pathname.replace(/^\/workspace-region\/res\/?/, '')

  // Image bytes: a plain subresource (an <img> cannot POST), so GET + token.
  if (method === 'raw') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    const token = url.searchParams.get('token') ?? ''
    if (token === '') {
      writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'token is required' } })
      return
    }
    const entry = externalFiles.get(token)
    // A token that no longer resolves (host restart, 12 h TTL, eviction) is
    // reported the same way `read` reports it.
    if (entry === undefined) {
      writeJson(res, 404, { ok: false, error: { code: 'unknown-token', message: 'this path handle expired; open the file again' } })
      return
    }
    try {
      const abs = entry.abs
      const info = await statTargetFile(abs)
      res.writeHead(200, {
        'content-type': contentTypeOf(abs),
        'content-length': info.size,
        'cache-control': 'no-store',
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      await pipeFileToRes(res, abs)
    } catch (error) {
      if (res.destroyed || res.writableEnded) return
      respondError(res, error, 'fs-error')
    }
    return
  }

  // Content search: a one-way NDJSON stream of rg's own JSON records.
  // POST carries the same fields as JSON for long selections / filters that
  // would overflow a URL; both methods share the same stream implementation.
  if (method === 'content' || method === 'names') {
    let searchUrl = url
    if (req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch (error) {
        respondError(res, error, 'bad-request')
        return
      }
      const params = new URLSearchParams()
      if (body !== null && typeof body === 'object') {
        for (const [key, value] of Object.entries(body)) {
          if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            params.set(key, String(value))
          }
        }
      }
      searchUrl = new URL(`http://dsh.internal/?${params.toString()}`)
    } else if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }
    if (method === 'content') await handleContentSearch(req, res, ctx, searchUrl)
    else await handleNameSearch(req, res, ctx, searchUrl)
    return
  }

  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const handlers = await resourceHandlers(ctx)
  const handler = handlers[method]
  if (typeof handler !== 'function') {
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown resource method "${method}"` } })
    return
  }
  try {
    const payload = await readJsonBody(req)
    const result = await handler(payload, { signal: abortController.signal })
    if (res.destroyed || res.writableEnded) return
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    if (res.destroyed || res.writableEnded) return
    respondError(res, error, 'fs-error')
  }
}
