/**
 * Workspace file write routes: `POST /workspace-region/fs/<method>` —
 * createFile / mkdir / rename / remove / stat / save. Every target passes the
 * strict workspace-containment check (a lexical resolve under the Session's
 * workspace root; `..` and absolute escapes are refused) and every mutation
 * lands via `atomicWrite`. `save` also accepts an `externalFiles` token (see
 * res.js) for files opened from outside the workspace by absolute path.
 */
import { randomUUID } from 'node:crypto'
import { appendFile, lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { handleReplace } from './replace.js'
import { externalTargetOf } from './res.js'
import { FsError, readJsonBody, respondError, writeJson } from '../wire.js'
import {
  assertSingleSegmentName,
  atomicWrite,
  containedPath,
  crlfOf,
  isWorkspaceRoot,
  pathExists,
  restoreCrlf,
  workspaceRootOf,
} from '../workspace.js'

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
      // An EXTERNAL tab (opened by absolute/~/path via res/open) saves by its
      // token: the write is bounded to the one absolute path the token was
      // minted for, with the exact same CRLF/mtime-conflict contract as a
      // workspace save. The client (saveExternal) sends only
      // {token, content, expectedMtimeMs}.
      const target = await resolveSaveTarget(ctx, body)
      return saveTextAt(target.abs, target.displayPath, body, target.responsePath)
    },
    // Chunked save keeps every JSON body below the shared 8 MiB limit while
    // allowing arbitrarily large files: begin reserves a temp sibling +
    // conflict baseline, chunks append under that temp file, commit re-checks
    // the baseline and renames atomically. Small saves keep using `save`.
    async saveBegin(body) {
      pruneChunkedSaves()
      const target = await resolveSaveTarget(ctx, body)
      let crlf = false
      try {
        const existing = await readFile(target.abs)
        crlf = crlfOf(existing.toString('utf8'))
      } catch {
        crlf = false
      }
      await checkSaveConflict(target.abs, target.displayPath, body.expectedMtimeMs)
      const tmp = join(dirname(target.abs), `.${basename(target.abs)}.wsr-tmp-${randomUUID()}.tmp`)
      try {
        await mkdir(dirname(target.abs), { recursive: true })
        await writeFile(tmp, Buffer.alloc(0), { flag: 'wx' })
      } catch (error) {
        throw new FsError('fs-error', `cannot prepare save for "${target.displayPath}": ${error instanceof Error ? error.message : String(error)}`)
      }
      const saveId = randomUUID()
      chunkedSaves.set(saveId, {
        ...target,
        tmp,
        crlf,
        expectedMtimeMs: typeof body.expectedMtimeMs === 'number' ? body.expectedMtimeMs : undefined,
        nextIndex: 0,
        createdAt: Date.now(),
      })
      return { saveId }
    },
    async saveChunk(body) {
      pruneChunkedSaves()
      const saveId = typeof body.saveId === 'string' ? body.saveId : ''
      const session = chunkedSaves.get(saveId)
      if (session === undefined) throw new FsError('unknown-save', 'this save session expired; retry the save', 404)
      if (typeof body.content !== 'string') throw new FsError('bad-request', 'content must be a string')
      if (typeof body.index === 'number' && body.index !== session.nextIndex) {
        throw new FsError('bad-request', 'save chunk out of order')
      }
      try {
        await appendFile(session.tmp, Buffer.from(restoreCrlf(body.content, session.crlf), 'utf8'))
      } catch (error) {
        chunkedSaves.delete(saveId)
        await rm(session.tmp, { force: true }).catch(() => {})
        throw new FsError('fs-error', `cannot write "${session.displayPath}": ${error instanceof Error ? error.message : String(error)}`)
      }
      session.nextIndex += 1
      return { index: session.nextIndex }
    },
    async saveCommit(body) {
      pruneChunkedSaves()
      const saveId = typeof body.saveId === 'string' ? body.saveId : ''
      const session = chunkedSaves.get(saveId)
      if (session === undefined) throw new FsError('unknown-save', 'this save session expired; retry the save', 404)
      chunkedSaves.delete(saveId)
      try {
        await checkSaveConflict(session.abs, session.displayPath, session.expectedMtimeMs)
        await rename(session.tmp, session.abs)
      } catch (error) {
        await rm(session.tmp, { force: true }).catch(() => {})
        throw error
      }
      const mtimeMs = await stat(session.abs).then((info) => info.mtimeMs)
      return { path: session.responsePath, mtimeMs }
    },
    async saveAbort(body) {
      const saveId = typeof body.saveId === 'string' ? body.saveId : ''
      const session = chunkedSaves.get(saveId)
      if (session === undefined) return { aborted: false }
      chunkedSaves.delete(saveId)
      await rm(session.tmp, { force: true }).catch(() => {})
      return { aborted: true }
    },
  }
}

const CHUNKED_SAVE_TTL_MS = 10 * 60 * 1000
const chunkedSaves = new Map()

function pruneChunkedSaves() {
  const cutoff = Date.now() - CHUNKED_SAVE_TTL_MS
  for (const [saveId, session] of chunkedSaves) {
    if (session.createdAt >= cutoff) continue
    chunkedSaves.delete(saveId)
    rm(session.tmp, { force: true }).catch(() => {})
  }
}

async function resolveSaveTarget(ctx, body) {
  if (typeof body.token === 'string' && body.token !== '') {
    const abs = externalTargetOf(body.token)
    return { abs, displayPath: abs, responsePath: abs }
  }
  const root = await workspaceRootOf(ctx, body.sessionId)
  const target = containedPath(root, body.path)
  if (target.rel === '') throw new FsError('fs-error', 'cannot save the workspace root', 400)
  return { abs: target.abs, displayPath: body.path, responsePath: target.rel.split(sep).join('/') }
}

async function checkSaveConflict(abs, displayPath, expectedMtimeMs) {
  if (typeof expectedMtimeMs !== 'number') return
  const current = await stat(abs).then((info) => info.mtimeMs).catch(() => undefined)
  if (current === expectedMtimeMs) return
  const why = current === undefined
    ? `no longer exists on disk (expected mtime ${String(expectedMtimeMs)})`
    : `changed on disk since it was loaded (expected mtime ${String(expectedMtimeMs)}, found ${String(current)})`
  throw new FsError('fs-conflict', `"${displayPath}" ${why}`, 409)
}

/**
 * The save kernel shared by the workspace and external branches: CRLF
 * preserve, `expectedMtimeMs` conflict detection (409), atomic write, and
 * the resulting mtime. `displayPath` is what conflict messages quote.
 */
async function saveTextAt(abs, displayPath, body, responsePath) {
  if (typeof body.content !== 'string') throw new FsError('bad-request', 'content must be a string')
  // Keep the file's own line ending: detect CRLF from the current bytes.
  let crlf = false
  try {
    const existing = await readFile(abs)
    crlf = crlfOf(existing.toString('utf8'))
  } catch {
    crlf = false
  }
  await checkSaveConflict(abs, displayPath, body.expectedMtimeMs)
  const text = restoreCrlf(body.content, crlf)
  await atomicWrite(abs, Buffer.from(text, 'utf8'))
  const mtimeMs = await stat(abs).then((info) => info.mtimeMs)
  return { path: responsePath !== undefined ? responsePath : displayPath, mtimeMs }
}

export async function handleFs(req, res, ctx, fence) {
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
      respondError(res, error, 'fs-error')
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
    respondError(res, error, 'fs-error')
  }
}
