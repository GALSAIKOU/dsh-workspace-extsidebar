/**
 * Pure VCS text parsing, kept separate from the host plugin so it can be
 * exercised without a DSH runtime.
 *
 * Only SVN needs parsing today: `git status --porcelain=v1 -z` is already a
 * machine format. Keeping this here makes the seven-column status format and
 * its `xy` mapping testable (and documents why the path starts at column 8).
 */

/** SVN status letters worth showing (I = ignored, X = external are not). */
export const SVN_VISIBLE_STATUS = new Set(['M', 'A', 'D', 'R', 'C', '!', '~', '?'])

/**
 * Parse `svn status` output into the client's `{ path, xy, vcs }` entries.
 *
 * The output has seven fixed status columns, then one separator space, then
 * the path: `"M       src/app.py"`. Column 1 is the item status and column 2
 * the property status; a property-only change has a space in column 1, so the
 * first non-space of the two is the meaningful letter. Everything after the
 * separator is taken verbatim, which is what keeps paths with spaces intact.
 *
 * Unversioned (`?`), missing (`!`), obstructed (`~`), added, deleted, replaced,
 * and conflicted entries are included; ignored (`I`) and external (`X`) ones
 * are not changes to show in this column.
 */
export function parseSvnStatus(raw) {
  const entries = []
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    if (line === '' || line.length < 9) continue
    const flags = line.slice(0, 7)
    const item =
      flags[0] !== ' ' ? flags[0] : flags[1] !== ' ' ? flags[1] : ''
    if (item === '' || !SVN_VISIBLE_STATUS.has(item)) continue
    const target = line.slice(8)
    if (target === '') continue
    entries.push({
      path: target.split('\\').join('/'),
      // The client's `xy` model uses X for the index. SVN has no staging, so
      // every entry is reported as unstaged (a leading space).
      xy: ` ${item}`,
      vcs: 'svn',
    })
  }
  return entries
}