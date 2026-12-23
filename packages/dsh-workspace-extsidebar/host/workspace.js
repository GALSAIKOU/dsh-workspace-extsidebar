/**
 * Workspace containment + session root: everything the write routes share to
 * keep every path strictly inside the Session's workspace. The containment is
 * a lexical resolve (no symlink following), writes go through
 * `node:fs` directly because the host `workspaceFiles` namespace is read-only
 * by design, and every mutation lands via `atomicWrite` (temp sibling +
 * rename) so a crash can never leave a half-written file.
 */
import { randomUUID } from 'node:crypto'
import { access, lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { FsError } from './wire.js'

/**
 * The Session's workspace root: its header cwd, else the deployment sandbox
 * root (mirrors the `workspaceFileScope` lookup of the read-only namespace).
 */
export async function workspaceRootOf(ctx, sessionId) {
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
export function containedPath(root, target) {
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

/**
 * Normalize and validate a workspace-relative search scope directory. Empty
 * (or ".") means the whole workspace; backslashes are accepted; absolute paths
 * and `..` escapes are refused. The returned `rel` is `/`-joined and safe to
 * pass to ripgrep as a relative path argument (so its output stays
 * workspace-relative).
 */
export async function resolveSearchDir(root, raw) {
  const input = typeof raw === 'string' ? raw.trim().replace(/\\/g, '/') : ''
  let cleaned = input.replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (cleaned === '' || cleaned === '.') return { rel: '', abs: resolve(root) }
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new FsError('outside-workspace', `"${raw}" escapes the workspace`, 403)
  }
  const target = containedPath(root, cleaned)
  const rel = target.rel.split(sep).join('/')
  if (rel === '') return { rel: '', abs: target.abs }
  let info
  try {
    info = await stat(target.abs)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new FsError('not-found', `search directory "${rel}" does not exist`, 404)
    }
    throw new FsError('fs-error', `cannot stat search directory "${rel}": ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!info.isDirectory()) {
    throw new FsError('not-a-directory', `"${rel}" is not a directory`, 400)
  }
  return { rel, abs: target.abs }
}

/** Character-level name rules shared by both name validators (verbatim). */
function assertSegmentShape(segment) {
  if (/[<>:"|?*]/.test(segment)) throw new FsError('bad-request', `name contains an illegal character: ${segment}`)
  if (/[\u0000-\u001f]/.test(segment)) throw new FsError('bad-request', 'name contains a control character')
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)) {
    throw new FsError('bad-request', `"${segment}" is a reserved device name on Windows`)
  }
}

export function assertSingleSegmentName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new FsError('bad-request', 'name must be a single path segment')
  }
  assertSegmentShape(name)
}

/** Whether the text carries CRLF line endings (fs/save and fs/replace share). */
export function crlfOf(text) {
  return text.includes('\r\n')
}

/** Restore CRLF endings to LF text when the source file used them. */
export function restoreCrlf(text, crlf) {
  return crlf ? text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : text
}

export async function pathExists(target) {
  try {
    await access(target)
    return true
  } catch (error) {
    if (error && error.code === 'ENOENT') return false
    throw error
  }
}

/** Write bytes/text to a uniquely named temp sibling, then rename into place. */
export async function atomicWrite(target, data) {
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
export async function isWorkspaceRoot(target, root) {
  try {
    const [entry, base] = await Promise.all([lstat(target, { bigint: true }), lstat(root, { bigint: true })])
    if (entry.ino === 0n || base.ino === 0n) return resolve(target).toLowerCase() === resolve(root).toLowerCase()
    return entry.dev === base.dev && entry.ino === base.ino
  } catch {
    return resolve(target) === resolve(root)
  }
}
