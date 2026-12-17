/**
 * Host half of dsh-workspace-extsidebar — the composition root.
 *
 * This file only wires the plugin into the host: the inject list, the
 * defensive `apply`, and the route table (`ctx.webServer.register`). The
 * implementation lives in `host/`:
 *
 *   host/log.js           persistent plugin log (~/.dsh/logs/…)
 *   host/wire.js          FsError / JSON body / NDJSON / error responses
 *   host/router.js        connection fence, safeEffect, guardedRoute
 *   host/workspace.js     workspace containment + atomic writes
 *   host/chunks.js        `/workspace-region/bundle/*` lazy client chunks
 *   host/ripgrep.js       packaged ripgrep resolution
 *   host/search-globs.js  include/exclude glob shaping (search + replace)
 *   host/routes/fs.js     `/workspace-region/fs/*` workspace file writes
 *   host/routes/replace.js    workspace-wide search & replace (NDJSON)
 *   host/routes/git.js        `/workspace-region/git/*` git/svn status & writes
 *   host/routes/tortoise.js   `/workspace-region/vcs/*` Tortoise launcher
 *   host/routes/upload.js     `/workspace-region/upload` streaming upload
 *   host/routes/files.js      archive / download / raw byte serving
 *   host/routes/clientlog.js  `/workspace-region/clientlog`
 *   host/routes/res.js        `/workspace-region/res/*` external-path tabs,
 *                             paged reads, token image bytes, search dispatch
 *   host/routes/content-search.js  streamed rg --json forwarding
 *   host/routes/name-search.js     streamed name batches (empty dirs incl.)
 *
 * Pure SVN text parsing stays in the package-root `vcs.js` so
 * `tests/host-smoke.mjs` can import it without a DSH runtime.
 *
 * Writes go through `node:fs` directly, bounded by our own containment rather
 * than the host filesystem service: the host `workspaceFiles` namespace is
 * read-only by design, and this plugin's surface is workspace-scoped.
 */
import { handleChunk } from './host/chunks.js'
import { handleFs } from './host/routes/fs.js'
import { handleUpload } from './host/routes/upload.js'
import { handleGit } from './host/routes/git.js'
import { handleVcs } from './host/routes/tortoise.js'
import { handleArchive, handleDownload, handleRaw } from './host/routes/files.js'
import { handleResource } from './host/routes/res.js'
import { handleClientLog } from './host/routes/clientlog.js'
import { buildConnectionFence, guardedRoute, safeEffect } from './host/router.js'
import { logPluginError } from './host/log.js'

export const inject = ['connection', 'webServer', 'sessions', 'sessionPersistence']

/**
 * The registered entry point. Initialization is deliberately defensive: this
 * plugin is additive, so a failure while registering routes must be recorded
 * and swallowed instead of preventing the application from starting.
 */
export function apply(ctx) {
  try {
    applyUnsafe(ctx)
  } catch (error) {
    logPluginError('apply', error)
  }
}

function applyUnsafe(ctx) {
  const fence = buildConnectionFence(ctx)
  const routes = [
    ['prefix', '/workspace-region/bundle', (req, res) => handleChunk(req, res, fence), 'lazy chunk route'],
    ['prefix', '/workspace-region/fs', (req, res) => handleFs(req, res, ctx, fence), 'fs write route'],
    ['exact', '/workspace-region/upload', (req, res) => handleUpload(req, res, ctx, fence), 'upload route'],
    ['prefix', '/workspace-region/git', (req, res) => handleGit(req, res, ctx, fence), 'git/svn read route'],
    ['prefix', '/workspace-region/vcs', (req, res) => handleVcs(req, res, ctx, fence), 'tortoise launcher route'],
    ['exact', '/workspace-region/archive', (req, res) => handleArchive(req, res, ctx, fence), 'archive route'],
    ['exact', '/workspace-region/download', (req, res) => handleDownload(req, res, ctx, fence), 'download route'],
    ['exact', '/workspace-region/raw', (req, res) => handleRaw(req, res, ctx, fence), 'raw file route'],
    // Unified resource route (see host/routes/res.js): external-path tabs,
    // paged reads for them, image bytes by handle, and the streamed searches.
    ['prefix', '/workspace-region/res', (req, res) => handleResource(req, res, ctx, fence), 'resource route'],
    ['exact', '/workspace-region/clientlog', (req, res) => handleClientLog(req, res, fence), 'client log route'],
  ]
  for (const [kind, path, handler, label] of routes) {
    safeEffect(ctx, `dsh-workspace-extsidebar: ${label}`, () =>
      ctx.webServer.register({ kind, path, handler: guardedRoute(label, handler) }),
    )
  }
}
