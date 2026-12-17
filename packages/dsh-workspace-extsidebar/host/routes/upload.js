/**
 * Raw upload: `POST /workspace-region/upload?sessionId&dir&name&mode`, body =
 * bytes. `name` may carry `/` (a folder upload's relative path); the parent is
 * created as needed. `mode` is `overwrite` (default), `rename` (pick a free
 * `name (2).ext`) or `refuse` (409). Streams into a uniquely named temp sibling,
 * then renames over the target, so a failed, aborted, or oversized upload
 * leaves no partial file. Any path outside the workspace is refused.
 */
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { assertRelativeName, containedPath, pathExists, uniqueName, workspaceRootOf } from '../workspace.js'
import { FsError, respondError, writeJson, MAX_UPLOAD_BYTES } from '../wire.js'

export async function handleUpload(req, res, ctx, fence) {
  if (!fence(req)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  if (req.method !== 'POST') {
    res.writeHead(405)
    res.end()
    return
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal')
  const sessionId = url.searchParams.get('sessionId')
  const dir = url.searchParams.get('dir') ?? ''
  const name = url.searchParams.get('name') ?? ''
  const mode = url.searchParams.get('mode') ?? 'overwrite'
  if (sessionId === null || sessionId === '') {
    writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } })
    return
  }
  try {
    assertRelativeName(name)
    if (mode !== 'overwrite' && mode !== 'rename' && mode !== 'refuse') {
      throw new FsError('bad-request', `unknown upload mode "${mode}"`)
    }
    const root = await workspaceRootOf(ctx, sessionId)
    const parent = containedPath(root, dir)
    const desired = join(parent.abs, name)
    const relDesired = relative(parent.rootAbs, desired)
    if (relDesired === '..' || relDesired.startsWith(`..${sep}`) || isAbsolute(relDesired)) {
      throw new FsError('outside-workspace', `"${name}" escapes the workspace`, 403)
    }
    let target = desired
    let overwritten = false
    let renamed = false
    if (await pathExists(target)) {
      if (mode === 'refuse') throw new FsError('already-exists', `"${name}" already exists`, 409)
      if (mode === 'rename') {
        target = await uniqueName(target)
        renamed = true
      } else {
        overwritten = true
      }
    }
    await mkdir(dirname(target), { recursive: true })
    const tmp = join(dirname(target), `.${basename(target)}.wsr-upload-${randomUUID()}.tmp`)
    const stream = createWriteStream(tmp, { flags: 'wx' })
    let streamError
    stream.on('error', (error) => {
      streamError = error
    })
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.byteLength
        if (size > MAX_UPLOAD_BYTES) throw new FsError('too-large', `"${name}" exceeds the ${String(MAX_UPLOAD_BYTES)} byte upload cap`, 413)
        if (!stream.write(chunk)) await once(stream, 'drain')
        if (streamError !== undefined) throw streamError
      }
      await new Promise((resolve, reject) => {
        stream.end((error) => (error === undefined || error === null ? resolve() : reject(error)))
      })
      if (streamError !== undefined) throw streamError
      await rename(tmp, target)
    } catch (error) {
      stream.destroy()
      await rm(tmp, { force: true }).catch(() => {})
      if (error instanceof FsError) throw error
      throw new FsError('fs-error', `cannot store "${name}": ${error instanceof Error ? error.message : String(error)}`)
    }
    writeJson(res, 200, {
      ok: true,
      path: relative(parent.rootAbs, target).split(sep).join('/'),
      size,
      overwritten,
      renamed,
    })
  } catch (error) {
    respondError(res, error, 'fs-error')
  }
}
