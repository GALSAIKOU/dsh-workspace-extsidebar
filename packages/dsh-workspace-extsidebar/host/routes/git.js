/**
 * Git read/write routes (B4): the system git binary, per request, no library.
 * `POST /workspace-region/git/<method>` dispatches to `gitHandlers`; status
 * falls back to SVN for working copies (`svnStatusOf`), parsed by the pure
 * `parseSvnStatus` helper in the package-root vcs.js. `gitRun`/`svnRun` are
 * exported — the Tortoise launcher route reuses them.
 */
import { execFileSync, spawn } from 'node:child_process'
import { parseSvnStatus } from '../../vcs.js'
import { containedPath, workspaceRootOf } from '../workspace.js'
import { FsError, readJsonBody, respondError, writeJson } from '../wire.js'

/** Run git in `cwd` and resolve its stdout; a non-zero exit is a git-error. */
export function gitRun(cwd, args) {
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

const svnUtf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const svnUtf8Loose = new TextDecoder('utf-8', { ignoreBOM: true })

/** Windows ANSI code page -> WHATWG TextDecoder label (ACP used by svn.exe). */
const SVN_WINDOWS_ENCODINGS = new Map([
  [874, 'windows-874'],
  [932, 'shift_jis'],
  [936, 'gb18030'],
  [949, 'euc-kr'],
  [950, 'big5'],
  [1250, 'windows-1250'],
  [1251, 'windows-1251'],
  [1252, 'windows-1252'],
  [1253, 'windows-1253'],
  [1254, 'windows-1254'],
  [1255, 'windows-1255'],
  [1256, 'windows-1256'],
  [1257, 'windows-1257'],
  [1258, 'windows-1258'],
  [54936, 'gb18030'],
  [65001, 'utf-8'],
])

let svnWindowsEncodingCache

/** Resolve the system ANSI code page once; falls back to the UI locale. */
function svnWindowsEncoding() {
  if (svnWindowsEncodingCache !== undefined) return svnWindowsEncodingCache
  svnWindowsEncodingCache = null
  try {
    const raw = execFileSync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const match = /ACP\s+REG_SZ\s+(\d+)/i.exec(raw)
    if (match !== null) {
      svnWindowsEncodingCache = SVN_WINDOWS_ENCODINGS.get(Number(match[1])) ?? null
    }
  } catch (_registryUnavailable) {
    /* fall through to the locale heuristic */
  }
  if (svnWindowsEncodingCache === null) {
    const locale = (Intl.DateTimeFormat().resolvedOptions().locale || '').toLowerCase()
    if (/(?:^|[-_])(tw|hk|mo)(?:[-_]|$)/.test(locale)) svnWindowsEncodingCache = 'big5'
    else if (/^zh(?:[-_]|$)/.test(locale)) svnWindowsEncodingCache = 'gb18030'
    else if (/^ja(?:[-_]|$)/.test(locale)) svnWindowsEncodingCache = 'shift_jis'
    else if (/^ko(?:[-_]|$)/.test(locale)) svnWindowsEncodingCache = 'euc-kr'
    else svnWindowsEncodingCache = 'windows-1252'
  }
  return svnWindowsEncodingCache
}

function decodeSvnLine(line, fallback) {
  try {
    return svnUtf8Strict.decode(line)
  } catch (_invalidUtf8) {
    return fallback.decode(line)
  }
}

/**
 * Decode svn stdout/stderr. On Windows the CLI converts human-readable
 * output (status paths, diff header paths, errors) to the system ANSI code
 * page while keeping UTF-8 XML and raw file content, so a diff can mix both.
 * Valid UTF-8 is taken as-is; otherwise each line is decoded as UTF-8 when
 * possible and via the system ANSI code page otherwise. This recovers
 * Chinese (GBK/GB18030) paths without corrupting UTF-8 file content in diffs.
 */
export function decodeSvnOutput(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? '')
  try {
    return svnUtf8Strict.decode(buffer)
  } catch (_invalidUtf8) {
    if (process.platform !== 'win32') return svnUtf8Loose.decode(buffer)
    let fallback
    try {
      fallback = new TextDecoder(svnWindowsEncoding(), { ignoreBOM: true })
    } catch (_unsupportedEncoding) {
      return svnUtf8Loose.decode(buffer)
    }
    const lines = []
    let start = 0
    for (let index = 0; index < buffer.length; index += 1) {
      if (buffer[index] !== 0x0a) continue
      lines.push(decodeSvnLine(buffer.subarray(start, index + 1), fallback))
      start = index + 1
    }
    if (start < buffer.length) lines.push(decodeSvnLine(buffer.subarray(start), fallback))
    return lines.join('')
  }
}

