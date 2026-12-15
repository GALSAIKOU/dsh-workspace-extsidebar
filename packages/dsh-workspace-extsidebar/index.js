/**
 * Host half of dsh-workspace-extsidebar.
 *
 * Two route groups:
 *  - `/workspace-region/bundle/*`  — lazy client chunks (markdown renderer,
 *    mermaid, xterm terminal runtime). Allowlisted names, Connection
 *    browser-trust fence, ETag.
 *  - `/workspace-region/fs/*`      — workspace file writes (B3): createFile /
 *    mkdir / rename / remove. Same fence, plus a strict workspace-containment
 *    check (a lexical resolve under the Session's workspace root; `..` and
 *    absolute escapes are refused) and atomic writes (temp sibling + rename).
 *
 * Writes go through `node:fs` directly, bounded by our own containment rather
 * than the host filesystem service: the host `workspaceFiles` namespace is
 * read-only by design, and this plugin's surface is workspace-scoped.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { readFile, stat } from 'node:fs/promises'
import { access, lstat, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
import { parseSvnStatus } from './vcs.js'

/* ------------------------------------------------------------------ *
 *  Persistent plugin log                                              *
 *                                                                     *
 *  A plugin that throws during activation can take the whole host down *
 *  before anyone sees a console. Every caught initialization/route     *
 *  failure is appended here (and mirrored to stderr) so a failed start *
 *  is diagnosable after the fact: `~/.dsh/logs/dsh-workspace-extsidebar.log`.
 * ------------------------------------------------------------------ */

const LOG_DIR = (() => {
  try {
    return join(homedir(), '.dsh', 'logs')
  } catch (_unavailable) {
    // No resolvable home should not make the module unimportable.
    return join(tmpdir(), 'dsh-workspace-extsidebar-logs')
  }
})()
const LOG_FILE = join(LOG_DIR, 'dsh-workspace-extsidebar.log')
const LOG_MAX_BYTES = 2 * 1024 * 1024

function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') {
    return typeof error.stack === 'string' ? `${error.message}\n${error.stack}` : error.message
  }
  try {
    return String(error)
  } catch {
    return 'unprintable error'
  }
}

/** Append one timestamped failure; logging itself may never throw. */
function logPluginError(scope, error) {
  const line = `[${new Date().toISOString()}] ${String(scope)}: ${errorText(error)}\n`
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    try {
      if (statSync(LOG_FILE).size > LOG_MAX_BYTES) writeFileSync(LOG_FILE, '')
    } catch {
      /* the file does not exist yet */
    }
    appendFileSync(LOG_FILE, line)
  } catch (_unavailable) {
    /* no writable home: stderr below is the remaining trail */
  }
  try {
    console.error(`dsh-workspace-extsidebar: ${String(scope)}`, error)
  } catch (_noConsole) {
    /* ignore */
  }
}

/** The chunk files the client may request. */
const CHUNK_FILES = new Set(['markdown.js', 'mermaid.min.js', 'xterm.js', 'addon-fit.js', 'xterm.css'])
// Chunks are scripts except the vendored xterm stylesheet; the client injects
// it as a <link>, so the route must serve it as CSS.
function chunkContentType(name) {
  return name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
}
const CHUNK_DIR = (() => {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), 'chunks')
  } catch (_unavailable) {
    // A bundled runtime may not expose import.meta.url; the chunks then live
    // next to the process' working directory rather than nowhere.
    return join(process.cwd(), 'chunks')
  }
})()

const MAX_BODY_BYTES = 8 * 1024 * 1024
// Upload cap (B3 item 13): one file's largest accepted size.
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

function shortHash(body) {
  return createHash('sha1').update(body).digest('hex').slice(0, 12)
}

const etags = new Map()

async function etagOf(name) {
  const path = join(CHUNK_DIR, name)
  try {
    const info = await stat(path)
    const memo = etags.get(name)
    if (memo !== undefined && memo.mtimeMs === info.mtimeMs && memo.size === info.size) return memo.value
    const value = `"${shortHash(await readFile(path))}"`
    etags.set(name, { mtimeMs: info.mtimeMs, size: info.size, value })
    return value
  } catch {
    return undefined
  }
}

/* ------------------------------------------------------------------ *
 *  Body + errors                                                      *
 * ------------------------------------------------------------------ */

async function readJsonBody(req) {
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

/** A wire error: `{ ok:false, error:{ code, message } }` with an HTTP status. */
class FsError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/* ------------------------------------------------------------------ *
 *  Workspace containment + session root                               *
 * ------------------------------------------------------------------ */

/**
 * The Session's workspace root: its header cwd, else the deployment sandbox
 * root (mirrors the `workspaceFileScope` lookup of the read-only namespace).
 */
async function workspaceRootOf(ctx, sessionId) {
  const live = ctx.sessions?.get?.(sessionId)?.header
  if (live && typeof live.cwd === 'string' && live.cwd !== '') return live.cwd
  // Cold session: the persistence service's header-only stat (same lookup the
  // read-only workspaceFiles namespace uses).
  try {
    const stored = await ctx.get?.('sessionPersistence')?.stat?.(sessionId)
    if (stored && stored.header && typeof stored.header.cwd === 'string' && stored.header.cwd !== '') {
      return stored.header.cwd
    }
  } catch (_unavailable) {
    /* no persistence provider */
  }
  const sandbox = ctx.get?.('sandboxPolicy')
  if (sandbox && typeof sandbox.workspaceRoot === 'string' && sandbox.workspaceRoot !== '') {
    return sandbox.workspaceRoot
  }
  throw new FsError('session-unknown', `no workspace root for session "${String(sessionId)}"`, 404)
}

/** Refuse `..`/absolute escapes; return the lexical absolute target. */
function containedPath(root, target) {
  if (typeof target !== 'string') throw new FsError('bad-request', 'path is required')
  const rootAbs = resolve(root)
  // An empty path names the workspace root itself (createFile/mkdir use it as
  // the parent directory; remove/rename then refuse the root below).
  if (target === '') return { abs: rootAbs, rel: '', rootAbs }
  const joined = isAbsolute(target) ? target : join(rootAbs, target)
  const abs = resolve(joined)
  const rel = relative(rootAbs, abs)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new FsError('outside-workspace', `"${target}" escapes the workspace`, 403)
  }
  return { abs, rel, rootAbs }
}

function assertSingleSegmentName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new FsError('bad-request', 'name must be a single path segment')
  }
  if (/[<>:"|?*]/.test(name)) throw new FsError('bad-request', `name contains an illegal character: ${name}`)
  if (/[\u0000-\u001f]/.test(name)) throw new FsError('bad-request', 'name contains a control character')
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) {
    throw new FsError('bad-request', `"${name}" is a reserved device name on Windows`)
  }
}

/** A workspace-relative name with optional `/` separators (folder uploads). */
function assertRelativeName(name) {
  if (typeof name !== 'string' || name === '') throw new FsError('bad-request', 'name is required')
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/') || isAbsolute(normalized)) {
    throw new FsError('bad-request', 'name must be relative')
  }
  for (const segment of normalized.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new FsError('bad-request', `name contains an illegal path segment: "${segment}"`)
    }
    if (/[<>:"|?*]/.test(segment)) throw new FsError('bad-request', `name contains an illegal character: ${segment}`)
    if (/[\u0000-\u001f]/.test(segment)) throw new FsError('bad-request', 'name contains a control character')
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)) {
      throw new FsError('bad-request', `"${segment}" is a reserved device name on Windows`)
    }
  }
}

/** `name (2).ext`, `name (3).ext`, … until the target is free. */
async function uniqueName(target) {
  const dir = dirname(target)
  const base = basename(target)
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let attempt = 2; attempt < 1000; attempt += 1) {
    const candidate = join(dir, `${stem} (${String(attempt)})${ext}`)
    if (!(await pathExists(candidate))) return candidate
  }
  return join(dir, `${stem}-${Date.now()}${ext}`)
}

