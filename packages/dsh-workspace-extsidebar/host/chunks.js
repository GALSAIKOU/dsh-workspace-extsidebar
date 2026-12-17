/**
 * Lazy client chunk route: `GET|HEAD /workspace-region/bundle/<name>` serves
 * the allowlisted vendored chunks (markdown renderer, mermaid, xterm runtime)
 * with a memoized ETag and 304 support. The fence arrives from `index.js`.
 */
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The chunk files the client may request. */
const CHUNK_FILES = new Set(['markdown.js', 'mermaid.min.js', 'xterm.js', 'addon-fit.js', 'xterm.css'])
// Chunks are scripts except the vendored xterm stylesheet; the client injects
// it as a <link>, so the route must serve it as CSS.
function chunkContentType(name) {
  return name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8'
}
const CHUNK_DIR = (() => {
  try {
    return join(dirname(fileURLToPath(import.meta.url)), '..', 'chunks')
  } catch (_unavailable) {
    // A bundled runtime may not expose import.meta.url; the chunks then live
    // next to the process' working directory rather than nowhere.
    return join(process.cwd(), 'chunks')
  }
})()

function shortHash(body) {
  return createHash('sha1').update(body).digest('hex').slice(0, 12)
}

const etags = new Map()

async function etagOf(name) {
  const path = join(CHUNK_DIR, name)
  try {
    const info = await stat(path)
    const memo = etags.get(name)
    if (memo !== undefined && memo.mtimeMs === info.mtimeMs && memo.size === info.size) return memo.value
    const value = `"${shortHash(await readFile(path))}"`
    etags.set(name, { mtimeMs: info.mtimeMs, size: info.size, value })
    return value
  } catch {
    return undefined
  }
}

export async function handleChunk(req, res, fence) {
  if (!fence(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  const name = new URL(req.url ?? '/', 'http://dsh.internal').pathname.replace(/^\/workspace-region\/bundle\//, '')
  if (!CHUNK_FILES.has(name)) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const etag = await etagOf(name)
  if (etag === undefined) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'cache-control': 'no-cache', etag })
    res.end()
    return
  }
  try {
    const body = await readFile(join(CHUNK_DIR, name))
    res.writeHead(200, { 'content-type': chunkContentType(name), 'cache-control': 'no-cache', etag })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
}
