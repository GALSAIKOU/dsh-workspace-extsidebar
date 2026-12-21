/**
 * TortoiseSVN / TortoiseGit (Windows shell clients).
 *
 * The plugin does not re-implement a VCS UI: when the workspace is a
 * working copy AND the matching Tortoise client is installed, the
 * context menus may open its native dialogs. Only a fixed `/command`
 * allowlist and a workspace-contained path ever reach the executable.
 */
import { spawn } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gitRun, svnInfoHuman, svnRun } from './git.js'
import { externalTargetOf } from './res.js'
import { containedPath, pathExists, workspaceRootOf } from '../workspace.js'
import { FsError, readJsonBody, respondError, writeJson } from '../wire.js'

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
    return await svnInfoHuman(dir, [/^Working Copy Root Path:\s*(.+)$/m])
  } catch (_noSvn) {
    return ''
  }
}

/** True when `dir/.git` is a real repository/worktree marker. */
async function isGitWorkTree(dir) {
  const gitPath = join(dir, '.git')
  try {
    const marker = await stat(gitPath)
    if (marker.isDirectory()) {
      const head = await stat(join(gitPath, 'HEAD'))
      return head.isFile()
    }
    if (!marker.isFile()) return false
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(gitPath, 'utf8'))
    if (match === null) return false
    const head = await stat(join(resolve(dir, match[1]), 'HEAD'))
    return head.isFile()
  } catch {
    return false
  }
}

/** True when `dir/.svn` holds a working copy index (SVN 1.7+ `wc.db`). */
async function isSvnWorkingCopy(dir) {
  try {
    const db = await stat(join(dir, '.svn', 'wc.db'))
    return db.isFile() && db.size > 0
  } catch {
    return false
  }
}

/**
 * The VCS containing `targetDir`: walk from the target up to the workspace
 * root and let the NEAREST real `.git` / `.svn` working copy win. This is
 * what makes an independent repository in a subdirectory work even when the
 * workspace root has no marker (or belongs to another VCS). A repo above the
 * workspace is the fallback, because the workspace itself may be a
 * subdirectory of it.
 *
 * Markers are validated (Git `HEAD`, SVN `wc.db`) so an empty placeholder
 * `.git` / `.svn` directory is skipped exactly like Tortoise itself skips it;
 * otherwise the menu would advertise a nested repo Tortoise cannot open.
 */
async function nearestVcs(targetDir, workspaceRoot) {
  const bounded = typeof workspaceRoot === 'string' && workspaceRoot !== ''
  const rootAbs = bounded ? resolve(workspaceRoot) : null
  let dir = resolve(targetDir)
  if (bounded) {
    const rel = relative(rootAbs, dir)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) dir = rootAbs
  }
  while (true) {
    if (await isGitWorkTree(dir)) return { vcs: 'git', root: dir }
    if (await isSvnWorkingCopy(dir)) return { vcs: 'svn', root: dir }
    if (bounded && dir === rootAbs) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (!bounded) {
    // An external tab has no workspace boundary: walk reached the drive root.
    try {
      const top = (await gitRun(resolve(targetDir), ['rev-parse', '--show-toplevel'])).trim()
      if (top !== '') return { vcs: 'git', root: top }
    } catch (_noGit) {
      /* not a git repository (or git is unavailable) */
    }
    const svnRoot = await svnRootOf(resolve(targetDir))
    if (svnRoot !== '') return { vcs: 'svn', root: svnRoot }
    return { vcs: 'none', root: resolve(targetDir) }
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
      const token = typeof body.token === 'string' ? body.token : ''
      if (token !== '') {
        // An external full-path tab names its exact file through the host's
        // opaque open handle; its repository is resolved from that file.
        const abs = externalTargetOf(token)
        const found = await nearestVcs(dirname(abs), null)
        return { vcs: found.vcs, root: found.root }
      }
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
      const token = typeof body.token === 'string' ? body.token : ''
      let targetAbs
      let displayPath
      if (token !== '') {
        // A full-path external tab: the token is the only gate and names one
        // concrete file that /res/open already resolved and stat'ed.
        targetAbs = externalTargetOf(token)
        displayPath = targetAbs
      } else {
        const root = await workspaceRootOf(ctx, body.sessionId)
        const target = containedPath(root, body.path ?? '')
        targetAbs = target.abs
        displayPath = target.rel.split(sep).join('/')
      }
      let exists = false
      try {
        exists = await pathExists(targetAbs)
      } catch {
        exists = false
      }
      if (!exists) throw new FsError('not-found', `"${displayPath}" does not exist`, 404)
      try {
        const child = spawn(executable, [`/command:${command}`, `/path:${targetAbs}`, '/closeonend:0'], {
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
      return { tool, command, path: displayPath }
    },
  }
}

export async function handleVcs(req, res, ctx, fence) {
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
    respondError(res, error, 'vcs-error')
  }
}
