/**
 * The in-chat Files surface on the Hermes listener.
 *
 * Hermex opens a workspace browser for a chat whose `session.info` names a
 * local working folder: `/api/fs/list`, `/api/fs/read-text` and
 * `/api/fs/download`. The facade already implements the same reads for the
 * Legacy webui browser, so these translate its payloads into the Hermes host's
 * shapes (camelCase `isDirectory`, `byteSize`, `binary`, `truncated`) after
 * the shared path fence has admitted the target.
 *
 * Size limits mirror the host: a text source over 64 MiB is 413, a preview
 * reads only the first 512 KiB (the facade's `max_bytes`). A download up to
 * the same size goes through the facade, which buffers it; a larger one, or one
 * byte range of any file, is streamed from disk. Ranges are how Hermex plays a
 * video without fetching all of it; Save and Share then ask for the whole file.
 *
 * @module dsh-hermes-facade/src/hermes/files
 */

import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'

import { HIDDEN_LISTING_NAMES, isSensitivePath } from './fence.mjs'

/** Most text a preview returns, matching the host's 512 KiB cap. */
const PREVIEW_BYTES = 512 * 1024
/** Largest source read-text accepts and download buffers, matching the host's 64 MiB cap. */
const SOURCE_MAX_BYTES = 64 * 1024 * 1024

/**
 * MIME types of a streamed file, matching what the facade's /api/file/raw
 * answers for the same file (`contentTypeFor` in src/host.mjs). That route
 * reads the whole file, so a stream cannot ask it.
 */
const RANGE_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
}

/**
 * Parse a Range header that names one byte range: `a-b`, `a-` or `-n`.
 *
 * Anything else (another unit, several ranges, a reversed range) is undefined,
 * and the request is then answered as if it had no Range header.
 * @param {string|undefined} header Range header.
 * @returns {{first?: number, last?: number}|undefined} bounds; no `first` means the final `last` bytes.
 */
export function parseByteRange(header) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header ?? ''))
  if (match === null || (match[1] === '' && match[2] === '')) return undefined
  const first = match[1] === '' ? undefined : Number(match[1])
  const last = match[2] === '' ? undefined : Number(match[2])
  if (first !== undefined && last !== undefined && last < first) return undefined
  return { ...(first === undefined ? {} : { first }), ...(last === undefined ? {} : { last }) }
}

/**
 * Fit parsed bounds to a file.
 * @param {{first?: number, last?: number}} range parsed bounds.
 * @param {number} size file size.
 * @returns {{start: number, end: number}|undefined} inclusive offsets, undefined when unsatisfiable.
 */
function fitRange(range, size) {
  const start = range.first ?? Math.max(size - range.last, 0)
  const end = range.first === undefined ? size - 1 : Math.min(range.last ?? size - 1, size - 1)
  return start <= end ? { start, end } : undefined
}

/**
 * Build the Files routes.
 * @param {object} options options.
 * @param {object} options.backend facade client.
 * @param {object} options.fence shared path fence.
 * @param {() => Promise<string[]>} options.rootsOf directories a client may read.
 * @param {(sessionId: string) => Promise<string|undefined>} options.cwdOf a session's folder.
 * @returns {object} routes.
 */