async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Write bytes/text to a uniquely named temp sibling, then rename into place. */
async function atomicWrite(target, data) {
  const tmp = join(dirname(target), `.${basename(target)}.wsr-tmp-${randomUUID()}.tmp`)
  try {
    await mkdir(dirname(target), { recursive: true })
    await writeFile(tmp, data, { flag: 'wx' })
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw new FsError('fs-error', `cannot write "${target}": ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Whether `target` IS the workspace root (lstat identity; spelling fallback). */
async function isWorkspaceRoot(target, root) {
  try {
    const [entry, base] = await Promise.all([lstat(target, { bigint: true }), lstat(root, { bigint: true })])
    if (entry.ino === 0n || base.ino === 0n) return resolve(target).toLowerCase() === resolve(root).toLowerCase()
    return entry.dev === base.dev && entry.ino === base.ino
  } catch {
    return resolve(target) === resolve(root)
  }
}

/* ------------------------------------------------------------------ *
 *  Route handlers                                                     *
 * ------------------------------------------------------------------ */

async function handleChunk(req, res, fence) {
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
  const name = new URL(req.url ?? '/', 'http://dsh.internal').pathname.replace(/^\/workspace-region\/bundle\//, '')
  if (!CHUNK_FILES.has(name)) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const etag = await etagOf(name)
  if (etag === undefined) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'cache-control': 'no-cache', etag })
    res.end()
    return
  }
  try {
    const body = await readFile(join(CHUNK_DIR, name))
    res.writeHead(200, { 'content-type': chunkContentType(name), 'cache-control': 'no-cache', etag })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
}

/** The fs method dispatch table. Each handler owns its request shape. */
function fsHandlers(ctx) {
  return {
    async createFile(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      assertSingleSegmentName(body.name)
      const parent = containedPath(root, body.path ?? '')
      const target = join(parent.abs, body.name)
      if (await pathExists(target)) throw new FsError('already-exists', `"${body.name}" already exists`, 409)
      const content = typeof body.content === 'string' ? body.content : ''
      await atomicWrite(target, Buffer.from(content, 'utf8'))
      return { path: relative(parent.rootAbs, target).split(sep).join('/') }
    },
    async mkdir(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      assertSingleSegmentName(body.name)
      const parent = containedPath(root, body.path ?? '')
      const target = join(parent.abs, body.name)
      if (await pathExists(target)) throw new FsError('already-exists', `"${body.name}" already exists`, 409)
      try {
        await mkdir(target)
      } catch (error) {
        throw new FsError('fs-error', `cannot create "${body.name}": ${error instanceof Error ? error.message : String(error)}`)
      }
      return { path: relative(parent.rootAbs, target).split(sep).join('/') }
    },
    async rename(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      assertSingleSegmentName(body.name)
      const source = containedPath(root, body.path)
      if (source.rel === '') throw new FsError('fs-error', 'cannot rename the workspace root', 400)
      if (await isWorkspaceRoot(source.abs, source.rootAbs)) {
        throw new FsError('fs-error', 'cannot rename the workspace root', 400)
      }
      if (basename(source.abs) === body.name) return { path: source.rel.split(sep).join('/') }
      const destination = join(dirname(source.abs), body.name)
      const relDest = relative(source.rootAbs, destination)
      if (relDest === '..' || relDest.startsWith(`..${sep}`) || isAbsolute(relDest)) {
        throw new FsError('outside-workspace', `"${body.name}" escapes the workspace`, 403)
      }
      if (await pathExists(destination)) throw new FsError('already-exists', `"${body.name}" already exists`, 409)
      try {
        await rename(source.abs, destination)
      } catch (error) {
        throw new FsError('fs-error', `cannot rename to "${body.name}": ${error instanceof Error ? error.message : String(error)}`)
      }
      return { path: relDest.split(sep).join('/') }
    },
    async remove(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      if (target.rel === '' || (await isWorkspaceRoot(target.abs, target.rootAbs))) {
        throw new FsError('fs-error', 'cannot remove the workspace root', 400)
      }
      if (!(await pathExists(target.abs))) throw new FsError('not-found', `"${body.path}" does not exist`, 404)
      try {
        await rm(target.abs, { recursive: true, force: true })
      } catch (error) {
        throw new FsError('fs-error', `cannot remove "${body.path}": ${error instanceof Error ? error.message : String(error)}`)
      }
      return { path: target.rel.split(sep).join('/') }
    },
    async stat(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      if (!(await pathExists(target.abs))) throw new FsError('not-found', `"${body.path}" does not exist`, 404)
      const info = await lstat(target.abs)
      return {
        path: target.rel.split(sep).join('/'),
        mtimeMs: info.mtimeMs,
        bytes: info.size,
        kind: info.isDirectory() ? 'directory' : 'file',
      }
    },
    async save(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      if (target.rel === '') throw new FsError('fs-error', 'cannot save the workspace root', 400)
      if (typeof body.content !== 'string') throw new FsError('bad-request', 'content must be a string')
      // Keep the file's own line ending: detect CRLF from the current bytes.
      let crlf = false
      try {
        const existing = await readFile(target.abs)
        crlf = existing.toString('utf8').includes('\r\n')
      } catch {
        crlf = false
      }
      if (typeof body.expectedMtimeMs === 'number') {
        const current = await stat(target.abs).then((info) => info.mtimeMs).catch(() => undefined)
        if (current !== body.expectedMtimeMs) {
          const why = current === undefined
            ? `no longer exists on disk (expected mtime ${String(body.expectedMtimeMs)})`
            : `changed on disk since it was loaded (expected mtime ${String(body.expectedMtimeMs)}, found ${String(current)})`
          throw new FsError('fs-conflict', `"${body.path}" ${why}`, 409)
        }
      }
      const text = crlf ? body.content.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : body.content
      await atomicWrite(target.abs, Buffer.from(text, 'utf8'))
      const mtimeMs = await stat(target.abs).then((info) => info.mtimeMs)
      return { path: target.rel.split(sep).join('/'), mtimeMs }
    },
  }
}

async function handleFs(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const method = new URL(req.url ?? '/', 'http://dsh.internal').pathname.replace(/^\/workspace-region\/fs\/?/, '')
  if (method === 'replace') {
    // Workspace replace streams per-file NDJSON instead of one JSON body
    // (feedback #5); it shares the fence, containment and atomic write.
    try {
      await handleReplace(req, res, ctx, fence)
    } catch (error) {
      if (error instanceof FsError) {
        writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
    }
    return
  }
  const handlers = fsHandlers(ctx)
  const handler = handlers[method]
  if (typeof handler !== 'function') {
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown fs method "${method}"` } })
    return
  }
  try {
    const payload = await readJsonBody(req)
    const result = await handler(payload)
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/**
 * Files above this size are skipped (`skip` frame): a whole-file replace of a
 * multi-megabyte blob is where a mistake hurts the most, and ripgrep's own
 * --max-filesize guard was deliberately removed for search.
 */
const REPLACE_MAX_FILE_BYTES = 5 * 1024 * 1024

/** Escape regex metacharacters so a literal query can run with the `i` flag. */
function escapeRegExpLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Count the matches our rewriter will make in `text` (literal or regex), then
 * produce the replaced text. `null` means "no match here" — ripgrep may list a
 * file whose CRLF/anchor semantics our JS matcher does not reproduce, and such
 * a file must be left untouched rather than written with zero changes.
 */
function replaceInText(text, options) {
  const query = options.query
  const replacement = options.replacement
  const flags = 'g' + (options.caseSensitive ? '' : 'i')
  if (options.useRegex || options.wholeWord) {
    const core = options.useRegex ? query : escapeRegExpLiteral(query)
    const source = options.wholeWord ? `\\b(?:${core})\\b` : core
    const re = new RegExp(source, flags)
    let count = 0
    for (;;) {
      const found = re.exec(text)
      if (found === null) break
      if (found[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      count += 1
    }
    if (count === 0) return null
    re.lastIndex = 0
    // Regex mode expands `$1` groups like VSCode; literal+wholeWord keeps the
    // replacement plain text.
    const next = options.useRegex ? text.replace(re, replacement) : text.replace(re, () => replacement)
    return { count, text: next }
  }
  if (options.caseSensitive) {
    const count = text.split(query).length - 1
    if (count === 0) return null
    return { count, text: text.split(query).join(replacement) }
  }
  const source = escapeRegExpLiteral(query)
  const finder = new RegExp(source, 'gi')
  let count = 0
  for (;;) {
    const found = finder.exec(text)
    if (found === null) break
    if (found[0].length === 0) {
      finder.lastIndex += 1
      continue
    }
    count += 1
  }
  if (count === 0) return null
  return { count, text: text.replace(new RegExp(source, 'gi'), () => replacement) }
}

/**
 * Workspace-wide search & replace (feedback #5, content mode only).
 *
 * The client POSTs the same parameters as a content search plus
 * `replacement`. The candidate file set is enumerated with ripgrep using the
 * IDENTICAL flag set as `handleContentSearch`; each listed file is then read
 * as UTF-8, rewritten with the same matcher the count reports from, and saved
 * through `atomicWrite` (temp sibling + rename — a crash mid-run can never
 * leave a half-written file). Per-file failures stream an `error` frame and
 * the run continues; the closing `done` frame carries the tallies.
 *
 * Known limitation (mirrors the in-file finder): literal multi-line queries
 * and CRLF-dependent anchors may match fewer spans in JS than in ripgrep —
 * such files report no matches and are skipped, never corrupted.
 */
async function handleReplace(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const body = await readJsonBody(req)
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
  const query = typeof body.q === 'string' ? body.q : ''
  const replacement = typeof body.replacement === 'string' ? body.replacement : ''
  if (sessionId === '' || query === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId and q are required' } })
    return
  }
  const caseSensitive = body.caseSensitive === true
  const wholeWord = body.wholeWord === true
  const useRegex = body.regex === true
  const includeHidden = body.includeHidden === true
  const respectGitignore = body.gitignore !== false
  if (useRegex) {
    try {
      new RegExp(query, 'g' + (caseSensitive ? '' : 'i'))
    } catch (error) {
      writeJson(res, 400, {
        ok: false,
        error: { code: 'bad-regex', message: error instanceof Error ? error.message : String(error) },
      })
      return
    }
  }
  let root
  try {
    root = await workspaceRootOf(ctx, sessionId)
  } catch (error) {
    const status = error instanceof FsError ? error.status : 500
    writeJson(res, status, { ok: false, error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) } })
    return
  }
  const executable = await resolveRipgrep()
  if (executable === undefined) {
    writeJson(res, 500, { ok: false, error: { code: 'rg-unavailable', message: 'packaged ripgrep is not available in this build' } })
    return
  }
  const skipSet = new Set(
    Array.isArray(body.skipPaths)
      ? body.skipPaths
          .filter((item) => typeof item === 'string' && item !== '')
          .map((item) => item.replace(/\\/g, '/').replace(/^\.\//, ''))
      : [],
  )
  const rgArgs = [
    '--no-config',
    '--files-with-matches',
    '--path-separator=/',
    '--crlf',
    caseSensitive ? '--case-sensitive' : '--ignore-case',
    includeHidden ? '--hidden' : '--no-hidden',
    ...(respectGitignore ? [] : ['--no-ignore-vcs']),
    ...searchGlobArgs(typeof body.include === 'string' ? body.include : '', typeof body.exclude === 'string' ? body.exclude : ''),
  ]
  if (wholeWord) rgArgs.push('--word-regexp')
  if (!useRegex) rgArgs.push('--fixed-strings')
  rgArgs.push('--', query)
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })
  const write = (payload) => {
    if (res.writableEnded || res.destroyed) return false
    try {
      res.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }
  await new Promise((resolveDone) => {
    const child = spawn(executable, rgArgs, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let files = 0
    let total = 0
    let failed = 0
    let skipped = 0
    let inflight = 0
    let streamEnded = false
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      write({ type: 'done', files, count: total, failed, skipped })
      if (!res.writableEnded) res.end()
      resolveDone()
    }
    const maybeFinish = () => {
      if (streamEnded && inflight === 0) finish()
    }
    // The real DSH adapter's request is not an EventEmitter (`req.on` is
    // undefined); watch `res` too, mirroring handleContentSearch/handleNameSearch.
    const onClose = () => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      if (!settled) {
        settled = true
        resolveDone()
      }
    }
    if (typeof res.on === 'function') res.on('close', onClose)
    if (typeof req.on === 'function') req.on('close', onClose)

    const processRel = (rawRel) => {
      const rel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '').trim()
      if (rel === '') return
      if (skipSet.has(rel)) {
        skipped += 1
        write({ type: 'skip', path: rel, reason: 'dirty' })
        return
      }
      inflight += 1
      void (async () => {
        try {
          const target = containedPath(root, rel)
          const abs = target.abs
          const info = await stat(abs)
          if (!info.isFile()) throw new FsError('fs-error', `"${rel}" is not a regular file`, 400)
          if (info.size > REPLACE_MAX_FILE_BYTES) {
            skipped += 1
            write({ type: 'skip', path: rel, reason: 'too-large' })
            return
          }
          const buf = await readFile(abs)
          if (buf.includes(0)) {
            skipped += 1
            write({ type: 'skip', path: rel, reason: 'binary' })
            return
          }
          // Normalize CRLF -> LF before replacing and restore CRLF afterward
          // (same convention as fsHandlers.save, so Windows files keep CRLF).
          const rawText = buf.toString('utf8')
          const crlf = rawText.includes('\r\n')
          const normalized = crlf ? rawText.replace(/\r\n/g, '\n') : rawText
          const outcome = replaceInText(normalized, {
            query,
            replacement,
            caseSensitive,
            wholeWord,
            useRegex,
          })
          if (outcome === null) return
          const outText = crlf ? outcome.text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : outcome.text
          await atomicWrite(abs, Buffer.from(outText, 'utf8'))
          files += 1
          total += outcome.count
          write({ type: 'replaced', path: rel, count: outcome.count })
        } catch (error) {
          failed += 1
          write({
            type: 'error',
            path: rel,
            code: error instanceof FsError ? error.code : 'fs-error',
            message: error instanceof Error ? error.message : String(error),
          })
        } finally {
          inflight -= 1
          maybeFinish()
        }
      })()
    }

    child.stdout.setEncoding('utf8')
    let pending = ''
    child.stdout.on('data', (chunk) => {
      if (res.writableEnded || res.destroyed) return
      pending += chunk
      let at
      while ((at = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, at)
        pending = pending.slice(at + 1)
        processRel(line)
      }
    })
    child.stdout.on('end', () => {
      if (pending !== '') {
        const tail = pending
        pending = ''
        processRel(tail)
      }
      streamEnded = true
      maybeFinish()
    })
    child.on('error', (error) => {
      streamEnded = true
      write({ type: 'error', message: error instanceof Error ? error.message : String(error) })
      maybeFinish()
    })
    child.on('close', (code) => {
      streamEnded = true
      if (code !== null && code >= 2) {
        write({ type: 'error', message: `ripgrep exited with code ${String(code)}` })
      }
      maybeFinish()
    })
  })
}

