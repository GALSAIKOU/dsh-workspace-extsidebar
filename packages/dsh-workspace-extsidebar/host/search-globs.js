/**
 * ripgrep glob shaping shared by the content search, the workspace replace
 * and the name search: the hard skip list (VCS metadata + dependency trees)
 * is always applied last so it can never be re-admitted by an include glob.
 */

/** Directories that never contribute hits. */
export const SEARCH_SKIP_DIRS = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
export const SEARCH_SKIP_DIR_SET = new Set(SEARCH_SKIP_DIRS)
/** Dependency trees that are skipped unconditionally, like the VCS dirs. */
export const SEARCH_HARD_SKIP_NAMES = [...SEARCH_SKIP_DIRS, 'node_modules']
export const SEARCH_MAX_GLOBS = 24

/**
 * A bare word is a name fragment (`util` -> `*util*`); anything with a
 * separator or a glob metacharacter is taken as written.
 */
function shapeGlob(text) {
  return /^[*?.]/.test(text) || text.includes('/') || text.includes('*') ? text : `*${text}*`
}

/**
 * Turn the client's include / exclude text into ordered rules.
 * Each non-empty line is a glob (`*.ts`, `src/**`, `!test`). Include lines
 * become positive rules (a leading `!` flips them to negative); every
 * exclude line becomes negative. Lines naming a VCS directory are refused
 * as include globs. At most SEARCH_MAX_GLOBS rules are kept.
 */
export function searchGlobRules(include, exclude, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const excludeVcs = opts.excludeVcs !== false
  const rules = []
  const push = (glob, negate) => {
    const text = glob.trim()
    if (text === '' || rules.length >= SEARCH_MAX_GLOBS) return
    rules.push({ glob: shapeGlob(text), negate })
  }
  for (const line of String(include ?? '').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    // Discovery for a content search still boots the VCS filters: an include
    // glob must never re-admit one of them — unless the user switched the VCS
    // exclusion off, in which case an explicit include glob is welcome.
    if (excludeVcs && SEARCH_SKIP_DIR_SET.has(text.replace(/^!/, '').replace(/\/.*$/, ''))) continue
    if (text.startsWith('!')) push(text.slice(1), true)
    else push(text, false)
  }
  for (const line of String(exclude ?? '').split('\n')) {
    const text = line.trim()
    if (text === '') continue
    push(text.startsWith('!') ? text.slice(1) : text, true)
  }
  return rules
}

/**
 * Turn the client's include / exclude text into rg arguments.
 * Include globs become positive constraints, exclude globs become negations,
 * and the hard skip list is always applied last so VCS metadata and
 * node_modules can never re-enter.
 */
export function searchGlobArgs(include, exclude, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const excludeVcs = opts.excludeVcs !== false
  const excludeNodeModules = opts.excludeNodeModules !== false
  const args = searchGlobRules(include, exclude, opts).map((rule) => `--glob=${rule.negate ? '!' : ''}${rule.glob}`)
  // The hard skip list is appended LAST and as plain negations, so it always
  // wins over any include glob the user typed. (A later positive glob would
  // otherwise re-include a skipped tree, which is what let node_modules back
  // into the results.) Each entry is now a user switch: the default keeps the
  // historical behaviour, opting out drops that negation from the list.
  if (excludeVcs) {
    for (const name of SEARCH_SKIP_DIRS) args.push(`--glob=!${name}`)
  }
  if (excludeNodeModules) args.push('--glob=!node_modules')
  return args
}

/* ------------------------------------------------------------------ *
 * Path filter for results ripgrep does not list (directories)         *
 * ------------------------------------------------------------------ */