export function createFileRoutes({ backend, fence, rootsOf, cwdOf }) {
  /**
   * Fence one path, mapping a verdict to the status the client understands.
   * @param {string} raw client path.
   * @param {string} [sessionId] session whose folder resolves a relative path.
   * @returns {Promise<{path?: string, status?: number, detail?: string}>} target.
   */
  async function targetOf(raw, sessionId) {
    const target = String(raw ?? '').trim()
    if (target.length === 0) return { status: 400, detail: 'path required' }
    if (target.startsWith('attachment:')) {
      // The host resolves attachment references; DSH has no attachment store.
      return { status: 400, detail: 'attachment references are not supported' }
    }
    let candidate = target
    if (!target.startsWith('/')) {
      // A MEDIA path can be relative to the session; resolve it there, then
      // fence the absolute result so it cannot reach outside the chat folder.
      const cwd = sessionId === undefined || sessionId.length === 0 ? undefined : await cwdOf(sessionId)
      if (typeof cwd !== 'string' || cwd.length === 0) return { status: 400, detail: 'path must be absolute' }
      candidate = join(cwd, target)
    }
    const verdict = await fence.check(candidate, await rootsOf())
    if (verdict.ok === true) return { path: verdict.path }
    if (verdict.missing === true) return { status: 404, detail: 'File not found' }
    if (verdict.sensitive === true) return { status: 403, detail: 'Access to sensitive files is not allowed' }
    return { status: 403, detail: 'Path is outside the session workspace' }
  }

  /**
   * Stat a fenced path, mapping the host's regular-file refusals.
   * @param {string} path absolute path.
   * @returns {Promise<{info?: object, status?: number, detail?: string}>} inspection.
   */
  async function inspect(path) {
    let info
    try { info = await stat(path) } catch { return { status: 404, detail: 'File not found' } }
    if (info.isDirectory()) return { status: 400, detail: 'Path points to a directory' }
    if (!info.isFile()) return { status: 400, detail: 'Only regular files can be read' }
    return { info }
  }

  /**
   * One directory listing.
   * @param {URL} url request url.
   * @returns {Promise<object>} reply.
   */
  async function list(url) {
    const target = await targetOf(url.searchParams.get('path'))
    if (target.path === undefined) {
      // An unreadable folder is a well-formed empty listing on this host, not a
      // transport error: the client throws its folder-read failure on `error`.
      if (target.status === 404) return { status: 200, body: { entries: [], error: 'not_found' } }
      return { status: target.status, body: { detail: target.detail } }
    }
    const reply = await backend.call('GET', '/api/list', { query: { path: target.path } })
    if (reply.status !== 200) {
      return { status: 200, body: { entries: [], error: reply.status === 404 ? 'not_found' : 'unreadable' } }
    }
    const entries = (Array.isArray(reply.json?.entries) ? reply.json.entries : [])
      .map(entry => ({
        name: String(entry?.name ?? ''),
        path: String(entry?.path ?? ''),
        isDirectory: entry?.is_dir === true,
      }))
      .filter(entry => entry.name.length > 0)
      // The host hides build/VCS caches and credential stores from the browser;
      // an entry is still refused by the fence if its path is asked for.
      .filter(entry => !HIDDEN_LISTING_NAMES.has(entry.name))
      .filter(entry => !isSensitivePath(entry.path.length > 0 ? entry.path : join(target.path, entry.name)))
    return { status: 200, body: { entries } }
  }

  /**
   * A text preview, or the fact that the file is binary.
   * @param {URL} url request url.
   * @returns {Promise<object>} reply.
   */
  async function readText(url) {
    const target = await targetOf(url.searchParams.get('path'), url.searchParams.get('session_id') ?? '')
    if (target.path === undefined) return { status: target.status, body: { detail: target.detail } }
    const inspected = await inspect(target.path)
    if (inspected.info === undefined) return { status: inspected.status, body: { detail: inspected.detail } }
    if (inspected.info.size > SOURCE_MAX_BYTES) return { status: 413, body: { detail: 'File too large' } }
    // Ask for the preview window only, so a large log never lands in memory whole.
    const reply = await backend.call('GET', '/api/file', {
      query: { path: target.path, max_bytes: PREVIEW_BYTES },
    })
    if (reply.status === 200) {
      const file = reply.json ?? {}
      const content = typeof file.content === 'string' ? file.content : ''
      return {
        status: 200,
        body: {
          binary: false,
          byteSize: Number.isSafeInteger(file.size) ? file.size : inspected.info.size,
          language: typeof file.language === 'string' ? file.language : '',
          path: target.path,
          text: content,
          truncated: file.truncated === true,
        },
      }
    }
    // The facade answers 404 when the prefix is not text. The fence admitted the
    // path and `stat` says it is a regular file, so this is the binary case.
    return {
      status: 200,
      body: { binary: true, byteSize: inspected.info.size, language: '', path: target.path, truncated: false },
    }
  }

  /**
   * Open a fenced path for streaming, and check the opened file.
   *
   * The path is named again after the fence admitted it, so it could have been
   * swapped in between. A link in its last part is refused, and the handle must
   * still be the file at that real path; from then on only the handle is read.
   * @param {string} path real path the fence admitted.
   * @returns {Promise<{handle?: object, size?: number, status?: number, detail?: string}>} open file.
   */
  async function openChecked(path) {
    let handle
    try {
      // O_NONBLOCK: a FIFO swapped in must not hang the open.
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = await handle.stat()
      const named = await stat(path)
      if (info.isFile() && await realpath(path) === path && named.dev === info.dev && named.ino === info.ino) {
        return { handle, size: info.size }
      }
    } catch { /* gone or unreadable: the same answer as a swapped file */ }
    await handle?.close().catch(() => {})
    return { status: 404, detail: 'File not found' }
  }

  /**
   * A fenced file, or one byte range of it, streamed from disk.
   * @param {string} path real path the fence admitted.
   * @param {{first?: number, last?: number}} [range] parsed bounds; the whole file without them.
   * @returns {Promise<object>} reply with an open `stream` when successful; the caller must consume or destroy it.
   */
  async function downloadStream(path, range) {
    const opened = await openChecked(path)
    if (opened.handle === undefined) return { status: opened.status, body: { detail: opened.detail } }
    const { handle, size } = opened
    const span = range === undefined ? { start: 0, end: size - 1 } : fitRange(range, size)
    if (range === undefined && size === 0) {
      // Emptied since it was measured: there is nothing to stream.
      await handle.close().catch(() => {})
      return { status: 404, body: { detail: 'File not found' } }
    }
    if (span === undefined) {
      await handle.close().catch(() => {})
      return {
        status: 416,
        headers: { 'content-range': 'bytes */' + size, 'accept-ranges': 'bytes' },
        body: { detail: 'Range not satisfiable' },
      }
    }
    return {
      status: range === undefined ? 200 : 206,
      headers: {
        'content-type': RANGE_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
        'content-length': span.end - span.start + 1,
        ...(range === undefined ? {} : { 'content-range': 'bytes ' + span.start + '-' + span.end + '/' + size }),
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=60',
      },
      // The stream owns the handle and closes it when it ends or is destroyed.
      stream: handle.createReadStream(span),
    }
  }

  /**
   * The file's bytes, for Quick Look, Save to Files and media playback.
   * @param {URL} url request url.
   * @param {object} [headers] request headers; `range` is honoured.
   * @returns {Promise<object>} reply with `bytes`, or `stream` for a range or a large file, when successful.
   */
  async function download(url, headers = {}) {
    const sessionId = url.searchParams.get('session_id') ?? ''
    const target = await targetOf(url.searchParams.get('path'), sessionId)
    if (target.path === undefined) return { status: target.status, body: { detail: target.detail } }
    const inspected = await inspect(target.path)
    if (inspected.info === undefined) return { status: inspected.status, body: { detail: inspected.detail } }
    // No reply carries a validator, so an If-Range can never match one of ours
    // and its Range must be ignored.
    const range = headers['if-range'] === undefined ? parseByteRange(headers.range) : undefined
    if (range !== undefined || inspected.info.size > SOURCE_MAX_BYTES) return downloadStream(target.path, range)
    const reply = await backend.download('/api/file/raw', {
      query: { path: target.path, ...(sessionId.length > 0 ? { session_id: sessionId } : {}) },
    })
    if (reply.status !== 200) {
      return { status: reply.status === 404 ? 404 : reply.status, body: { detail: 'File not found' } }
    }
    return {
      status: 200,
      headers: {
        'content-type': reply.headers.get('content-type') ?? 'application/octet-stream',
        'content-length': reply.body.length,
        'cache-control': 'private, max-age=60',
      },
      bytes: reply.body,
    }
  }

  return { list, readText, download }
}
