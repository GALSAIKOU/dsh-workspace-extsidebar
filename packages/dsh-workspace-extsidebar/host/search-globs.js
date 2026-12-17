/**
 * ripgrep glob shaping shared by the content search and the workspace
 * replace: the hard skip list (VCS metadata + dependency trees) is always
 * applied last so it can never be re-admitted by an include glob.
 */

/** Directories that never contribute content hits. */
export const SEARCH_SKIP_DIRS = ['.git', '.svn', '.hg', '.bzr', '.jj', '.sl']
export const SEARCH_SKIP_DIR_SET = new Set(SEARCH_SKIP_DIRS)
export const SEARCH_MAX_GLOBS = 24

/**
 * Turn the client's include / exclude text into rg arguments.
 * Each non-empty line is a glob (`*.ts`, `src/**`, `!test`); a plain word is
 * treated as a name glob (`*word*`). Include globs become positive
 * constraints, exclude globs become negations, and the hard skip list is
 * always applied last so VCS metadata can never re-enter.
 */
export function searchGlobArgs(include, exclude) {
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