/* ------------------------------------------------------------------ *
 *  Git read (B4): the system git binary, per request, no library.      *
 * ------------------------------------------------------------------ */

/** Run git in `cwd` and resolve its stdout; a non-zero exit is a git-error. */
function gitRun(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', cwd, '-c', 'color.ui=false', '--no-pager', ...args], { windowsHide: true })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => reject(new FsError('git-error', `cannot run git: ${error.message}`)))
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'))
      else reject(new FsError('git-error', Buffer.concat(err).toString('utf8').trim() || `git exited ${String(code)}`))
    })
  })
}

/**
 * Run svn in `cwd` and resolve stdout; non-zero is an svn-error.
 * `--non-interactive` is mandatory: an unauthenticated checkout must fail
 * immediately instead of blocking a request on a password prompt.
 */
function svnRun(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('svn', ['--non-interactive', ...args], { cwd, windowsHide: true })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => reject(new FsError('svn-error', `cannot run svn: ${error.message}`)))
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'))
      else reject(new FsError('svn-error', Buffer.concat(err).toString('utf8').trim() || `svn exited ${String(code)}`))
    })
  })
}

/**
 * Read one SVN working copy's status. `svn info` is the definitive "is this a
 * working copy at or above cwd?" probe; it fails (non-zero) outside a
 * checkout. The status text is parsed by the pure `parseSvnStatus` helper.
 */
async function svnStatusOf(root) {
  let relativeUrl = ''
  try {
    relativeUrl = (await svnRun(root, ['info', '--show-item', 'relative-url'])).trim()
  } catch (error) {
    if (error instanceof FsError && /cannot run svn/i.test(error.message)) throw error
    // `--show-item` needs SVN 1.9+. Older clients still report the relative
    // URL in the human-readable output, so parse that instead of declaring
    // the whole working copy unsupported.
    let info
    try {
      info = await svnRun(root, ['info'])
    } catch (_unavailable) {
      throw new FsError('not-svn', error instanceof Error ? error.message : String(error))
    }
    const relative = /^Relative URL:\s*(.+)$/m.exec(info)
    const absolute = /^URL:\s*(.+)$/m.exec(info)
    relativeUrl = relative !== null ? relative[1].trim() : absolute !== null ? absolute[1].trim() : ''
  }
  const raw = await svnRun(root, ['status', '--ignore-externals'])
  return { relativeUrl, entries: parseSvnStatus(raw) }
}

/** Parse `git status --porcelain=v1 -z --branch` (NUL-framed, locale-free). */
function parseStatus(raw, root) {
  const records = raw.split('\0')
  let branch
  let upstream
  let ahead
  let behind
  const entries = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    if (record === '') continue
    if (record.startsWith('## ')) {
      const line = record.slice(3)
      const branchMatch = /^([^\s.]+)/.exec(line)
      branch = branchMatch === null ? undefined : branchMatch[1]
      const upstreamMatch = /\.\.\.([^\s\[]+)/.exec(line)
      upstream = upstreamMatch === null ? undefined : upstreamMatch[1]
      const aheadMatch = /\[ahead (\d+)/.exec(line)
      const behindMatch = /behind (\d+)\]/.exec(line)
      ahead = aheadMatch === null ? undefined : Number(aheadMatch[1])
      behind = behindMatch === null ? undefined : Number(behindMatch[1])
      continue
    }
    const xy = record.slice(0, 2)
    const path = record.slice(3)
    // A rename record carries its original path as the next NUL-framed record.
    if (xy[0] === 'R' || xy[1] === 'R') index += 1
    entries.push({ path, xy })
  }
  return { isRepo: true, vcs: 'git', branch, upstream, ahead, behind, entries, root }
}