/**
 * Run svn in `cwd` and resolve stdout; non-zero is an svn-error.
 * `--non-interactive` is mandatory: an unauthenticated checkout must fail
 * immediately instead of blocking a request on a password prompt.
 * Output goes through `decodeSvnOutput` (Windows ANSI paths vs UTF-8).
 */
export function svnRun(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('svn', ['--non-interactive', ...args], { cwd, windowsHide: true })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    child.on('error', (error) => reject(new FsError('svn-error', `cannot run svn: ${error.message}`)))
    child.on('close', (code) => {
      if (code === 0) resolve(decodeSvnOutput(Buffer.concat(out)))
      else reject(new FsError('svn-error', decodeSvnOutput(Buffer.concat(err)).trim() || `svn exited ${String(code)}`))
    })
  })
}

/**
 * Read one SVN working copy's status. `svn info` is the definitive "is this a
 * working copy at or above cwd?" probe; it fails (non-zero) outside a
 * checkout. The status text is parsed by the pure `parseSvnStatus` helper.
 * `--show-item` requires SVN 1.9+, which is the documented minimum.
 */
async function svnStatusOf(root) {
  let relativeUrl = ''
  try {
    relativeUrl = (await svnRun(root, ['info', '--show-item', 'relative-url'])).trim()
  } catch (error) {
    if (error instanceof FsError && /cannot run svn/i.test(error.message)) throw error
    throw new FsError('not-svn', error instanceof Error ? error.message : String(error))
  }
  const raw = await svnRun(root, ['status', '--ignore-externals'])
  return { relativeUrl, entries: parseSvnStatus(raw) }
}

/** Parse `git status --porcelain=v1 -z --branch` (NUL-framed, locale-free). */
export function parseStatus(raw, root) {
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
      // An unborn branch (no commits yet) reports "No commits yet on <name>";
      // the generic matcher would take the first word ("No") as the branch.
      const unbornMatch = /^No commits yet on (.+)$/.exec(line)
      const branchMatch = /^([^\s.]+)/.exec(line)
      branch = unbornMatch !== null ? unbornMatch[1].trim() : branchMatch === null ? undefined : branchMatch[1]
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
      const limit = Math.max(1, Math.floor(Number(body.limit)) || 50)
      const offset = Math.max(0, Math.floor(Number(body.offset)) || 0)
      // Ask for one extra commit to detect whether older history exists; the
      // caller pages through everything with offset/limit instead of a total
      // cap (history stays reachable no matter how many commits exist).
      const raw = await gitRun(root, [
        'log',
        '--pretty=format:%H%x1f%h%x1f%an%x1f%ai%x1f%s',
        `--skip=${offset}`,
        '-n',
        String(limit + 1),
      ])
      const lines = raw.split('\n').filter(Boolean)
      const hasMore = lines.length > limit
      const entries = lines.slice(0, limit).map((line) => {
        const [hashFull, hash, author, date, subject] = line.split('\x1f')
        return { hashFull, hash, author, date, subject }
      })
      return { entries, hasMore, offset, nextOffset: offset + entries.length }
    },
    async show(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      if (typeof body.hash !== 'string' || body.hash === '') throw new FsError('bad-request', 'hash is required')
      const text = await gitRun(root, ['show', '--no-color', '--stat', '--patch', body.hash])
      return { text }
    },
    async graph(body) {
      const root = await workspaceRootOf(ctx, body.sessionId)
      const limit = Math.max(1, Math.floor(Number(body.limit)) || 60)
      const offset = Math.max(0, Math.floor(Number(body.offset)) || 0)
      const countRaw = await gitRun(root, ['rev-list', '--count', '--all'])
      const total = Math.max(0, Number.parseInt(countRaw.trim(), 10) || 0)
      if (total === 0 || offset >= total) {
        return { text: '', hasMore: false, offset, nextOffset: Math.min(total, offset), total }
      }
      const text = await gitRun(root, [
        'log',
        '--graph',
        '--oneline',
        '--decorate',
        '--all',
        `--skip=${offset}`,
        '-n',
        String(limit),
      ])
      const nextOffset = Math.min(total, offset + limit)
      return { text, hasMore: nextOffset < total, offset, nextOffset, total }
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

export async function handleGit(req, res, ctx, fence) {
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
  try {
    const payload = await readJsonBody(req)
    const result = await handler(payload)
    writeJson(res, 200, { ok: true, ...result })
  } catch (error) {
    // The status handler itself maps a definitive "not a repository" to
    // `{isRepo:false}` (and falls back to SVN), so anything reaching this
    // catch is a real fault.
    respondError(res, error, 'git-error')
  }
}
