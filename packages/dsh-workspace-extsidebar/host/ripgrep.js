/**
 * Packaged ripgrep (content search).
 *
 * Resolve the ripgrep binary this DSH build ships — exactly the resolution
 * `dsh-util-ripgrep` performs: a `-rg` sidecar for single-file runtimes, else
 * `@vscode/ripgrep`'s path with its ASAR segment unpacked. Resolved lazily once
 * and memoized; a system `rg` is never used, so the search behaves identically
 * on every deployment. Returns undefined when the build ships none.
 */
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, parse as parsePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** The profile directories under a DSH profiles root (best effort). */
async function profileNames(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    return []
  }
}

let rgPathPromise
export function resolveRipgrep() {
  rgPathPromise ??= (async () => {
    const executable = parsePath(process.execPath)
    const sidecar = process.platform === 'win32'
      ? join(executable.dir, `${executable.name}-rg.exe`)
      : `${process.execPath}-rg`
    if ('pkg' in process && existsSync(sidecar)) return sidecar
    const binaryName = process.platform === 'win32' ? 'rg.exe' : 'rg'
    // 1. The platform-specific package this build ships (`@vscode/ripgrep-
    //    <platform>-<arch>`). Its `bin/` subpath is not an exported ESM entry,
    //    so it is resolved through `require.resolve` exactly as
    //    `@vscode/ripgrep` does, from every plausible anchor: this module, the
    //    running executable's directory (the Electron app, packaged or not),
    //    and an explicit environment override.
    const override = process.env.DSH_WORKSPACE_REGION_RG
    if (typeof override === 'string' && override !== '' && existsSync(override)) return override
    const platformPackage = `@vscode/ripgrep-${process.platform}-${process.arch}`
    const specifier = `${platformPackage}/bin/${binaryName}`
    // This module lives one level under the package root; the anchor below
    // keeps pointing at the package entry, exactly as the pre-split
    // index.js did.
    const appDir = join(dirname(fileURLToPath(import.meta.url)), '..')
    const anchors = [
      import.meta.url,
      pathToFileURL(join(dirname(process.execPath), 'index.js')).href,
      pathToFileURL(join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'index.js')).href,
      pathToFileURL(join(dirname(process.execPath), 'resources', 'app.asar.unpacked', 'dsh', 'index.js')).href,
      pathToFileURL(join(appDir, 'index.js')).href,
    ]
    for (const anchor of anchors) {
      try {
        const resolved = createRequire(anchor).resolve(specifier)
        if (typeof resolved === 'string' && resolved !== '') {
          const usable = resolved.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
          if (existsSync(usable)) return usable
        }
      } catch {
        /* try the next anchor */
      }
    }
    // 1b. A deployment layout can put the dependency anywhere above this
    //     module, so walk up a bounded number of directories and probe the two
    //     conventional locations. A packaged binary cannot run from inside an
    //     archive, so the ASAR path is repointed at the unpacked copy first.
    const probeRoots = [appDir, dirname(process.execPath)]
    // Every DSH profile carries its own dependency tree; the desktop one is
    // where a packaged build's optional platform packages end up.
    const profilesDir = join(homedir(), '.dsh', 'profiles')
    if (existsSync(profilesDir)) {
      for (const name of await profileNames(profilesDir)) probeRoots.push(join(profilesDir, name))
    }
    for (const start of probeRoots) {
      let cursor = start
      for (let depth = 0; depth < 6; depth += 1) {
        const candidates = [
          join(cursor, 'node_modules', '@vscode', `ripgrep-${process.platform}-${process.arch}`, 'bin', binaryName),
          join(cursor, 'node_modules', '@vscode', 'ripgrep', 'bin', binaryName),
        ]
        for (const candidate of candidates) {
          if (existsSync(candidate)) return candidate
        }
        const parent = dirname(cursor)
        if (parent === cursor) break
        cursor = parent
      }
    }
    // 2. The generic package's computed path, ASAR segment unpacked.
    try {
      const dependency = (await import('@vscode/ripgrep')).rgPath
      if (typeof dependency !== 'string' || dependency === '') return undefined
      const usable = dependency.replace(/\.asar(?=[\\/])/u, '.asar.unpacked')
      return existsSync(usable) ? usable : undefined
    } catch {
      return undefined
    }
  })()
  return rgPathPromise
}
