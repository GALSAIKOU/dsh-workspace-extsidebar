/**
 * Host half of dsh-workspace-extsidebar — the composition root.
 *
 * The DSH Host side is now a thin lifecycle shell: the embedded workbench UI
 * talks only to the separate Workbench Daemon process (served from a
 * cross-origin loopback URL), so the Host registers just the daemon lifecycle
 * route (`bootstrap` / `status` / `restart` / `shutdown`) behind the usual
 * connection fence. The old Host data routes are no longer exposed here; the
 * route handler modules in `host/` remain the shared implementation imported
 * by `daemon/server.js` (and exercised by `tests/host-smoke.mjs`).
 *
 * Modules:
 *
 *   host/router.js        connection fence, safeEffect, guardedRoute
 *   host/log.js           plugin error log
 *   host/ripgrep.js       packaged ripgrep resolution (forwarded to daemon via `--rg`)
 *   host/daemon-manager.js  Workbench Daemon child lifecycle (bootstrap/restart/stop)
 *   host/routes/daemon-shell.js  Host thin shell lifecycle routes
 *   host/routes/daemon.js    daemon list/watch routes (served by daemon/server.js)
 *   host/routes/{fs,res,git,tortoise,files,clientlog,content-search,name-search,replace}.js
 *       shared daemon route implementation (not registered on the DSH Host)
 *   host/{wire,workspace,chunks,search-globs}.js shared daemon helpers
 *
 * Pure SVN text parsing stays in the package-root `vcs.js` so
 * `tests/host-smoke.mjs` can import it without a DSH runtime.
 */
import { handleDaemonShell } from './host/routes/daemon-shell.js'
import { collectHostWorkspaces, createDaemonManager } from './host/daemon-manager.js'
import { resolveRipgrep } from './host/ripgrep.js'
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
  const daemonManager = createDaemonManager({
    workspacesProvider: () => collectHostWorkspaces(ctx),
    resolveRipgrep,
    logError: (scope, error) => logPluginError(scope, error),
  })
  safeEffect(ctx, 'dsh-workspace-extsidebar: daemon lifecycle', () => () => {
    void daemonManager.stop().catch(() => {})
  })
  const routes = [
    // Thin shell lifecycle only: the daemon origin owns all workbench data routes.
    ['prefix', '/workspace-region/daemon', (req, res) => handleDaemonShell(req, res, fence, daemonManager), 'daemon shell route'],
  ]
  for (const [kind, path, handler, label] of routes) {
    safeEffect(ctx, `dsh-workspace-extsidebar: ${label}`, () =>
      ctx.webServer.register({ kind, path, handler: guardedRoute(label, handler) }),
    )
  }
}
