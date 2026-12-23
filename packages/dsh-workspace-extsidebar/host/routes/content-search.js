/**
 * Workspace content search (streamed): `GET /workspace-region/res/content`.
 *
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
import { spawn } from 'node:child_process'
import { resolveSearchDir, workspaceRootOf } from '../workspace.js'
import { resolveRipgrep } from '../ripgrep.js'
import { searchGlobArgs } from '../search-globs.js'
import { createNdjsonWriter, FsError, writeJson } from '../wire.js'

export async function handleContentSearch(req, res, ctx, url) {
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
  const executable = await resolveRipgrep()
  const writer = createNdjsonWriter(res)
  if (executable === undefined) {
    writer.write({ type: 'error', code: 'rg-unavailable', message: 'packaged ripgrep is not available in this build' })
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
    // Hidden defaults are now explicit switches. All default to the previous
    // behaviour: VCS / node_modules hard-skipped, binary files skipped,
    // symlinks not followed, .ignore / .rgignore respected. `--no-ignore-dot`
    // ripgrep's dot-ignore files (.ignore, .rgignore) independently of
    // `--no-ignore-vcs`, which only covers VCS ignore files.
    ...(url.searchParams.get('dotIgnore') === '0' ? ['--no-ignore-dot'] : []),
    ...(url.searchParams.get('followSymlinks') === '1' ? ['--follow'] : []),
    ...(url.searchParams.get('excludeBinary') === '0' ? ['--text'] : []),
    // NO --max-count / --max-filesize: those caps silently truncated a "find
    // all" search (2000 hits per file, 4 MiB per file). Completion is the
    // contract; ripgrep still skips binary files unless --text is opted in.
    ...searchGlobArgs(url.searchParams.get('include'), url.searchParams.get('exclude'), {
      excludeVcs: url.searchParams.get('excludeVcs') !== '0',
      excludeNodeModules: url.searchParams.get('excludeNodeModules') !== '0',
    }),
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
  // Scoped search: a workspace-relative directory after the pattern keeps
  // ripgrep's output paths workspace-relative (same shape as an unscoped run).
  if (scope.rel !== '') rgArgs.push(scope.rel)
  // ripgrep reads stdin when it is given no path and stdin is not a terminal;
  // `stdio: ['ignore', 'pipe', 'pipe']` both prevents that read (which would
  // hang the search forever) and keeps the output channels pipeable.
  const child = spawn(executable, rgArgs, {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let finished = false
  let backpressured = false
  let stdoutEnded = false
  let closeSeen = false
  let closeCode = null
  let stderr = ''
  let pending = ''
  // No timer and no record budget: the search runs to completion. The only
  // stop condition is the client disappearing (response 'close' below).
  const finish = (payload) => {
    if (finished) return
    finished = true
    if (payload !== undefined) writer.write(payload)
    if (!res.writableEnded) res.end()
  }
  const stop = () => {
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }
  const maybeFinish = () => {
    if (finished) return
    if (!stdoutEnded || !closeSeen || backpressured || pending !== '') return
    if (closeCode !== 0 && closeCode !== 1 && closeCode !== 2) {
      finish({ type: 'error', code: 'rg-failed', message: stderr.trim() || `ripgrep exited ${String(closeCode)}` })
      return
    }
    finish({ type: 'done', code: closeCode ?? 0, partial: closeCode === 2, stderr: stderr.trim().slice(0, 512) })
  }
  const pauseForDrain = () => {
    if (backpressured) return
    backpressured = true
    child.stdout.pause()
    void writer.waitForDrain().then((writable) => {
      if (finished) {
        backpressured = false
        return
      }
      if (!writable) {
        backpressured = false
        finished = true
        stop()
        return
      }
      backpressured = false
      consumePending()
      if (finished) return
      if (!backpressured) child.stdout.resume()
      maybeFinish()
    })
  }
  const emit = (payload) => {
    if (finished) return false
    const ok = writer.write(payload)
    if (!ok) pauseForDrain()
    return ok
  }
  const handleLine = (line) => {
    if (line === '') return
    let record
    try {
      record = JSON.parse(line)
    } catch {
      return
    }
    // Keep only what the UI paints: matches and file boundaries.
    if (record && record.type === 'match') {
      const data = record.data ?? {}
      const target = data.path?.text ?? ''
      emit({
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
      emit({ type: 'begin', path: target.split('\\').join('/') })
    }
  }
  const consumePending = () => {
    if (finished || backpressured) return
    let at
    while ((at = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, at)
      pending = pending.slice(at + 1)
      handleLine(line)
      if (finished || backpressured) return
    }
    if (!backpressured && stdoutEnded && pending !== '') {
      const tail = pending
      pending = ''
      handleLine(tail)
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
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    if (finished) return
    pending += chunk
    if (backpressured) return
    consumePending()
    maybeFinish()
  })
  child.stdout.on('end', () => {
    if (finished) return
    stdoutEnded = true
    consumePending()
    maybeFinish()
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
    closeSeen = true
    closeCode = code
    maybeFinish()
  })
}
