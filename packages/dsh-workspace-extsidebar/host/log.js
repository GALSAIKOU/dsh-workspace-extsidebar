/**
 * Persistent plugin log.
 *
 * A plugin that throws during activation can take the whole host down
 * before anyone sees a console. Every caught initialization/route
 * failure is appended here (and mirrored to stderr) so a failed start
 * is diagnosable after the fact: `~/.dsh/logs/dsh-workspace-extsidebar.log`.
 * The client forwards its own failures over `/workspace-region/clientlog`
 * into the same file.
 */
import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const LOG_DIR = (() => {
  try {
    return join(homedir(), '.dsh', 'logs')
  } catch (_unavailable) {
    // No resolvable home should not make the module unimportable.
    return join(tmpdir(), 'dsh-workspace-extsidebar-logs')
  }
})()
const LOG_FILE = join(LOG_DIR, 'dsh-workspace-extsidebar.log')
const LOG_MAX_BYTES = 2 * 1024 * 1024

export function errorText(error) {
  if (error === null || error === undefined) return 'unknown error'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string' && error.message !== '') {
    return typeof error.stack === 'string' ? `${error.message}\n${error.stack}` : error.message
  }
  try {
    return String(error)
  } catch {
    return 'unprintable error'
  }
}

/** Append one timestamped failure; logging itself may never throw. */
export function logPluginError(scope, error) {
  const line = `[${new Date().toISOString()}] ${String(scope)}: ${errorText(error)}\n`
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    try {
      if (statSync(LOG_FILE).size > LOG_MAX_BYTES) writeFileSync(LOG_FILE, '')
    } catch {
      /* the file does not exist yet */
    }
    appendFileSync(LOG_FILE, line)
  } catch (_unavailable) {
    /* no writable home: stderr below is the remaining trail */
  }
  try {
    console.error(`dsh-workspace-extsidebar: ${String(scope)}`, error)
  } catch (_noConsole) {
    /* ignore */
  }
}