function gitHandlers(ctx) {
  return {
    async status(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      let gitError = null
      try {
        const raw = await gitRun(root, ['status', '--porcelain=v1', '-z', '--branch'])
        return parseStatus(raw, root)
      } catch (error) {
        gitError = error
      }
      // Git is absent or this is not a repository: fall back to SVN. Only a
      // definitive "not a repository" (or an unavailable git binary) may end
      // in the SVN branch; a real git failure with an SVN sibling is still
      // reported as the git error to keep failures visible.
      try {
        const svn = await svnStatusOf(root)
        return {
          isRepo: false,
          vcs: 'svn',
          isSvn: true,
          branch: svn.relativeUrl,
          root,
          entries: svn.entries,
        }
      } catch (_noSvn) {
        if (gitError !== null) {
          const message = gitError instanceof Error ? gitError.message : String(gitError)
          if (/not a git repository/i.test(message) || /cannot run git/i.test(message)) {
            return { isRepo: false, vcs: 'none', entries: [], root }
          }
          throw gitError
        }
        return { isRepo: false, vcs: 'none', entries: [], root }
      }
    },
    async branch(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const name = (await gitRun(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
      const detached = name === 'HEAD'
      let upstream
      let ahead
      let behind
      try {
        upstream = (await gitRun(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim()
        const counts = (await gitRun(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).trim()
        const [a, b] = counts.split(/\s+/)
        ahead = Number(a)
        behind = Number(b)
      } catch (_unavailable) {
        /* no upstream configured */
      }
      return { branch: name, detached, upstream, ahead, behind }
    },
    async diff(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      // An SVN working copy has no index/staging: one plain `svn diff`.
      // The client passes `vcs` from its status snapshot so this route does
      // not have to probe SVN on every diff in a Git repository.
      if (body.vcs === 'svn') {
        const text = await svnRun(root, ['diff', '--', target.rel])
        return { path: target.rel, unstaged: text, staged: '', vcs: 'svn' }
      }
      const [unstaged, staged] = await Promise.all([
        gitRun(root, ['diff', '--', target.rel]),
        gitRun(root, ['diff', '--cached', '--', target.rel]),
      ])
      return { path: target.rel, unstaged, staged, vcs: 'git' }
    },
    async log(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const limit = Math.min(200, Math.max(1, Number(body.limit) || 50))
      const raw = await gitRun(root, ['log', '--pretty=format:%H%x1f%h%x1f%an%x1f%ai%x1f%s', '-n', String(limit)])
      const entries = raw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [hashFull, hash, author, date, subject] = line.split('\x1f')
          return { hashFull, hash, author, date, subject }
        })
      return { entries }
    },
    async show(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      if (typeof body.hash !== 'string' || body.hash === '') throw new FsError('bad-request', 'hash is required')
      const text = await gitRun(root, ['show', '--no-color', '--stat', '--patch', body.hash])
      return { text }
    },
    async graph(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const limit = Math.min(200, Math.max(1, Number(body.limit) || 60))
      const text = await gitRun(root, ['log', '--graph', '--oneline', '--decorate', '--all', '-n', String(limit)])
      return { text }
    },
    async blame(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      const raw = await gitRun(root, ['blame', '--line-porcelain', '--', target.rel])
      const lines = []
      let current = null
      for (const line of raw.split('\n')) {
        if (line === '') continue
        if (/^[0-9a-f]{40}\s/.test(line)) {
          if (current !== null) lines.push(current)
          const parts = line.split(' ')
          current = { hash: parts[0], line: Number(parts[2]), author: undefined, text: undefined }
          continue
        }
        if (current === null) continue
        if (line.startsWith('author ')) current.author = line.slice('author '.length)
        else if (line.startsWith('\t')) current.text = line.slice(1)
      }
      if (current !== null) lines.push(current)
      return { path: target.rel, lines }
    },
    /* Writes (B4c). The client owns every confirmation; the host refuses only
     * malformed input. No force push, no history rewrite (ROADMAP §5). */
    async stage(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      await gitRun(root, ['add', '--', target.rel])
      return { path: target.rel }
    },
    async unstage(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      await gitRun(root, ['restore', '--staged', '--', target.rel])
      return { path: target.rel }
    },
    async discard(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path)
      await gitRun(root, ['checkout', '--', target.rel])
      return { path: target.rel }
    },
    async commit(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      if (typeof body.message !== 'string' || body.message.trim() === '') {
        throw new FsError('bad-request', 'commit message is required')
      }
      await gitRun(root, ['commit', '-m', body.message])
      return { committed: true }
    },
    async pull(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const text = await gitRun(root, ['pull', '--ff-only'])
      return { output: text }
    },
    async push(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const text = await gitRun(root, ['push'])
      return { output: text }
    },
  }
}

async function handleGit(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  const method = new URL(req.url ?? '/', 'http://dsh.internal').pathname.replace(/^\/workspace-region\/git\/?/, '')
  const handlers = gitHandlers(ctx)
  const handler = handlers[method]
  if (typeof handler !== 'function') {
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown git method "${method}"` } })
    return
  }
  let payload = {}
  try {
    payload = await readJsonBody(req)
    const result = await handler(payload)
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof FsError) {
      // A missing repository (git exits 128) is reported as `isRepo:false`, not a fault.
      if (method === 'status' && /not a git repository/i.test(error.message)) {
        let root
        try {
          root = await workspaceRootOf(ctx, payload.sessionId)
        } catch (_unavailable) {
          /* ignore */
        }
        writeJson(res, 200, { ok: true, isRepo: false, entries: [], ...(root === undefined ? {} : { root }) })
        return
      }
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'git-error', message } })
  }
}

/* ------------------------------------------------------------------ *
 *  TortoiseSVN / TortoiseGit (Windows shell clients)                  *
 *                                                                     *
 *  The plugin does not re-implement a VCS UI: when the workspace is a *
 *  working copy AND the matching Tortoise client is installed, the    *
 *  context menus may open its native dialogs. Only a fixed `/command` *
 *  allowlist and a workspace-contained path ever reach the executable. *
 * ------------------------------------------------------------------ */

const TORTOISE_TOOLS = {
  svn: {
    exe: 'TortoiseProc.exe',
    installDir: 'TortoiseSVN',
    regKeys: ['HKLM\\SOFTWARE\\TortoiseSVN', 'HKLM\\SOFTWARE\\WOW6432Node\\TortoiseSVN'],
    // Only commands that open a dialog from a single `/path`. Commands that
    // need a URL, clipboard/drag state, or a separate merge executable are
    // deliberately absent. Keep in sync with TORTOISE_MENU in client.js.
    commands: [
      'update', 'commit', 'log', 'repobrowser', 'revisiongraph', 'repostatus',
      'blame', 'diff', 'prevdiff', 'revert', 'cleanup', 'resolve', 'add', 'copy',
      'switch', 'merge', 'mergeall', 'relocate', 'createpatch', 'export',
      'import', 'settings', 'help', 'about',
    ],
  },
  git: {
    exe: 'TortoiseGitProc.exe',
    installDir: 'TortoiseGit',
    regKeys: ['HKLM\\SOFTWARE\\TortoiseGit', 'HKLM\\SOFTWARE\\WOW6432Node\\TortoiseGit'],
    commands: [
      'commit', 'sync', 'pull', 'push', 'fetch', 'log', 'reflog', 'refbrowse',
      'revisiongraph', 'repobrowser', 'repostatus', 'blame', 'diff', 'prevdiff',
      'revert', 'cleanup', 'resolve', 'add', 'switch', 'merge', 'rebase', 'branch',
      'tag', 'stashsave', 'stashapply', 'stashpop', 'stashlist', 'formatpatch',
      'importpatch', 'subadd', 'subupdate', 'subsync', 'export', 'settings',
      'help', 'about',
    ],
  },
}
const TORTOISE_COMMANDS = new Map(
  Object.entries(TORTOISE_TOOLS).map(([tool, spec]) => [tool, new Set(spec.commands)]),
)
// Positive results only: a tool installed while DSH is running is found on
// the next probe instead of requiring a host restart.
const tortoiseExecutables = new Map()

/** `reg query <key>` as a `value name -> string data` map; empty on failure. */
function regValues(key) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn('reg', ['query', key], { windowsHide: true })
    } catch {
      resolve(new Map())
      return
    }
    const out = []
    let timer = null
    let settled = false
    const finish = (values) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(values)
    }
    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
      finish(new Map())
    }, 3000)
    child.on('error', () => finish(new Map()))
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Map())
        return
      }
      const values = new Map()
      for (const line of Buffer.concat(out).toString('utf8').split(/\r?\n/)) {
        const match = /^\s+(\S+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/.exec(line)
        if (match !== null) values.set(match[1], match[2])
      }
      finish(values)
    })
  })
}

/** Candidate `Program Files` roots, deduplicated. */
function programDirs() {
  const dirs = [
    process.env.ProgramW6432,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ]
  return [...new Set(dirs.filter((dir) => typeof dir === 'string' && dir !== ''))]
}

async function executableAt(candidate) {
  try {
    return await pathExists(candidate)
  } catch {
    return false
  }
}

/** Absolute TortoiseProc/TortoiseGitProc path, or null when not installed. */
async function findTortoise(tool) {
  const spec = TORTOISE_TOOLS[tool]
  if (process.platform !== 'win32' || spec === undefined) return null
  const cached = tortoiseExecutables.get(tool)
  if (cached !== undefined) return cached
  for (const key of spec.regKeys) {
    const values = await regValues(key)
    const procPath = values.get('ProcPath')
    if (typeof procPath === 'string' && (await executableAt(procPath))) {
      tortoiseExecutables.set(tool, procPath)
      return procPath
    }
    const directory = values.get('Directory')
    if (typeof directory === 'string') {
      const candidate = join(directory, 'bin', spec.exe)
      if (await executableAt(candidate)) {
        tortoiseExecutables.set(tool, candidate)
        return candidate
      }
    }
  }
  for (const base of programDirs()) {
    const candidate = join(base, spec.installDir, 'bin', spec.exe)
    if (await executableAt(candidate)) {
      tortoiseExecutables.set(tool, candidate)
      return candidate
    }
  }
  return null
}

/** The SVN working-copy root at/above `dir`, or an empty string. */
async function svnRootOf(dir) {
  try {
    const root = (await svnRun(dir, ['info', '--show-item', 'wc-root'])).trim()
    if (root !== '') return root
  } catch (_oldSvn) {
    /* `--show-item` needs SVN 1.9+; fall through to the human output */
  }
  try {
    const text = await svnRun(dir, ['info'])
    const match = /^Working Copy Root Path:\s*(.+)$/m.exec(text)
    return match === null ? '' : match[1].trim()
  } catch (_noSvn) {
    return ''
  }
}

/**
 * The VCS containing `targetDir`: walk from the target up to the workspace
 * root and let the NEAREST `.git` / `.svn` marker win. This is what makes an
 * independent repository in a subdirectory work even when the workspace root
 * has no marker (or belongs to another VCS). A repo above the workspace is
 * the fallback, because the workspace itself may be a subdirectory of it.
 */
async function nearestVcs(targetDir, workspaceRoot) {
  const rootAbs = resolve(workspaceRoot)
  let dir = resolve(targetDir)
  const rel = relative(rootAbs, dir)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) dir = rootAbs
  while (true) {
    if (await pathExists(join(dir, '.git'))) return { vcs: 'git', root: dir }
    if (await pathExists(join(dir, '.svn'))) return { vcs: 'svn', root: dir }
    if (dir === rootAbs) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // The workspace may itself live inside a larger checkout.
  try {
    const top = (await gitRun(rootAbs, ['rev-parse', '--show-toplevel'])).trim()
    if (top !== '') return { vcs: 'git', root: top }
  } catch (_noGit) {
    /* not a git repository (or git is unavailable) */
  }
  const svnRoot = await svnRootOf(rootAbs)
  if (svnRoot !== '') return { vcs: 'svn', root: svnRoot }
  return { vcs: 'none', root: rootAbs }
}

function vcsHandlers(ctx) {
  return {
    async tools() {
      const [svn, git] = await Promise.all([findTortoise('svn'), findTortoise('git')])
      return {
        platform: process.platform,
        svn: { available: svn !== null, commands: TORTOISE_TOOLS.svn.commands },
        git: { available: git !== null, commands: TORTOISE_TOOLS.git.commands },
      }
    },
    async repo(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path ?? '')
      let dir = target.abs
      try {
        const info = await stat(target.abs)
        if (info.isFile()) dir = dirname(target.abs)
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          throw new FsError('not-found', `"${target.rel}" does not exist`, 404)
        }
        const message = error instanceof Error ? error.message : String(error)
        throw new FsError('fs-error', `cannot inspect "${target.rel}": ${message}`)
      }
      const found = await nearestVcs(dir, root)
      return { vcs: found.vcs, root: found.root }
    },
    async launch(body) {
      const tool = body.tool === 'svn' || body.tool === 'git' ? body.tool : null
      if (tool === null) throw new FsError('bad-request', 'tool must be "svn" or "git"')
      const command = typeof body.command === 'string' ? body.command : ''
      if (!TORTOISE_COMMANDS.get(tool).has(command)) {
        throw new FsError('bad-request', `unsupported ${tool} command "${command}"`)
      }
      const executable = await findTortoise(tool)
      if (executable === null) {
        throw new FsError('tool-unavailable', `Tortoise${tool === 'svn' ? 'SVN' : 'Git'} is not installed`, 409)
      }
      const root = await workspaceRootOf(ctx, body.sessionId)
      const target = containedPath(root, body.path ?? '')
      let exists = false
      try {
        exists = await pathExists(target.abs)
      } catch {
        exists = false
      }
      if (!exists) throw new FsError('not-found', `"${target.rel}" does not exist`, 404)
      try {
        const child = spawn(executable, [`/command:${command}`, `/path:${target.abs}`, '/closeonend:0'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve)
          child.once('error', reject)
        })
        child.unref()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new FsError('launch-failed', `cannot start ${basename(executable)}: ${message}`)
      }
      return { tool, command, path: target.rel.split(sep).join('/') }
    },
  }
}

async function handleVcs(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
  const method = new URL(req.url ?? '/', 'http://dsh.internal').pathname.replace(/^\/workspace-region\/vcs\/?/, '')
  const handlers = vcsHandlers(ctx)
  const handler = handlers[method]
  if (typeof handler !== 'function') {
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `unknown vcs method "${method}"` } })
    return
  }
  const expected = method === 'tools' ? 'GET' : 'POST'
  if (req.method !== expected) {
    writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } })
    return
  }
  try {
    const payload = method === 'tools' ? {} : await readJsonBody(req)
    const result = await handler(payload)
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'vcs-error', message } })
  }
}

/**
 * Raw upload: `POST /workspace-region/upload?sessionId&dir&name&mode`, body =
 * bytes. `name` may carry `/` (a folder upload's relative path); the parent is
 * created as needed. `mode` is `overwrite` (default), `rename` (pick a free
 * `name (2).ext`) or `refuse` (409). Streams into a uniquely named temp sibling,
 * then renames over the target, so a failed, aborted, or oversized upload
 * leaves no partial file. Any path outside the workspace is refused.
 */
async function handleUpload(req, res, ctx, fence) {
  if (!fence(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionId = url.searchParams.get('sessionId')
  const dir = url.searchParams.get('dir') ?? ''
  const name = url.searchParams.get('name') ?? ''
  const mode = url.searchParams.get('mode') ?? 'overwrite'
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  try {
    assertRelativeName(name)
    if (mode !== 'overwrite' && mode !== 'rename' && mode !== 'refuse') {
      throw new FsError('bad-request', `unknown upload mode "${mode}"`)
    }
    const root = await workspaceRootOf(ctx, sessionId)
    const parent = containedPath(root, dir)
    const desired = join(parent.abs, name)
    const relDesired = relative(parent.rootAbs, desired)
    if (relDesired === '..' || relDesired.startsWith(`..${sep}`) || isAbsolute(relDesired)) {
      throw new FsError('outside-workspace', `"${name}" escapes the workspace`, 403)
    }
    let target = desired
    let overwritten = false
    let renamed = false
    if (await pathExists(target)) {
      if (mode === 'refuse') throw new FsError('already-exists', `"${name}" already exists`, 409)
      if (mode === 'rename') {
        target = await uniqueName(target)
        renamed = true
      } else {
        overwritten = true
      }
    }
    await mkdir(dirname(target), { recursive: true })
    const tmp = join(dirname(target), `.${basename(target)}.wsr-upload-${randomUUID()}.tmp`)
    const stream = createWriteStream(tmp, { flags: 'wx' })
    let streamError
    stream.on('error', (error) => {
      streamError = error
    })
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.byteLength
        if (size > MAX_UPLOAD_BYTES) throw new FsError('too-large', `"${name}" exceeds the ${String(MAX_UPLOAD_BYTES)} byte upload cap`, 413)
        if (!stream.write(chunk)) await once(stream, 'drain')
        if (streamError !== undefined) throw streamError
      }
      await new Promise((resolve, reject) => {
        stream.end((error) => (error === undefined || error === null ? resolve() : reject(error)))
      })
      if (streamError !== undefined) throw streamError
      await rename(tmp, target)
    } catch (error) {
      stream.destroy()
      await rm(tmp, { force: true }).catch(() => {})
      if (error instanceof FsError) throw error
      throw new FsError('fs-error', `cannot store "${name}": ${error instanceof Error ? error.message : String(error)}`)
    }
    writeJson(res, 200, {
      ok: true,
      path: relative(parent.rootAbs, target).split(sep).join('/'),
      size,
      overwritten,
      renamed,
    })
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/**
 * Archive: `POST /workspace-region/archive?sessionId&name&paths` where `paths`
 * is a comma-separated list of workspace-relative paths (empty = the workspace
 * root). Builds a zip with the system `tar` into a temp file, streams it, then
 * removes the temp file. Every path passes the containment check.
 */
async function handleArchive(req, res, ctx, fence) {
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
    await new Promise((resolve, reject) => {
      const child = spawn('tar', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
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
    await new Promise((resolve) => {
      const stream = createReadStream(tmp)
      let settled = false
      const settle = () => {
        if (settled) return
        settled = true
        rm(tmp, { force: true }).catch(() => {})
        resolve()
      }
      stream.on('error', () => {
        rm(tmp, { force: true }).catch(() => {})
        res.destroy()
        settle()
      })
      res.on('finish', settle)
      res.on('close', settle)
      stream.pipe(res)
    })
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/**
 * Single-file download: `GET /workspace-region/download?sessionId&path`. Streams
 * the file with an attachment disposition; directories are refused (use the
 * archive route for those).
 */
async function handleDownload(req, res, ctx, fence) {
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
    await new Promise((resolve) => {
      const stream = createReadStream(target.abs)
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
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/**
 * Inline raw file: GET /workspace-region/raw?sessionId&path. Same workspace
 * containment + session fence as the download route, but the correct content
 * type and an inline disposition so the browser can render images (and other
 * previewable types) directly instead of downloading them.
 */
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
};

function contentTypeOf(name) {
  const at = name.lastIndexOf('.');
  const ext = at <= 0 ? '' : name.slice(at + 1).toLowerCase();
  return RAW_CONTENT_TYPES[ext] || 'application/octet-stream';
}

async function handleRaw(req, res, ctx, fence) {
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
    await new Promise((resolve) => {
      const stream = createReadStream(target.abs)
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
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/**
 * Client error log: `POST /workspace-region/clientlog` with
 * `{scope, message, stack}`. The client cannot write files, so it forwards
 * initialization/render failures here and they land in the same persistent
 * log as host failures. Body size and message/stack lengths are bounded.
 */
async function handleClientLog(req, res, fence) {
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
    logPluginError(`client:${scope}`, new Error(stack === '' ? message : `${message}\n${stack}`))
    writeJson(res, 200, { ok: true })
  } catch (error) {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: errorText(error).slice(0, 500) } })
  }
}

/* ------------------------------------------------------------------ *
 *  Packaged ripgrep (content search)                                  *
 * ------------------------------------------------------------------ */

/**
 * Resolve the ripgrep binary this DSH build ships — exactly the resolution
 * `dsh-util-ripgrep` performs: a `-rg` sidecar for single-file runtimes, else
 * `@vscode/ripgrep`'s path with its ASAR segment unpacked. Resolved lazily once
 * and memoized; a system `rg` is never used, so the search behaves identically
 * on every deployment. Returns undefined when the build ships none.
 */
/** The profile directories under a DSH profiles root (best effort). */
async function profileNames(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}
let rgPathPromise
function resolveRipgrep() {
  rgPathPromise ??= (async () => {
    const executable = parsePath(process.execPath)
    const sidecar = process.platform === 'win32'
      ? join(executable.dir, `${executable.name}-rg.exe`)
      : `${process.execPath}-rg`
    if ('pkg' in process && existsSync(sidecar)) return sidecar
    const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg'
    // 1. The platform-specific package this build ships (`@vscode/ripgrep-
    //    <platform>-<arch>`). Its `bin/` subpath is not an exported ESM entry,
    //    so it is resolved through `require.resolve` exactly as
    //    `@vscode/ripgrep` does, from every plausible anchor: this module, the
    //    running executable's directory (the Electron app, packaged or not),
    //    and an explicit environment override.
    const override = process.env.DSH_WORKSPACE_REGION_RG
    if (typeof override === 'string' && override !== '' && existsSync(override)) return override
    const platformPackage = `@vscode/ripgrep-${process.platform}-${process.arch}`
    const specifier = `${platformPackage}/bin/${binaryName}`
    const appDir = dirname(fileURLToPath(import.meta.url))
    const anchors = [
      import.meta.url,
      pathToFileURL(join(dirname(process.execPath), 'index.js')).href,
      pathToFileURL(join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'index.js')).href,
      pathToFileURL(join(dirname(process.execPath), 'resources', 'app.asar.unpacked', 'dsh', 'index.js')).href,
      pathToFileURL(join(appDir, 'index.js')).href,
    ]
    for (const anchor of anchors) {
      try {
        const resolved = createRequire(anchor).resolve(specifier)
        if (typeof resolved === 'string' && resolved !== '') {
          const usable = resolved.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
          if (existsSync(usable)) return usable
        }
      } catch {
        /* try the next anchor */
      }
    }
    // 1b. A deployment layout can put the dependency anywhere above this
    //     module, so walk up a bounded number of directories and probe the two
    //     conventional locations. A packaged binary cannot run from inside an
    //     archive, so the ASAR path is repointed at the unpacked copy first.
    const probeRoots = [appDir, dirname(process.execPath)]
    // Every DSH profile carries its own dependency tree; the desktop one is
    // where a packaged build's optional platform packages end up.
    const profilesDir = join(homedir(), '.dsh', 'profiles')
    if (existsSync(profilesDir)) {
      for (const name of await profileNames(profilesDir)) probeRoots.push(join(profilesDir, name))
    }
    for (const start of probeRoots) {
      let cursor = start
      for (let depth = 0; depth < 6; depth += 1) {
        const candidates = [
          join(cursor, 'node_modules', '@vscode', `ripgrep-${process.platform}-${process.arch}`, 'bin', binaryName),
          join(cursor, 'node_modules', '@vscode', 'ripgrep', 'bin', binaryName),
        ]
        for (const candidate of candidates) {
          if (existsSync(candidate)) return candidate
        }
        // A DSH profile keeps its plugins under <profile>/node_modules.
        const profiles = join(cursor, 'node_modules', '@deepseek-ai')
        if (existsSync(profiles)) {
          const profileRoot = join(cursor, 'node_modules', '@vscode', `ripgrep-${process.platform}-${process.arch}`, 'bin', binaryName)
          if (existsSync(profileRoot)) return profileRoot
        }
        const parent = dirname(cursor)
        if (parent === cursor) break
        cursor = parent
      }
    }    // 2. The generic package's computed path, ASAR segment unpacked.
    try {
      const dependency = (await import('@vscode/ripgrep')).rgPath
      if (typeof dependency !== 'string' || dependency === '') return undefined
      const usable = dependency.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
      return existsSync(usable) ? usable : undefined
    } catch {
      return undefined
    }
  })()
  return rgPathPromise
}

