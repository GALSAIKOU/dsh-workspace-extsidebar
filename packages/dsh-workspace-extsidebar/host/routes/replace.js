/**
 * Workspace-wide search & replace: `POST /workspace-region/fs/replace`
 * (feedback #5, content mode only). Registered under the fs prefix because it
 * shares the fence, containment and atomic write; it streams per-file NDJSON
 * instead of one JSON body.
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
import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { containedPath, atomicWrite, crlfOf, restoreCrlf, workspaceRootOf } from '../workspace.js'
import { resolveRipgrep } from '../ripgrep.js'
import { searchGlobArgs } from '../search-globs.js'
import { FsError, ndjsonStream, readJsonBody, writeJson } from '../wire.js'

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

export async function handleReplace(req, res, ctx, fence) {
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
  // Same switches as content search. Binary files stay excluded from REPLACE
  // candidates regardless of the binary switch: the NUL guard below is a
  // write-safety rule, not a visibility filter.
  const excludeVcs = body.excludeVcs !== false
  const excludeNodeModules = body.excludeNodeModules !== false
  const followSymlinks = body.followSymlinks === true
  const respectDotIgnore = body.dotIgnore !== false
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
    ...(respectDotIgnore ? [] : ['--no-ignore-dot']),
    ...(followSymlinks ? ['--follow'] : []),
    ...searchGlobArgs(
      typeof body.include === 'string' ? body.include : '',
      typeof body.exclude === 'string' ? body.exclude : '',
      { excludeVcs, excludeNodeModules },
    ),
  ]
  if (wholeWord) rgArgs.push('--word-regexp')
  if (!useRegex) rgArgs.push('--fixed-strings')
  rgArgs.push('--', query)
  const write = ndjsonStream(res)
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
          const crlf = crlfOf(rawText)
          const normalized = crlf ? rawText.replace(/\r\n/g, '\n') : rawText
          const outcome = replaceInText(normalized, {
            query,
            replacement,
            caseSensitive,
            wholeWord,
            useRegex,
          })
          if (outcome === null) return
          const outText = restoreCrlf(outcome.text, crlf)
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