/** Convert one glob body (no anchor slash) into a regex source string. */
function globSource(pattern) {
  let out = ''
  let at = 0
  const end = pattern.length
  while (at < end) {
    const ch = pattern[at]
    if (ch === '\\') {
      out += at + 1 < end ? pattern[at + 1].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&') : '\\\\'
      at += 2
      continue
    }
    if (ch === '*') {
      let next = at
      while (next < end && pattern[next] === '*') next += 1
      const stars = next - at
      if (stars >= 2) {
        // `**/` spans zero or more whole directories; a trailing `**` (or a
        // bare `**` run) matches everything including separators.
        if (pattern[next] === '/') {
          out += '(?:[^/]+/)*'
          at = next + 1
        } else {
          out += '.*'
          at = next
        }
      } else {
        out += '[^/]*'
        at = next
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      at += 1
      continue
    }
    if (ch === '[') {
      let next = at + 1
      if (pattern[next] === '!' || pattern[next] === '^') next += 1
      if (pattern[next] === ']') next += 1
      while (next < end && pattern[next] !== ']') {
        next += pattern[next] === '\\' && next + 1 < end ? 2 : 1
      }
      if (next >= end) {
        out += '\\['
        at += 1
        continue
      }
      let body = pattern.slice(at + 1, next)
      let negate = false
      if (body[0] === '!' || body[0] === '^') {
        negate = true
        body = body.slice(1)
      }
      out += `[${negate ? '^' : ''}${body}]`
      at = next + 1
      continue
    }
    if (ch === '{') {
      let depth = 0
      let next = at
      let close = -1
      while (next < end) {
        if (pattern[next] === '{') depth += 1
        else if (pattern[next] === '}') {
          depth -= 1
          if (depth === 0) {
            close = next
            break
          }
        }
        next += 1
      }
      if (close !== -1) {
        const body = pattern.slice(at + 1, close)
        const parts = body.split(',')
        if (parts.length > 1) {
          out += `(?:${parts.map((part) => globSource(part)).join('|')})`
          at = close + 1
          continue
        }
      }
      out += '\\{'
      at += 1
      continue
    }
    out += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    at += 1
  }
  return out
}

/** Compile one shaped glob into the matcher used for directory results. */
function compileGlob(pattern) {
  let body = pattern
  let dirOnly = false
  if (body.endsWith('/')) {
    dirOnly = true
    body = body.slice(0, -1)
  }
  const anchored = body.startsWith('/')
  if (anchored) body = body.slice(1)
  // No slash means "basename at any depth", exactly like .gitignore.
  const basenameOnly = !anchored && !body.includes('/')
  return { regex: new RegExp(`^${globSource(body)}$`), basenameOnly, dirOnly }
}

/**
 * A path-level view of the same include / exclude rules, mirroring ripgrep's
 * gitignore-style glob semantics closely enough to filter the directory
 * entries the name search adds itself (ripgrep only lists files). Files in
 * the name search are filtered by ripgrep through searchGlobArgs; this exists
 * for directories (and for the directory walk's pruning).
 */
export function searchPathFilter(include, exclude, options) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const excludeVcs = opts.excludeVcs !== false
  const excludeNodeModules = opts.excludeNodeModules !== false
  const rules = searchGlobRules(include, exclude, opts).map((rule) => ({
    ...compileGlob(rule.glob),
    negate: rule.negate,
  }))
  const hasPositive = rules.some((rule) => !rule.negate)
  const hardSkip = new Set([
    ...(excludeVcs ? SEARCH_SKIP_DIRS : []),
    ...(excludeNodeModules ? ['node_modules'] : []),
  ])
  const hardSkipped = (target) => target.split('/').some((part) => hardSkip.has(part))
  const matches = (rule, target, isDir) => {
    if (rule.dirOnly && !isDir) return false
    if (rule.basenameOnly) return rule.regex.test(target.slice(target.lastIndexOf('/') + 1))
    return rule.regex.test(target)
  }
  const allows = (target, isDir) => {
    if (hardSkipped(target)) return false
    // A positive include glob switches ripgrep to whitelist mode: paths that
    // match nothing are dropped.
    let allowed = !hasPositive
    for (const rule of rules) {
      if (matches(rule, target, isDir === true)) allowed = !rule.negate
    }
    return allowed
  }
  // Whether a NEGATIVE rule hits this path, ignoring the whitelist default.
  // A whitelist never prunes a directory subtree (an include like
  // `**/host/**` needs the walk to descend through ancestors that match
  // nothing themselves).
  const blocked = (target, isDir) => {
    if (hardSkipped(target)) return true
    let allowed = true
    for (const rule of rules) {
      if (matches(rule, target, isDir === true)) allowed = !rule.negate
    }
    return !allowed
  }
  // An include whitelist (`**/host/**`) does not match the directory path
  // itself yet admits its files; probing a child path tells the two apart.
  const probe = (dir) => `${dir}/__wsr_glob_probe__`
  const dirVisible = (dir) => {
    if (hardSkipped(dir)) return false
    if (allows(dir, true)) return true
    return allows(probe(dir), false)
  }
  const prunesDir = (dir) => blocked(dir, true)
  return { allows, dirVisible, prunesDir }
}