/* ------------------------------------------------------------------ *
 *  Unified resource route                                             *
 *                                                                     *
 *  One prefix serves every file the workbench can show, in or out of   *
 *  the Session's workspace, because the fourth column must open a full *
 *  path as an ordinary TAB (not hand it to the system application):    *
 *                                                                     *
 *    POST /workspace-region/res/open     {sessionId, path}             *
 *         Resolve a typed path to a canonical absolute file and       *
 *         register it, so a path OUTSIDE the workspace keeps the same  *
 *         read/write/save/conflict semantics as one inside it.         *
 *    POST /workspace-region/res/read     {token|path, offset, limit}   *
 *         One page of lines (the same shape the client already reads). *
 *    POST /workspace-region/res/list     (unused legacy no-op)         *
 *    GET  /workspace-region/res/raw      ?token  absolute image bytes  *
 *    GET  /workspace-region/res/content  ?sessionId&q&…  NDJSON stream *
 *                                                                     *
 *  Security: a token is an opaque, per-process random handle for ONE   *
 *  resolved absolute file. It can only be minted by `open`, which       *
 *  requires the Connection fence and an existing regular file; it       *
 *  grants nothing but reading/writing that single path. A workspace     *
 *  path still resolves inside the Session root, so containment is       *
 *  unchanged for everything the tree can reach.                        *
 * ------------------------------------------------------------------ */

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
  const all = text.split('\n')
  // A trailing newline terminates the last line instead of starting one.
  const last = all.length
  const start = Math.max(1, Math.min(offset, last))
  const slice = all.slice(start - 1, start - 1 + limit)
  return {
    offset: start,
    text: slice.join('\n'),
    lines: slice.length,
    eof: start - 1 + slice.length >= last,
  }
}

