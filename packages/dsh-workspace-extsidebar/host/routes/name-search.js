/**
 * Workspace name search (streamed): `GET /workspace-region/res/names`.
 *
 * The fourth column used to delegate name search to the host's
 * `workspaceFiles.search`, which caps results at 512 and the scanned
 * file set at 100000, and never returns empty directories. This
 * route owns the whole walk instead: ripgrep supplies the exact
 * ignore/hidden semantics for FILES (the same rules the host search
 * used), and a breadth-first directory walk adds matching
 * directories - including empty ones - in append-only batches.
 *
 * No total cap and no deadline: the scan runs to completion. The
 * only stop condition is the client disappearing (response closed).
 */
import { spawn } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { SEARCH_SKIP_DIR_SET, SEARCH_SKIP_DIRS, searchGlobArgs, searchPathFilter } from '../search-globs.js'
import { resolveRipgrep } from '../ripgrep.js'
import { resolveSearchDir, workspaceRootOf } from '../workspace.js'
import { createNdjsonWriter, FsError, writeJson } from '../wire.js'

const NAME_BATCH_SIZE = 256
const NAME_FLUSH_MS = 120

/**
 * Match a NAME query against basenames (whole relative paths when the query
 * contains a path separator). Honors the search bar's case / regex toggles —
 * the same options the content search forwards to ripgrep. An invalid regex
 * throws; the handler turns that into an `error` frame instead of a 500.
 * Literal queries normalize Windows `\` separators to `/` so a pasted relative
 * path matches the `/`-joined workspace paths.
 */