const READ_PAGE_LINES = 2000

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
    async open(body) {
      const abs = await resolveTarget(ctx, body)
      const info = await statTargetFile(abs)
      const root = await workspaceRootOf(ctx, body.sessionId).catch(() => undefined)
      const token = mintExternalToken(abs)
      // Snapshot the bytes so the first paged read does not re-read the file.
      if (info.size <= RES_READ_CACHE_FILE_MAX) {
        try {
          resReadCacheTouch(token, {
            abs,
            bytes: await readFile(abs),
            mtimeMs: info.mtimeMs,
            size: info.size,
          })
        } catch {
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
        token: mintExternalToken(abs),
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
     * snapshot (from `open`) serves the page from memory; a changed file
     * invalidates the snapshot and re-reads.
     */
    async read(body) {
      const offset = Number.isFinite(body.offset) ? Math.max(1, Math.floor(body.offset)) : 1;
      const limit = Number.isFinite(body.limit)
        ? Math.max(1, Math.min(READ_PAGE_LINES, Math.floor(body.limit)))
        : READ_PAGE_LINES;
      let abs;
      if (typeof body.token === 'string' && body.token !== '') {
        const entry = externalFiles.get(body.token);
        if (entry === undefined) throw new FsError('unknown-token', 'this path handle expired; open the file again', 404);
        entry.at = Date.now();
        abs = entry.abs;
      } else {
        abs = await resolveTarget(ctx, body);
      }
      const info = await statTargetFile(abs);
      let text;
      const cached = typeof body.token === 'string' ? resReadCache.get(body.token) : undefined;
      if (cached !== undefined && cached.abs === abs && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        resReadCacheTouch(body.token, cached);
        text = cached.bytes.toString('utf8');
      } else {
        if (cached !== undefined) resReadCache.delete(body.token);
        try {
          text = await readFile(abs, 'utf8');
        } catch (error) {
          throw new FsError('fs-error', `cannot read "${abs}": ${error instanceof Error ? error.message : String(error)}`);
        }
        if (
          typeof body.token === 'string' &&
          body.token !== '' &&
          info.size <= RES_READ_CACHE_FILE_MAX
        ) {
          try {
            resReadCacheTouch(body.token, {
              abs,
              bytes: await readFile(abs),
              mtimeMs: info.mtimeMs,
              size: info.size,
            })
          } catch {
            /* best effort */
          }
        }
      }
      const page = pageText(text, offset, limit);
      return {
        offset: page.offset,
        text: page.text,
        lines: page.lines,
        eof: page.eof,
        mtimeMs: info.mtimeMs,
        bytes: info.size,
        absolutePath: abs,
      };
    },
  }
}

async function handleResource(req, res, ctx, fence) {
  if (!fence(req)) {
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
    return
  }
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
    const entry = token === '' ? undefined : externalFiles.get(token)
    const target = entry === undefined ? url.searchParams.get('path') ?? '' : entry.abs
    if (target === '') {
      writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'token or path is required' } })
      return
    }
    try {
      const abs = entry === undefined
        ? await resolveTarget(ctx, { sessionId: url.searchParams.get('sessionId'), path: target })
        : entry.abs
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
      await new Promise((done) => {
        const stream = createReadStream(abs)
        let settled = false
        const settle = () => {
          if (settled) return
          settled = true
          done()
        }
        stream.on('error', () => {
          res.destroy()
          settle()
        })
        res.on('finish', settle)
        res.on('close', settle)
        stream.pipe(res)
      })
    } catch (error) {
      if (error instanceof FsError) {
        writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
        return
      }
      writeJson(res, 500, { ok: false, error: { code: 'fs-error', message: error instanceof Error ? error.message : String(error) } })
    }
    return
  }

  // Content search: a one-way NDJSON stream of rg's own JSON records.
  if (method === 'content') {
    if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }
    await handleContentSearch(req, res, ctx, url)
    return
  }

  // Name search: streamed batches, no total cap, empty directories included.
  if (method === 'names') {
    if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }
    await handleNameSearch(req, res, ctx, url)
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
    const result = await handler(payload)
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof FsError) {
      writeJson(res, error.status, { ok: false, error: { code: error.code, message: error.message } })
      return
    }
    const message = error instanceof Error ? error.message : String(error)
    writeJson(res, 500, { ok: false, error: { code: 'fs-error', message } })
  }
}

/* ------------------------------------------------------------------ *
 *  Workspace content search (streamed)                                *
 * ------------------------------------------------------------------ */

/** Directories that never contribute content hits. */
const SEARCH_SKIP_DIRS = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
const SEARCH_MAX_GLOBS = 24

/** Escape one literal string for use inside an rg --glob value. */
function globEscape(literal) {
  return String(literal).replace(/[\\*?[\]{}!]/g, '\\$&')
}

/**
 * Turn the client's include / exclude text into rg arguments.
 * Each non-empty line is a glob (`*.ts`, `src/**`, `!test`); a plain word is
 * treated as a name glob (`*word*`). Include globs become positive
 * constraints, exclude globs become negations, and the hard skip list is
 * always applied last so VCS metadata can never re-enter.
 */
function searchGlobArgs(include, exclude) {
  const args = []
  let count = 0
  const push = (glob, negate) => {
    const text = glob.trim()
    if (text === '' || count >= SEARCH_MAX_GLOBS) return
    // A bare word is a name fragment (`util` -> `*util*`); anything with a
    // separator or a glob metacharacter is taken as written.
    const shaped = /^[*?.]/.test(text) || text.includes('/') || text.includes('*') ? text : `*${text}*`
    args.push(`--glob=${negate ? '!' : ''}${shaped}`)
    count += 1
  }
  const skip = new Set(SEARCH_SKIP_DIRS)
  for (const line of String(include ?? '').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    // Discovery for a content search still boots the VCS filters: an include
    // glob must never re-admit one of them.
    if (skip.has(text.replace(/^!/, '').replace(/\/.*$/, ''))) continue
    if (text.startsWith('!')) push(text.slice(1), true)
    else push(text, false)
  }
  for (const line of String(exclude ?? '').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    push(text.startsWith('!') ? text.slice(1) : text, true)
  }
  // The hard skip list is appended LAST and as plain negations, so it always
  // wins over any include glob the user typed. (A later positive glob would
  // otherwise re-include a skipped tree, which is what let node_modules back
  // into the results.)
  for (const name of SEARCH_SKIP_DIRS) args.push(`--glob=!${name}`)
  // The same protection for the two dependency trees every JS project has.
  args.push('--glob=!node_modules')
  return args
}

/**
 * Stream workspace content matches. ripgrep's `--json` records are forwarded
 * as NDJSON as they arrive, so the client paints hits while the search is
 * still running instead of waiting for a bounded batch.
 *
 * There is deliberately NO time limit and NO result cap: a search covers the
 * whole workspace even when it takes a while (the user asked for completion,
 * not a partial list). The process is killed only when the client goes away
 * (response closed) or the host shuts the plugin down, so it can never keep
 * running after the tab/window that asked for it is gone.
 */
async function handleContentSearch(req, res, ctx, url) {
  const sessionId = url.searchParams.get('sessionId')
  const query = url.searchParams.get('q') ?? ''
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  if (query === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'q is required' } })
    return
  }
  let root
  try {
    root = await workspaceRootOf(ctx, sessionId)
  } catch (error) {
    const status = error instanceof FsError ? error.status : 500
    writeJson(res, status, { ok: false, error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) } })
    return
  }
  const executable = await resolveRipgrep()
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    // No compression and no buffering: records must reach the client as
    // rg produces them.
    'x-accel-buffering': 'no',
  })
  const write = (payload) => {
    if (res.writableEnded || res.destroyed) return false
    try {
      res.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }
  if (executable === undefined) {
    write({ type: 'error', code: 'rg-unavailable', message: 'packaged ripgrep is not available in this build' })
    res.end()
    return
  }
  const rgArgs = [
    '--no-config',
    '--json',
    '--line-number',
    '--no-heading',
    '--with-filename',
    '--path-separator=/',
    '--crlf',
    url.searchParams.get('caseSensitive') === '1' ? '--case-sensitive' : '--smart-case',
    url.searchParams.get('hidden') === '1' ? '--hidden' : '--no-hidden',
    // Respect .gitignore by default; "respect" off means ripgrep must be told
    // to stop honoring VCS ignore files. (The previous ternary passed
    // --no-ignore-vcs on BOTH branches, so .gitignore was never honored.)
    ...(url.searchParams.get('gitignore') === '1' ? [] : ['--no-ignore-vcs']),
    // NO --max-count / --max-filesize: those caps silently truncated a "find
    // all" search (2000 hits per file, 4 MiB per file). Completion is the
    // contract; ripgrep still skips binary files on its own.
    ...searchGlobArgs(url.searchParams.get('include'), url.searchParams.get('exclude')),
  ]
  // `--word-regexp` is its own flag; ripgrep has no negated form, so it is
  // present or absent rather than always passed.
  if (url.searchParams.get('wholeWord') === '1') rgArgs.push('--word-regexp')
  // The terminator must come LAST: `--fixed-strings`/`--regexp` consume the
  // pattern that follows them as their own value.
  // `-F` keeps a literal query literal; a regex query is passed as-is (rg's
  // default). Both are followed by the `--` terminator and then the pattern,
  // which is the only ordering where a query starting with `-` stays a pattern.
  if (url.searchParams.get('regex') !== '1') rgArgs.push('--fixed-strings')
  rgArgs.push('--', query)
  // ripgrep reads stdin when it is given no path and stdin is not a terminal;
  // `stdio: ['ignore', 'pipe', 'pipe']` both prevents that read (which would
  // hang the search forever) and keeps the output channels pipeable.
  const child = spawn(executable, rgArgs, {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let finished = false
  let stderr = ''
  // No timer and no record budget: the search runs to completion. The only
  // stop condition is the client disappearing (req 'close' below).
  const finish = (payload) => {
    if (finished) return
    finished = true
    if (payload !== undefined) write(payload)
    if (!res.writableEnded) res.end()
  }
  const stop = () => {
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }
  // The DSH web-server adapter hands routes a request that is async-iterable
  // for the body but is NOT an EventEmitter (`req.on` is undefined). Watch the
  // response instead, which is a ServerResponse in both the real host and the
  // smoke harness; keep the request hook for adapters that do provide it.
  const onClose = () => {
    if (!finished) {
      finished = true
      stop()
    }
  }
  if (typeof res.on === 'function') res.on('close', onClose)
  if (typeof req.on === 'function') req.on('close', onClose)
  let pending = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    if (finished) return
    pending += chunk
    let at
    while ((at = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, at)
      pending = pending.slice(at + 1)
      if (line === '') continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      // Keep only what the UI paints: matches and file boundaries.
      if (record && record.type === 'match') {
        const data = record.data ?? {}
        const target = data.path?.text ?? ''
        write({
          type: 'match',
          path: target.split('\\').join('/'),
          line: data.line_number ?? 0,
          text: data.lines?.text ?? '',
          ranges: Array.isArray(data.submatches)
            ? data.submatches.map((item) => [item.start ?? 0, item.end ?? 0])
            : [],
        })
      } else if (record && record.type === 'begin') {
        const target = record.data?.path?.text ?? ''
        write({ type: 'begin', path: target.split('\\').join('/') })
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    // Bounded: only the first kilobyte is kept for the failure report.
    if (stderr.length < 1024) stderr += chunk
  })
  child.on('error', (error) => {
    finish({ type: 'error', code: 'rg-failed', message: error.message })
  })
  child.on('close', (code) => {
    if (finished) return
    if (code !== 0 && code !== 1 && code !== 2) {
      finish({ type: 'error', code: 'rg-failed', message: stderr.trim() || `ripgrep exited ${String(code)}` })
      return
    }
    finish({ type: 'done', code: code ?? 0, partial: code === 2, stderr: stderr.trim().slice(0, 512) })
  })
}
/* ------------------------------------------------------------------ *
 *  Workspace name search (streamed)                                   *
 *                                                                     *
 *  The fourth column used to delegate name search to the host's       *
 *  `workspaceFiles.search`, which caps results at 512 and the scanned *
 *  file set at 100000, and never returns empty directories. This      *
 *  route owns the whole walk instead: ripgrep supplies the exact      *
 *  ignore/hidden semantics for FILES (the same rules the host search  *
 *  used), and a breadth-first directory walk adds matching            *
 *  directories - including empty ones - in append-only batches.       *
 *                                                                     *
 *  No total cap and no deadline: the scan runs to completion. The     *
 *  only stop condition is the client disappearing (response closed).  *
 * ------------------------------------------------------------------ */

const NAME_BATCH_SIZE = 256
const NAME_FLUSH_MS = 120
const NAME_QUERY_MAX = 2048
const SEARCH_SKIP_DIR_SET = new Set(SEARCH_SKIP_DIRS)

/**
 * Match a NAME query against basenames (whole relative paths when the query
 * contains `/`). Honors the search bar's case / regex toggles — the same
 * options the content search forwards to ripgrep. An invalid regex throws;
 * the handler turns that into an `error` frame instead of a 500.
 */
function nameMatcher(query, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const byPath = query.includes('/')
  if (opts.regex === true) {
    const re = new RegExp(query, opts.caseSensitive === true ? '' : 'i')
    return (target) => {
      const subject = byPath ? target : target.slice(target.lastIndexOf('/') + 1)
      return re.test(subject)
    }
  }
  const needle = opts.caseSensitive === true ? query : query.toLowerCase()
  return (target) => {
    const subject = byPath ? target : target.slice(target.lastIndexOf('/') + 1)
    return (opts.caseSensitive === true ? subject : subject.toLowerCase()).includes(needle)
  }
}

/** Every ancestor directory of a `/`-joined relative file path. */
function addPathAncestors(target, set) {
  let at = target.lastIndexOf('/')
  while (at > 0) {
    const dir = target.slice(0, at)
    set.add(dir)
    at = dir.lastIndexOf('/')
  }
}

/**
 * Run `rg --files` and stream NUL-separated relative paths to `onPath`.
 * The caller tracks the child for cancellation; `control.stopped()` is
 * checked between records so a closed response stops the scan immediately.
 */
function spawnRgList(executable, root, options, onPath, control) {
  return new Promise((resolve, reject) => {
    const args = [
      '--no-config',
      '--files',
      '--sort=path',
      '--null',
      '--path-separator=/',
      ...(options.hidden ? ['--hidden'] : []),
      ...(options.ignore ? [] : ['--no-ignore']),
      // VCS metadata is never part of a workspace search, even with
      // `--hidden --no-ignore` (the pruning pass uses both).
      ...SEARCH_SKIP_DIRS.map((name) => `--glob=!${name}`),
    ]
    let child
    try {
      child = spawn(executable, args, {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    if (control !== undefined && typeof control.track === 'function') control.track(child)
    let pending = ''
    let stderr = ''
    let settled = false
    const deliver = (raw) => {
      const target = raw.replace(/\\/g, '/').replace(/^\.\//, '')
      if (target !== '') onPath(target)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (control !== undefined && control.stopped()) return
      pending += chunk
      let at
      while ((at = pending.indexOf('\0')) !== -1) {
        const raw = pending.slice(0, at)
        pending = pending.slice(at + 1)
        deliver(raw)
        if (control !== undefined && control.stopped()) return
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 1024) stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      // ng terminates every record with NUL, but flush a final fragment
      // defensively so a provider that omits the last terminator still
      // reports its final path.
      if (pending !== '') {
        deliver(pending)
        pending = ''
      }
      resolve({ code: code ?? 0, stderr: stderr.trim() })
    })
  })
}

/**
 * Stream matching workspace entries as NDJSON batches:
 *   {type:"batch", matches:[{path, type}]}
 *   {type:"done", total, partial}
 *   {type:"error", code, message}
 *
 * Files come from ripgrep (ignore/hidden rules intact). Directories are
 * emitted for every matching ancestor of a visible file AND from a
 * breadth-first walk, so empty directories are searchable. A directory
 * whose only files are ignored/hidden is pruned: it is the directory
 * analogue of an ignored file. Everything else streams in discovery order
 * and is appended by the client; there is no result cap.
 */
async function handleNameSearch(req, res, ctx, url) {
  const sessionId = url.searchParams.get('sessionId')
  const query = (url.searchParams.get('q') ?? '').trim()
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  if (query === '' || query.length > NAME_QUERY_MAX) {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'q is required (and bounded)' } })
    return
  }
  const includeHidden = url.searchParams.get('hidden') === '1'
  const respectGitignore = url.searchParams.get('gitignore') === '1'
  let root
  try {
    root = await workspaceRootOf(ctx, sessionId)
  } catch (error) {
    const status = error instanceof FsError ? error.status : 500
    writeJson(res, status, {
      ok: false,
      error: { code: 'bad-request', message: error instanceof Error ? error.message : String(error) },
    })
    return
  }
  let rootInfo
  try {
    rootInfo = await stat(root)
  } catch (error) {
    writeJson(res, 404, {
      ok: false,
      error: { code: 'not-found', message: `no workspace root at "${root}"` },
    })
    return
  }
  if (!rootInfo.isDirectory()) {
    writeJson(res, 400, { ok: false, error: { code: 'not-a-directory', message: `"${root}" is not a directory` } })
    return
  }
  const executable = await resolveRipgrep()
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })
  const write = (payload) => {
    if (res.writableEnded || res.destroyed) return false
    try {
      res.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }
  if (executable === undefined) {
    write({ type: 'error', code: 'rg-unavailable', message: 'packaged ripgrep is not available in this build' })
    res.end()
    return
  }

  const matchesQuery = (() => {
    try {
      return nameMatcher(query, {
        caseSensitive: url.searchParams.get('case') === '1',
        regex: url.searchParams.get('regex') === '1',
      })
    } catch (error) {
      // An invalid regex is a user input problem, not a server error: report
      // it as a frame so the client shows it in the search error state.
      write({
        type: 'error',
        code: 'bad-regex',
        message: error instanceof Error ? error.message : String(error),
      })
      res.end()
      return null
    }
  })()
  if (matchesQuery === null) return
  const seen = new Set()
  const visibleAncestors = new Set()
  const allAncestors = new Set()
  let sent = 0
  let batch = []
  let lastFlush = Date.now()
  let finished = false
  let stopped = false
  const children = new Set()

  const flush = () => {
    if (batch.length === 0) return
    const payload = batch
    batch = []
    lastFlush = Date.now()
    write({ type: 'batch', matches: payload })
  }
  const pushMatch = (match) => {
    if (seen.has(match.path)) return
    seen.add(match.path)
    batch.push(match)
    sent += 1
    if (batch.length >= NAME_BATCH_SIZE) flush()
  }
  const timer = setInterval(flush, NAME_FLUSH_MS)
  if (typeof timer.unref === 'function') timer.unref()

  const stop = () => {
    stopped = true
    for (const child of children) {
      try {
        child.kill()
      } catch {
        /* already gone */
      }
    }
  }
  const finish = (payload) => {
    if (finished) return
    finished = true
    clearInterval(timer)
    flush()
    if (payload !== undefined) write(payload)
    if (!res.writableEnded) res.end()
    stop()
  }
  const onClose = () => {
    if (!finished) {
      finished = true
      clearInterval(timer)
      stop()
    }
  }
  // The web adapter's request is not an EventEmitter; the response is.
  if (typeof res.on === 'function') res.on('close', onClose)
  if (typeof req.on === 'function') req.on('close', onClose)

  const control = {
    stopped: () => stopped || finished || res.writableEnded || res.destroyed,
    track: (child) => {
      children.add(child)
      child.on('close', () => children.delete(child))
    },
  }

  const onVisibleFile = (target) => {
    addPathAncestors(target, visibleAncestors)
    if (matchesQuery(target)) pushMatch({ path: target, type: 'file' })
    // Matching ancestor directories appear as soon as their first file is
    // seen; the walk below only has to add empty/dir-only branches.
    let at = target.lastIndexOf('/')
    while (at > 0) {
      const dir = target.slice(0, at)
      if (matchesQuery(dir)) pushMatch({ path: dir, type: 'directory' })
      at = dir.lastIndexOf('/')
    }
  }

  // The pruning pass lists ignored+hidden files so directories that contain
  // only those can be recognised without guessing at ignore patterns. It is
  // unnecessary when the visible pass already saw everything.
  const needsAll = respectGitignore || !includeHidden
  const allTask = needsAll
    ? spawnRgList(
        executable,
        root,
        { hidden: true, ignore: false },
        (target) => addPathAncestors(target, allAncestors),
        control,
      ).catch(() => ({ code: -1, stderr: '' }))
    : Promise.resolve({ code: 0, stderr: '' })

  let visibleResult
  try {
    visibleResult = await spawnRgList(
      executable,
      root,
      { hidden: includeHidden, ignore: respectGitignore },
      onVisibleFile,
      control,
    )
  } catch (error) {
    if (control.stopped()) return
    finish({ type: 'error', code: 'rg-failed', message: error instanceof Error ? error.message : String(error) })
    return
  }
  if (control.stopped()) return
  if (visibleResult.code !== 0 && visibleResult.code !== 1 && visibleResult.code !== 2) {
    finish({
      type: 'error',
      code: 'rg-failed',
      message: visibleResult.stderr || `ripgrep exited ${String(visibleResult.code)}`,
    })
    return
  }
  const allResult = await allTask
  if (control.stopped()) return

  // A directory whose only files are ignored/hidden is pruned, exactly like
  // its files. Every other directory is visited so empty leaves are found.
  const ignoredOnly = new Set()
  if (needsAll) {
    for (const dir of allAncestors) {
      if (!visibleAncestors.has(dir)) ignoredOnly.add(dir)
    }
  }
  const rootAbs = resolve(root)
  const queue = ['']
  for (let head = 0; head < queue.length; head += 1) {
    if (control.stopped()) return
    const rel = queue[head]
    let entries
    try {
      entries = await readdir(rel === '' ? rootAbs : join(rootAbs, ...rel.split('/')), { withFileTypes: true })
    } catch {
      // An unreadable directory contributes no entries; the rest of the
      // workspace still searches (permission holes are not fatal).
      continue
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (control.stopped()) return
      if (!entry.isDirectory()) continue
      const name = entry.name
      if (!includeHidden && name.startsWith('.')) continue
      if (SEARCH_SKIP_DIR_SET.has(name)) continue
      const child = rel === '' ? name : `${rel}/${name}`
      if (ignoredOnly.has(child)) continue
      queue.push(child)
      if (matchesQuery(child)) pushMatch({ path: child, type: 'directory' })
    }
  }

  const partial =
    visibleResult.code === 2 ||
    (needsAll && (allResult.code === 2 || allResult.code < 0))
  finish({ type: 'done', total: sent, partial, truncated: false })
}

export const inject = ['connection', 'webServer', 'sessions', 'sessionPersistence']

/** Register one effect; a failure is logged and never aborts the host boot. */
function safeEffect(ctx, name, factory) {
  try {
    ctx.effect(factory, name)
  } catch (error) {
    logPluginError(name, error)
  }
}

/** Last-resort response when a route handler itself throws. */
function failRequest(label, res, error) {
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
function guardedRoute(label, handler) {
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

/**
 * The registered entry point. Initialization is deliberately defensive: this
 * plugin is additive, so a failure while registering routes must be recorded
 * and swallowed instead of preventing the application from starting.
 */
export function apply(ctx) {
  try {
    applyUnsafe(ctx)
  } catch (error) {
    logPluginError('apply', error)
  }
}

function applyUnsafe(ctx) {
  const fence = (req) => {
    try {
      // Host 0.3.0 renamed the admission face (requestRejection -> admit) and
      // moved the same fence into the webserver's authorize step, so every
      // request already passed trust + authentication before it reaches a
      // plugin handler. Keep a per-route re-check as defense in depth: the
      // trust fence alone (admit() would resolve the `connection.authentication`
      // sub-service, which this package does not declare in its inject).
      if (typeof ctx.connection?.requestRejection === 'function') {
        return ctx.connection.requestRejection(req) === undefined
      }
      return ctx.connection?.isTrustedRequest?.(req) === true
    } catch (error) {
      logPluginError('connection-fence', error)
      return false
    }
  }
  const routes = [
    ['prefix', '/workspace-region/bundle', (req, res) => handleChunk(req, res, fence), 'lazy chunk route'],
    ['prefix', '/workspace-region/fs', (req, res) => handleFs(req, res, ctx, fence), 'fs write route'],
    ['exact', '/workspace-region/upload', (req, res) => handleUpload(req, res, ctx, fence), 'upload route'],
    ['prefix', '/workspace-region/git', (req, res) => handleGit(req, res, ctx, fence), 'git/svn read route'],
    ['prefix', '/workspace-region/vcs', (req, res) => handleVcs(req, res, ctx, fence), 'tortoise launcher route'],
    ['exact', '/workspace-region/archive', (req, res) => handleArchive(req, res, ctx, fence), 'archive route'],
    ['exact', '/workspace-region/download', (req, res) => handleDownload(req, res, ctx, fence), 'download route'],
    ['exact', '/workspace-region/raw', (req, res) => handleRaw(req, res, ctx, fence), 'raw file route'],
    // Unified resource route (see the block above): external-path tabs, paged
    // reads for them, image bytes by handle, and the streamed content search.
    ['prefix', '/workspace-region/res', (req, res) => handleResource(req, res, ctx, fence), 'resource route'],
    ['exact', '/workspace-region/clientlog', (req, res) => handleClientLog(req, res, fence), 'client log route'],
  ]
  for (const [kind, path, handler, label] of routes) {
    safeEffect(ctx, `dsh-workspace-extsidebar: ${label}`, () =>
      ctx.webServer.register({ kind, path, handler: guardedRoute(label, handler) }),
    )
  }
}