function nameMatcher(query, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const scope = typeof opts.scope === 'string' ? opts.scope : ''
  const variantsOf = (target, byPath) => {
    const base = target.slice(target.lastIndexOf('/') + 1)
    if (!byPath) return [base]
    if (scope !== '' && target.startsWith(`${scope}/`)) return [target.slice(scope.length + 1), target]
    return [target]
  }
  if (opts.regex === true) {
    const byPath = query.includes('/')
    const re = new RegExp(query, opts.caseSensitive === true ? '' : 'i')
    return (target) => variantsOf(target, byPath).some((subject) => re.test(subject))
  }
  const literal = query.replace(/\\/g, '/')
  const byPath = literal.includes('/')
  const needle = opts.caseSensitive === true ? literal : literal.toLowerCase()
  return (target) => {
    return variantsOf(target, byPath).some((subject) => {
      const text = opts.caseSensitive === true ? subject : subject.toLowerCase()
      return text.includes(needle)
    })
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
      ...(options.follow ? ['--follow'] : []),
      ...(options.dotIgnore === false ? ['--no-ignore-dot'] : []),
      // VCS metadata is skipped by default, even with `--hidden --no-ignore`
      // (the pruning pass uses both). The caller can opt out through the
      // excludeVcs / excludeNodeModules switches; the visible pass feeds the
      // resulting searchGlobArgs in, the pruning pass builds its own list.
      ...(options.globArgs ?? SEARCH_SKIP_DIRS.map((name) => `--glob=!${name}`)),
      // Scoped listing: a relative path argument makes ripgrep emit
      // workspace-relative paths while walking only the chosen subtree.
      ...(options.scope ? ['--', options.scope] : []),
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
    let pausedForDrain = false
    const deliver = (raw) => {
      const target = raw.replace(/\\/g, '/').replace(/^\.\//, '')
      if (target !== '') onPath(target)
    }
    const processPending = () => {
      if (settled || pausedForDrain) return
      let at
      while ((at = pending.indexOf('\0')) !== -1) {
        const raw = pending.slice(0, at)
        pending = pending.slice(at + 1)
        deliver(raw)
        if (control !== undefined && typeof control.stopped === 'function' && control.stopped()) return
        if (control !== undefined && typeof control.isBlocked === 'function' && control.isBlocked()) {
          pausedForDrain = true
          child.stdout.pause()
          if (typeof control.whenWritable === 'function') {
            control.whenWritable(() => {
              pausedForDrain = false
              if (settled) return
              if (typeof control.stopped === 'function' && control.stopped()) return
              processPending()
              if (!settled && !pausedForDrain) child.stdout.resume()
            })
          }
          return
        }
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (control !== undefined && typeof control.stopped === 'function' && control.stopped()) return
      pending += chunk
      if (pausedForDrain) return
      processPending()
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
      const stopped = control !== undefined && typeof control.stopped === 'function' && control.stopped()
      // rg terminates every record with NUL, but flush a final fragment
      // defensively so a provider that omits the last terminator still
      // reports its final path.
      if (pending !== '' && !stopped) {
        for (const raw of pending.split('\0')) {
          if (raw !== '') deliver(raw)
        }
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
export async function handleNameSearch(req, res, ctx, url) {
  const sessionId = url.searchParams.get('sessionId')
  const query = (url.searchParams.get('q') ?? '').trim()
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  if (query === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'q is required' } })
    return
  }
  const includeHidden = url.searchParams.get('hidden') === '1'
  const respectGitignore = url.searchParams.get('gitignore') === '1'
  // Hidden defaults exposed as switches. Every absent param keeps the
  // historical behaviour: VCS + node_modules skipped, symlinks not followed,
  // dot-ignore files respected. Binary content plays no role in NAME search
  // (only file names are listed), so that switch is accepted but inert here.
  const excludeVcs = url.searchParams.get('excludeVcs') !== '0'
  const excludeNodeModules = url.searchParams.get('excludeNodeModules') !== '0'
  const followSymlinks = url.searchParams.get('followSymlinks') === '1'
  const respectDotIgnore = url.searchParams.get('dotIgnore') !== '0'
  const hardSkipOptions = { excludeVcs, excludeNodeModules }
  // The same include / exclude globs the content search forwards to ripgrep.
  // Files are filtered by ripgrep itself; the directory entries this route
  // adds on its own are filtered by the path-level twin of those rules.
  const include = url.searchParams.get('include') ?? ''
  const exclude = url.searchParams.get('exclude') ?? ''
  const pathFilter = searchPathFilter(include, exclude, hardSkipOptions)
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
  let scope
  try {
    scope = await resolveSearchDir(root, url.searchParams.get('dir') ?? '')
  } catch (error) {
    const status = error instanceof FsError ? error.status : 500
    writeJson(res, status, {
      ok: false,
      error: { code: error instanceof FsError ? error.code : 'bad-request', message: error instanceof Error ? error.message : String(error) },
    })
    return
  }
  const scopeRel = scope.rel
  const scopePrefix = scopeRel === '' ? '' : `${scopeRel}/`
  const inScopeDir = (dir) => scopeRel === '' || dir.startsWith(scopePrefix)
  const executable = await resolveRipgrep()
  const writer = createNdjsonWriter(res)
  if (executable === undefined) {
    writer.write({ type: 'error', code: 'rg-unavailable', message: 'packaged ripgrep is not available in this build' })
    res.end()
    return
  }

  const matchesQuery = (() => {
    try {
      return nameMatcher(query, {
        caseSensitive: url.searchParams.get('case') === '1',
        regex: url.searchParams.get('regex') === '1',
        scope: scopeRel,
      })
    } catch (error) {
      // An invalid regex is a user input problem, not a server error: report
      // it as a frame so the client shows it in the search error state.
      writer.write({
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
  let blocked = false
  let blockedPromise = null
  const drainWaiters = []
  const children = new Set()

  const releaseDrainWaiters = () => {
    if (drainWaiters.length === 0) return
    const pending = drainWaiters.splice(0)
    for (const resume of pending) resume()
  }
  const write = (payload) => {
    if (finished || blocked) return false
    const ok = writer.write(payload)
    if (!ok) {
      blocked = true
      const wait = writer.waitForDrain().then((writable) => {
        if (blockedPromise !== wait) return
        blocked = false
        blockedPromise = null
        if (writable) releaseDrainWaiters()
        else stop()
      })
      blockedPromise = wait
    }
    return ok
  }
  /** Pause the BFS walk while the socket buffer is full. */
  const waitUntilWritable = async () => {
    while (blocked && blockedPromise !== null && !finished && !stopped) {
      await blockedPromise
    }
  }
  const flush = () => {
    if (batch.length === 0 || blocked) return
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
    if (batch.length > 0) {
      const payloadBatch = batch
      batch = []
      writer.write({ type: 'batch', matches: payloadBatch })
    }
    if (payload !== undefined) writer.write(payload)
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
    stopped: () => stopped || finished || res.writableEnded || res.destroyed || !writer.writable(),
    isBlocked: () => blocked,
    whenWritable: (resume) => {
      if (!blocked) {
        queueMicrotask(resume)
        return
      }
      drainWaiters.push(resume)
    },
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
      // Scoped search covers what is UNDER the chosen folder, not the folder
      // itself or its ancestors.
      if (inScopeDir(dir) && pathFilter.dirVisible(dir) && matchesQuery(dir)) pushMatch({ path: dir, type: 'directory' })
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
        {
          hidden: true,
          ignore: false,
          globArgs: searchGlobArgs('', '', hardSkipOptions),
          follow: followSymlinks,
          dotIgnore: respectDotIgnore,
          scope: scopeRel,
        },
        (target) => addPathAncestors(target, allAncestors),
        control,
      ).catch(() => ({ code: -1, stderr: '' }))
    : Promise.resolve({ code: 0, stderr: '' })

  let visibleResult
  try {
    visibleResult = await spawnRgList(
      executable,
      root,
      {
        hidden: includeHidden,
        ignore: respectGitignore,
        globArgs: searchGlobArgs(include, exclude, hardSkipOptions),
        follow: followSymlinks,
        dotIgnore: respectDotIgnore,
        scope: scopeRel,
      },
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
  // Symlink following is opt-in. If allowed, resolve each followed link's
  // realpath and keep a visited set so a link cycle cannot spin the walk
  // forever (ripgrep does the same internally for its own file listing).
  const followedRealpaths = new Set()
  if (followSymlinks) {
    try {
      followedRealpaths.add(await realpath(rootAbs))
    } catch {
      /* root already passed stat; a failed realpath just means no seed */
    }
  }
  const queue = [scopeRel]
  for (let head = 0; head < queue.length; head += 1) {
    if (control.stopped()) return
    await waitUntilWritable()
    if (control.stopped()) return
    const rel = queue[head]
    const dirAbs = rel === '' ? rootAbs : join(rootAbs, ...rel.split('/'))
    let entries
    try {
      entries = await readdir(dirAbs, { withFileTypes: true })
    } catch {
      // An unreadable directory contributes no entries; the rest of the
      // workspace still searches (permission holes are not fatal).
      continue
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      if (control.stopped()) return
      await waitUntilWritable()
      if (control.stopped()) return
      const name = entry.name
      let isDir = entry.isDirectory()
      if (!isDir && followSymlinks && entry.isSymbolicLink()) {
        const childAbs = join(dirAbs, name)
        try {
          isDir = (await stat(childAbs)).isDirectory()
        } catch {
          isDir = false
        }
        if (isDir) {
          try {
            const rp = await realpath(childAbs)
            if (followedRealpaths.has(rp)) isDir = false
            else followedRealpaths.add(rp)
          } catch {
            isDir = false
          }
        }
      }
      if (!isDir) continue
      if (!includeHidden && name.startsWith('.')) continue
      if (excludeVcs && SEARCH_SKIP_DIR_SET.has(name)) continue
      const child = rel === '' ? name : `${rel}/${name}`
      if (ignoredOnly.has(child)) continue
      // Hard-skipped names (VCS dirs, node_modules) and directories an
      // exclude glob names are never descended into; the hard-skip set is
      // now built from the two switches (see searchPathFilter).
      if (pathFilter.prunesDir(child)) continue
      queue.push(child)
      if (pathFilter.dirVisible(child) && matchesQuery(child)) pushMatch({ path: child, type: 'directory' })
    }
  }

  const partial =
    visibleResult.code === 2 ||
    (needsAll && (allResult.code === 2 || allResult.code < 0))
  finish({ type: 'done', total: sent, partial, truncated: false })
}
