/**
 * The Hermes-protocol listener.
 *
 * This is a second, independent port that speaks what the Hermes dashboard
 * speaks: a public /api/status, cookie auth plus a single-use websocket ticket,
 * a JSON-RPC socket (including server-to-client approval and clarify requests),
 * and the REST session surface. Every answer is produced by the webui facade on
 * its own port, reached over loopback with the internal token, so DSH stays
 * integrated in exactly one place.
 *
 * @module dsh-hermes-facade/src/hermes/server
 */

import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { gzipSync } from 'node:zlib'

import { DEFAULT_INTERACTION_TIMEOUT_MS, DEFAULT_SPEECH_MODEL, DEFAULT_SPEECH_VOICE } from '../config.mjs'
import { convertToWav, NO_CONVERTER_CODE, WAV_MIME_TYPES } from './audio.mjs'
import { createBackend } from './backend.mjs'
import { createFileRoutes } from './files.mjs'
import { createPathFence } from './fence.mjs'
import {
  branches, commitContext, commitRepo, createPullRequest, fileDiff, findGitRoot, ghAuthStatus, GitRefusal,
  pushRepo, redactGhText, repoStatus, revertFile, revParse, reviewDiff, reviewList, shipInfo, stageFile,
  switchBranch, unstageFile,
} from './git.mjs'
import { createEventHub, publishSessionsChanged } from './events.mjs'
import { createChangeBroadcaster } from './changes.mjs'
import { createMethods } from './methods.mjs'
import { createSpeech, MAX_SPEECH_CHARS, serveSpeechSocket, SpeechError } from './speech.mjs'
import { catalogOf } from './plugin-catalog.mjs'
import { createFastMode } from './fast.mjs'
import { decodeUpload, sanitizeUploadName } from './uploads.mjs'
import {
  COOKIE_AT,
  COOKIE_PROVIDER,
  COOKIE_RT,
  ensureInstallId,
  meBody,
  PROFILE_NAME,
  profileRow,
  profilesActiveBody,
  readCookie,
  sessionCookies,
  statusBody,
  TICKET_TTL_SECONDS,
  createTicketStore,
} from './protocol.mjs'
import { createSessionRegistry } from './sessions.mjs'
import { createBotStore, DEFAULT_PROFILE } from './bots.mjs'
import { completeMessagePage, completeSessionRow, httpProfileRow } from './upstream-shapes.mjs'
import { soulOf } from './profiles.mjs'
import { commandsOf, modelOptionsOf, sessionRowOf, transcriptRowOf } from './shapes.mjs'
import { createForeignTurns } from './foreign.mjs'
import { createAgentMessenger } from './messaging.mjs'
import { createTurnRunner, infoPayload } from './turn.mjs'
import { acceptUpgrade } from './ws.mjs'

/** Largest accepted JSON body. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * Largest recording one dictation may carry, matching the app's own 25 MiB
 * advertisement; a data URL expands the bytes by 4/3 before JSON adds its own.
 */
const MAX_DICTATION_BYTES = 25 * 1024 * 1024

/** Body bound that can carry a maximum-size recording as a base64 data URL. */
const MAX_DICTATION_BODY_BYTES = 36 * 1024 * 1024

/**
 * Gateway dispatch codes that mean the speech Remote is not mounted at all.
 * They are a host-capability refusal, not a transcription answer.
 */
const SPEECH_UNAVAILABLE_CODES = new Set([
  'gateway/invocation-unavailable',
  'gateway/service-unavailable',
  'gateway/definition-unavailable',
  'gateway/method-unavailable',
])

/**
 * The memory section a managed file path addresses, if any. Only the two
 * paths the Memory screen asks for are served; everything else is a 404.
 * @param {string} requested client path.
 * @returns {'memory'|'user'|null} section.
 */
function memoryKindOf(requested) {
  const parts = String(requested ?? '').split('/')
  if (parts.length < 2 || parts[parts.length - 2] !== 'memories') return null
  const file = parts[parts.length - 1]
  if (file === 'MEMORY.md') return 'memory'
  if (file === 'USER.md') return 'user'
  return null
}

/**
 * The global AGENTS.md, or null when it does not exist.
 * @param {string} home DSH home.
 * @returns {Promise<string|null>} text.
 */
async function readMemoryText(home) {
  try {
    return await readFile(join(home, 'AGENTS.md'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Whether the global AGENTS.md exists. A create-only save asks about the file,
 * not its text, so this is one stat rather than a whole read.
 * @param {string} home DSH home.
 * @returns {Promise<boolean>} exists.
 */
async function memoryExists(home) {
  try {
    await stat(join(home, 'AGENTS.md'))
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/** Largest memory file the Memory screen may save. */
const MEMORY_MAX_BYTES = 2 * 1024 * 1024

/**
 * Decode the Memory screen's save body: a base64 `data:text/plain` URL.
 *
 * Empty content is a real save (the screen clears the file), so it decodes to
 * an empty buffer. Anything that is not a base64 text/plain data URL, or whose
 * bytes exceed the cap, is null.
 * @param {unknown} value client data_url.
 * @returns {Buffer|null} bytes, or null when malformed or too large.
 */
function decodeMemoryBody(value) {
  const match = /^data:text\/plain;base64,([A-Za-z0-9+/=]*)$/.exec(String(value ?? ''))
  if (match === null) return null
  const bytes = Buffer.from(match[1], 'base64')
  if (bytes.length > MEMORY_MAX_BYTES) return null
  // The file is read back as UTF-8, so only text that round-trips is a save:
  // binary bytes would not match what the screen re-reads after writing.
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes) ? bytes : null
}

/**
 * Replace the global AGENTS.md atomically: a private temp file in the same
 * directory, then a rename. A failed write leaves the previous file untouched.
 * @param {string} home DSH home.
 * @param {Buffer} bytes UTF-8 memory text.
 * @returns {Promise<void>} resolves once the new file is in place.
 */
async function writeMemoryText(home, bytes) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const target = join(home, 'AGENTS.md')
  const temporary = join(home, '.AGENTS.md.' + randomUUID() + '.tmp')
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' })
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

/**
 * Send a JSON answer.
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status status code.
 * @param {object} body body.
 * @param {object} [headers] extra headers.
 * @returns {void}
 */
function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
    ...headers,
  })
  res.end(text)
}

/**
 * Send a large JSON answer, gzipped for a client that takes it.
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 * @param {object} body body.
 * @returns {void}
 */
function sendCompressed(req, res, body) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) { sendJson(res, 200, body); return }
  const bytes = gzipSync(JSON.stringify(body))
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-encoding': 'gzip',
    'cache-control': 'no-store',
    'content-length': bytes.length,
  })
  res.end(bytes)
}

/**
 * Send an open file stream, with backpressure.
 *
 * The stream is destroyed (and its file closed) when the client disconnects,
 * which a video player does on every seek, so that is not reported. A file that
 * ends before the promised length drops the connection: ending the response
 * normally would leave the client waiting for the missing bytes.
 * @param {import('node:http').ServerResponse} res response.
 * @param {{status: number, headers: object, stream: import('node:stream').Readable}} reply file reply.
 * @returns {Promise<void>} resolves when the response is over.
 */
async function sendStream(res, reply) {
  try {
    res.writeHead(reply.status, reply.headers)
    await pipeline(reply.stream, async function* (source) {
      let left = reply.headers['content-length']
      for await (const chunk of source) {
        left -= chunk.length
        yield chunk
      }
      if (left !== 0) throw new Error('file changed while it was sent')
    }, res)
  } catch {
    reply.stream.destroy()
    res.destroy()
  }
}

/**
 * Read a bounded JSON body.
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {Promise<object>} parsed body or {}.
 */
async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      const error = new Error('body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return {}
  try {
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * Build the gateway.
 * @param {object} options options.
 * @param {object} options.config resolved facade config.
 * @param {string} options.facadeUrl facade origin, for example http://127.0.0.1:9120.
 * @param {object} options.facadeAuth the facade's auth surface (password + cookies).
 * @param {object} [options.host] DSH host adapter, for the surfaces the facade's
 *   REST shape cannot carry (dictation's `speech/transcribe`). Omitted in a
 *   composition without a host, where those routes refuse honestly.
 * @param {Function} [options.convertAudio] audio transcoder behind dictation;
 *   injectable so tests never need afconvert or ffmpeg on the machine.
 * @param {object} [options.speech] speech service behind spoken replies;
 *   injectable so tests never call OpenRouter.
 * @param {number} [options.replayRetain] events kept per session while no turn
 *   is in flight; the hub's own default when omitted. Tests shrink it so a
 *   reattach that outgrows the ring is exercisable without streaming thousands
 *   of frames; a constrained deployment can shrink it for the same reason.
 * @param {number} [options.turnRetain] most events one active turn may pin.
 * @param {object} [options.logger] logger.
 * @returns {object} gateway.
 */
export function createGatewayServer({ config, facadeUrl, facadeAuth, host, convertAudio = convertToWav, speech: speechOverride, memoryHome: memoryHomeOverride, uploadsDir, botsDir, logger = console, replayRetain, turnRetain }) {
  /** Absolute uploads root shared by image-upload and file.attach. */
  const uploads = uploadsDir ?? join(homedir(), '.hermes-uploads')
  /** Root of the bots' own working folders, one per bot. */
  const botFolders = botsDir ?? join(homedir(), '.hermes-bots')
  const installId = ensureInstallId(config.dir)
  const replayEpoch = randomUUID()
  const tickets = createTicketStore({ ttlSeconds: TICKET_TTL_SECONDS })
  const backend = createBackend({ baseUrl: facadeUrl, token: config.internalToken })
  const hub = createEventHub({
    epochOf: () => replayEpoch,
    ...(Number.isSafeInteger(replayRetain) && replayRetain > 0 ? { retain: replayRetain } : {}),
    ...(Number.isSafeInteger(turnRetain) && turnRetain > 0 ? { turnRetain } : {}),
    ...(config.eventScope === 'all' ? { scope: 'all' } : {}),
  })
  const connections = new Set()
  // cron.changed / projects.changed / skills.changed from DSH's own signals
  // (see changes.mjs); a host without onChange simply sends none of them.
  const changes = createChangeBroadcaster({ hub, host, logger })

  /**
   * Sockets that advertised `client.capabilities {server_requests:true}`.
   *
   * The contract only sends approval/clarify to such a client; a socket that
   * never advertised must not receive a question it did not offer to answer.
   * It can still learn about open requests from session.resume /
   * session.events.since (`open_requests`) and answer them.
   *
   * @type {WeakSet<object>}
   */
  const serverRequests = new WeakSet()

  /**
   * Reverse requests: one JSON-RPC request to every socket, first answer wins.
   *
   * A request is registered whether or not a socket is connected. A phone that
   * left mid-turn reattaches and restores the card from session.resume /
   * session.events.since (open_requests) instead of leaving the turn blocked
   * until the request times out. The withdrawal frame is the host's
   * {id, method, reason} -- not {request_id} -- because that is what the client
   * matches on.
   *
   * @returns {object} manager.
   */
  function createRequestManager() {
    /** id and answer id -> entry. */
    const pending = new Map()
    /** envelope id -> entry, for open_requests and replay. */
    const open = new Map()
    let counter = 0

    /**
     * Publish the host's withdrawal frame.
     * @param {object} entry request entry.
     * @param {string} reason interrupted|resolved|timeout.
     * @returns {void}
     */
    function emitCancel(entry, reason) {
      for (const id of [entry.sessionId, ...aliasesOf(entry.sessionId)]) {
        hub.publish('request.cancel', { id: entry.id, method: entry.method, reason }, id)
      }
    }

    /**
     * Settle one entry exactly once.
     * @param {object} entry request entry.
     * @param {object|null} value answer.
     * @returns {boolean} whether this call settled it.
     */
    function settle(entry, value) {
      if (entry.settled === true) return false
      entry.settled = true
      clearTimeout(entry.timer)
      for (const key of entry.keys) pending.delete(key)
      open.delete(entry.id)
      // An answered approval/clarify is no longer a reason to show Input.
      publishSessionsChanged(hub)
      entry.resolve(value)
      return true
    }

    /**
     * Ask the clients one question.
     * @param {string} method approval or clarify.
     * @param {object} params params.
     * @param {object} [options] options.
     * @param {string} [options.sessionId] owning session.
     * @param {number} [options.timeoutMs] lifetime; 0 keeps it until settled.
     * @returns {Promise<object|null>} the answer, or null when withdrawn.
     */
    function call(method, params, options = {}) {
      const id = 'srv-' + (++counter) + '-' + randomUUID().slice(0, 8)
      let release
      const answer = new Promise(resolve => { release = resolve })
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_INTERACTION_TIMEOUT_MS
      const entry = {
        id,
        method,
        params,
        sessionId: options.sessionId,
        keys: [id],
        settled: false,
        resolve: release,
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (settle(entry, null)) emitCancel(entry, 'timeout')
        }, timeoutMs)
        entry.timer.unref?.()
      }
      pending.set(id, entry)
      open.set(id, entry)
      // The client answers an approval or a clarification by the id in its
      // params (the queue id), not by the envelope id, so both must address
      // the same pending entry.
      const answerId = params !== null && typeof params === 'object' ? params.request_id : undefined
      if (typeof answerId === 'string' && answerId.length > 0 && answerId !== id) {
        entry.keys.push(answerId)
        pending.set(answerId, entry)
      }
      // The list turns a session's row into Input (Needs you) on an open
      // approval or question, so raise the refresh with the request.
      publishSessionsChanged(hub)
      for (const connection of connections) {
        if (!serverRequests.has(connection)) continue
        // A chat reopened from the list knows itself by its DSH id, not by the
        // draft id its turn runs under; address the card to the id it holds.
        const heldId = foreign?.heldId(connection, sessions.resolve(entry.sessionId))
        const frame = { jsonrpc: '2.0', id, method, params: paramsFor(entry, heldId ?? entry.sessionId) }
        try { connection.sendJson(frame) } catch { connections.delete(connection) }
      }
      return answer
    }

    /**
     * Settle one pending request.
     * @param {string} id envelope or answer id.
     * @param {object} value answer.
     * @param {string} [reason] withdrawal reason to emit.
     * @returns {boolean} whether it was pending.
     */
    function resolve(id, value, reason) {
      const entry = pending.get(String(id))
      if (entry === undefined) return false
      if (!settle(entry, value)) return false
      if (typeof reason === 'string') emitCancel(entry, reason)
      return true
    }

    /**
     * Withdraw every request of one session (its turn ended, was stopped, or the
     * facade retracted the prompt).
     * @param {string} sessionId session id.
     * @param {string} [reason] interrupted|resolved.
     * @returns {number} how many were open.
     */
    function cancelSession(sessionId, reason = 'interrupted') {
      let count = 0
      for (const entry of [...open.values()]) {
        if (entry.sessionId !== sessionId) continue
        if (!settle(entry, null)) continue
        emitCancel(entry, reason)
        count += 1
      }
      return count
    }

    /**
     * Withdraw a session's cards of one kind that the host no longer holds.
     * @param {string} sessionId session id.
     * @param {string} method approval or clarify.
     * @param {string} [keepId] request id the host still holds.
     * @returns {void}
     */
    function retract(sessionId, method, keepId) {
      for (const entry of [...open.values()]) {
        if (entry.sessionId !== sessionId || entry.method !== method || entry.keys.includes(keepId)) continue
        if (settle(entry, null)) emitCancel(entry, 'resolved')
      }
    }

    /**
     * A request's params, addressed to the id a client holds for the chat.
     * @param {object} entry request entry.
     * @param {string} sessionId client id.
     * @returns {object} params.
     */
    function paramsFor(entry, sessionId) {
      return entry.params?.session_id === undefined ? entry.params : { ...entry.params, session_id: sessionId }
    }

    /**
     * The session's unanswered requests, in the host's open_requests shape.
     *
     * A promoted draft and its DSH session are one chat: a phone that reopens it
     * from the list asks by the DSH id for a card raised under the draft id.
     * @param {string} sessionId session id.
     * @returns {object[]} rows.
     */
    function openFor(sessionId) {
      const backendId = sessions.resolve(sessionId)
      return [...open.values()]
        .filter(entry => sessions.resolve(entry.sessionId) === backendId)
        .map(entry => ({ id: entry.id, method: entry.method, params: paramsFor(entry, sessionId) }))
    }

    return { call, resolve, cancelSession, retract, openFor, pending, open }
  }

  const requests = createRequestManager()
  requests.call.cancelSession = (sessionId, reason) => requests.cancelSession(sessionId, reason)
  requests.call.retract = requests.retract

  /**
   * The other ids open sockets hold for the chat a client id names.
   * @param {string} sessionId client id.
   * @returns {string[]} ids.
   */
  function aliasesOf(sessionId) {
    return (foreign?.idsOf(sessions.resolve(sessionId)) ?? []).filter(id => id !== sessionId)
  }

  const sessions = createSessionRegistry({ backend, dir: config.dir, logger })
  const bots = createBotStore({ dir: config.dir })
  // A bot's chats get its soul through one DSH system-prompt section, asked per
  // session: the bot's soul for its chats, empty (no contribution) for others.
  const disposeSoul = typeof host?.promptSection === 'function'
    ? host.promptSection(sessionId => {
      const profile = sessions.ownerOf(sessionId)?.profile
      return typeof profile === 'string' ? soulOf(bots.get(profile)) : ''
    })
    : undefined

  /**
   * Per-session revision counters for the client's write fence.
   *
   * Hermex reads GET /api/sessions/{id}/mutation-snapshot before every session
   * write and sends the revision back as expected_revision. A snapshot that
   * answers anything but 200 (or the host's "old server" 404 wording) makes the
   * write fail, which is why every rename/pin/archive from the list was refused
   * on :9121 before this route existed.
   *
   * The revision is seeded from the session's own activity timestamp, so a
   * restarted process still compares sensibly, and advanced by every write and
   * turn the gateway performs. A snapshot records the value it handed out, so
   * the following write compares equal.
   *
   * @type {Map<string, number>}
   */
  const revisions = new Map()

  /**
   * The revision to report for a session.
   * @param {string} sessionId client id.
   * @param {number} [seed] fallback epoch seconds.
   * @returns {number} revision.
   */
  function revisionOf(sessionId, seed = 0) {
    const base = Number.isFinite(seed) ? Math.floor(seed) : 0
    return Math.max(base, revisions.get(sessionId) ?? 0)
  }

  /**
   * Record one change to a session: the next write must carry the new revision.
   * @param {string} sessionId client id.
   * @returns {void}
   */
  function bumpRevision(sessionId) {
    revisions.set(String(sessionId), revisionOf(sessionId) + 1)
  }

  /**
   * Read and record a session's current revision.
   * @param {string} sessionId client id.
   * @returns {Promise<number>} revision.
   */
  async function sessionRevision(sessionId) {
    const draft = sessions.draft(sessionId)
    if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
      const revision = revisionOf(sessionId, draft.createdAt)
      revisions.set(sessionId, revision)
      return revision
    }
    let seed = 0
    try {
      const reply = await backend.call('GET', '/api/session', {
        query: { session_id: sessions.resolve(sessionId), msg_limit: 1 },
      })
      const detail = reply.json?.session
      if (reply.status === 200 && detail !== null && typeof detail === 'object') {
        const last = Number(detail.last_message_at ?? detail.updated_at)
        if (Number.isFinite(last)) seed = last
      }
    } catch { /* the fence is advisory when the read fails */ }
    const revision = revisionOf(sessionId, seed)
    revisions.set(sessionId, revision)
    return revision
  }

  /** Followers of turns other clients start; created below, read lazily. */
  let foreign
  // Fast, through dsh-openrouter-plus when that plugin is installed.
  const fast = createFastMode({ host, preset: config.fastPreset })
  const runner = createTurnRunner({
    backend,
    hub,
    requestClient: requests.call,
    host,
    fast,
    resolveBackendSession: id => sessions.resolve(id),
    onSettled: id => bumpRevision(id),
    externalBusy: id => foreign?.isActive(id) === true,
    aliasesOf,
    interactionTimeoutMs: config.interactionTimeoutMs,
    loadableImage,
    logger,
  })
  // A prompt sent from the DSH web UI, the CLI or another phone runs on the
  // same DSH session; a chat open on it here shows that turn (Hermex #1881).
  foreign = typeof host?.follow === 'function'
    ? createForeignTurns({
      host,
      hub,
      runner,
      sessions,
      infoOf: backendId => infoPayload(backend, backendId, host, fast),
      loadableImage,
      logger,
    })
    : undefined
  const speech = speechOverride ?? createSpeech({
    dir: config.dir,
    model: config.speechModel ?? DEFAULT_SPEECH_MODEL,
    voice: config.speechVoice ?? DEFAULT_SPEECH_VOICE,
    provider: config.speechProvider,
    listProviders: async () => (await host?.speechProviders?.()) ?? [],
    resolveKey: async ref => host?.credential?.(ref),
    hostSpeech: () => host?.textToSpeech?.(),
    logger,
  })
  // The app reads a chat's workers again on each of these; they carry no detail.
  const disposeSubagents = typeof host?.onSubagent === 'function'
    ? host.onSubagent((working, parentId) => { void announceSubagent(working, parentId).catch(() => {}) })
    : undefined

  /**
   * Tell the sockets showing a chat that a subagent under it started or stopped.
   * @param {boolean} working whether it started.
   * @param {string} parentId DSH id of the subagent's creator, itself maybe a subagent.
   * @returns {Promise<void>} resolves once sent.
   */
  async function announceSubagent(working, parentId) {
    if (connections.size === 0) return
    let top = parentId
    if ((foreign?.idsOf(top) ?? []).length === 0) {
      const rows = new Map((await host.listSessions({ includeSubagent: true })).map(row => [row.sessionId, row]))
      for (const seen = new Set(); rows.get(top)?.origin === 'subagent' && !seen.has(top);) {
        seen.add(top)
        top = rows.get(top).parentSessionId
      }
    }
    for (const id of foreign?.idsOf(top) ?? []) hub.publish(working ? 'subagent.start' : 'subagent.complete', {}, id)
  }

  const methods = createMethods({
    backend, hub, runner, requests, sessions, uploadsDir: uploads, botsDir: botFolders, host, foreign, bots, bumpRevision, logger, fast, speech,
    transcript: sessionId => messagePage(sessionId, new URL('http://gateway/?order=latest&limit=500')),
  })
  // Hermex tells an @mentioned agent to use message_agent, a Hermes host tool;
  // the facade registers it in DSH and delivers through the phone's own path.
  const messenger = createAgentMessenger({ sessions, bots, dispatch: methods.dispatch })
  const disposeAgentTool = typeof host?.agentTool === 'function'
    ? host.agentTool(input => messenger.send(input))
    : undefined

  /**
   * Directories the in-chat Files browser may read.
   *
   * The chat's folder is the boundary: DSH workspaces, the working folder of
   * every known session, and the folder a draft chat picked before its first
   * message. Hermex sends absolute host paths, so the fence is what turns "any
   * path the phone names" into "any path inside a folder this account chats in".
   * @returns {Promise<string[]>} roots.
   */
  async function fileRoots() {
    const roots = new Set()
    if (typeof config.defaultWorkspace === 'string' && config.defaultWorkspace.length > 0) {
      roots.add(config.defaultWorkspace)
    }
    try {
      const reply = await backend.call('GET', '/api/workspaces')
      for (const workspace of Array.isArray(reply.json?.workspaces) ? reply.json.workspaces : []) {
        if (typeof workspace?.path === 'string' && workspace.path.length > 0) roots.add(workspace.path)
      }
      if (typeof reply.json?.last === 'string' && reply.json.last.length > 0) roots.add(reply.json.last)
    } catch { /* the workspace list is advisory */ }
    try {
      const reply = await backend.call('GET', '/api/sessions', { query: { include_archived: 1 } })
      for (const row of Array.isArray(reply.json?.sessions) ? reply.json.sessions : []) {
        if (typeof row?.workspace === 'string' && row.workspace.length > 0) roots.add(row.workspace)
      }
    } catch { /* the session folders are advisory */ }
    for (const cwd of sessions.cwds()) roots.add(cwd)
    // Uploaded images/documents are readable by the app's preview and by the agent.
    roots.add(uploads)
    return [...roots]
  }

  // Never serve the facade's own state (internal token, password, drafts) or a
  // known secret directory, even if a workspace were created inside one.
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  // The global AGENTS.md is the agent's memory. It lives in $DSH_HOME, which the
  // file fence denies to the in-chat Files browser, so Memory reads it here
  // through a path allowlist rather than through /api/fs/*.
  const memoryHome = memoryHomeOverride ?? dshHome
  // App uploads live outside the facade state (which is fenced off) and outside
  // $DSH_HOME, so the app's preview and the agent can read them by absolute path.
  const fence = createPathFence({
    deny: [
      config.dir,
      dshHome,
      join(homedir(), '.ssh'),
      join(homedir(), '.aws'),
      join(homedir(), '.gnupg'),
    ],
  })

  /**
   * A tool row's image path when `/api/fs/download` would serve it, so the app
   * never draws an image it cannot load.
   * @param {string} path absolute path.
   * @param {Promise<string[]>} [roots] directories a client may read.
   * @returns {Promise<string|undefined>} the path, or undefined when it is missing or fenced off.
   */
  async function loadableImage(path, roots = fileRoots()) {
    try {
      const verdict = await fence.check(path, await roots)
      return verdict.ok === true ? path : undefined
    } catch {
      // A turn must not end because its picture could not be checked.
      return undefined
    }
  }

  /**
   * A session's working folder, for resolving a relative MEDIA path before the
   * fence sees it.
   * @param {string} sessionId client id.
   * @returns {Promise<string|undefined>} folder.
   */
  async function sessionCwd(sessionId) {
    const id = String(sessionId ?? '')
    if (id.length === 0) return undefined
    const draft = sessions.draft(id)
    if (draft !== undefined && typeof draft.cwd === 'string' && draft.cwd.length > 0) return draft.cwd
    try {
      const reply = await backend.call('GET', '/api/session', {
        query: { session_id: sessions.resolve(id), msg_limit: 1 },
      })
      const workspace = reply.json?.session?.workspace
      if (typeof workspace === 'string' && workspace.length > 0) return workspace
    } catch { /* the folder is advisory */ }
    return undefined
  }

  const files = createFileRoutes({ backend, fence, rootsOf: fileRoots, cwdOf: sessionCwd })

  /**
   * The deny-root check for Git rows and files: the state dir, `$DSH_HOME` and
   * the usual secret directories stay unreadable even when a repository root
   * contains them (a home-level dotfiles repo, for example).
   * @param {string} target absolute path.
   * @returns {Promise<boolean>} denied.
   */
  const gitGuard = target => fence.isDenied(target)

  /**
   * Resolve the repository a Git route may read, from the client's absolute path.
   *
   * The Git menu resolves the root from a chat folder, then names that root on
   * every read — and the root is normally *above* the chat folder. So a path is
   * accepted when it is inside a chat folder, or when it is the repository root
   * of one (an ancestor of an allowed folder that really is a git top-level).
   * A credential file is never served, and the state/secret directories stay
   * denied.
   * @param {string} requested client path.
   * @returns {Promise<{cwd?: string, root?: string, status?: number, detail?: string}>} scope.
   */
  async function gitScope(requested) {
    const target = String(requested ?? '').trim()
    if (target.length === 0) return { status: 400, detail: 'path required' }
    if (!target.startsWith('/')) return { status: 400, detail: 'path must be absolute' }
    const roots = await fileRoots()
    const verdict = await fence.check(target, roots)
    if (verdict.ok === true) return { cwd: verdict.path, root: await findGitRoot(verdict.path) }
    if (verdict.missing === true) return { status: 404, detail: 'Path not found' }
    if (verdict.sensitive === true) return { status: 403, detail: 'Access to sensitive files is not allowed' }
    // The repository root above a chat folder is the Git surface's boundary.
    let real
    try { real = await realpath(target) } catch { return { status: 404, detail: 'Path not found' } }
    if (await fence.isDenied(real)) return { status: 403, detail: 'Path is outside the session workspace' }
    // Compare realpaths: a chat folder under /tmp is reached through /private on
    // macOS, and the root git reports is the real path.
    const resolvedRoots = await Promise.all(roots
      .filter(root => typeof root === 'string' && root.length > 0)
      .map(root => realpath(root).catch(() => resolve(root))))
    const ancestor = resolvedRoots.some(root => root !== real && root.startsWith(real + sep))
    if (!ancestor) return { status: 403, detail: 'Path is outside the session workspace' }
    const root = await findGitRoot(real)
    if (root === undefined || resolve(root) !== real) {
      return { status: 403, detail: 'Path is outside the session workspace' }
    }
    return { cwd: real, root }
  }

  /** Password attempts per address, for the login rate limit. */
  const attempts = new Map()

  /**
   * Whether a login may be attempted from this address.
   * @param {string} address peer address.
   * @returns {boolean} allowed.
   */
  function loginAllowed(address) {
    const entry = attempts.get(address)
    if (entry === undefined) return true
    if (Date.now() - entry.first > 15 * 60 * 1000) { attempts.delete(address); return true }
    return entry.count < 5
  }

  /**
   * Record one failed login.
   * @param {string} address peer address.
   * @returns {void}
   */
  function noteFailure(address) {
    const now = Date.now()
    const entry = attempts.get(address)
    if (entry === undefined || now - entry.first > 15 * 60 * 1000) attempts.set(address, { first: now, count: 1 })
    else entry.count += 1
  }

  /**
   * Whether a request carries the signed-in cookie.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {boolean} signed in.
   */
  function isAuthed(req) {
    return facadeAuth.verifyCookie(readCookie(req, COOKIE_AT))
  }

  /**
   * Whether the connection arrived over TLS (a tailscale serve proxy says so).
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {boolean} secure.
   */
  function isSecure(req) {
    return String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https'
  }

  /**
   * The address the login rate limit is keyed on.
   *
   * Behind `tailscale serve` every request arrives from loopback, so keying on
   * the peer alone let one device's failed attempts lock out every client. A
   * forwarded client is trusted only when the peer is loopback, so a direct
   * client cannot spoof its way around the limit.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {string} address.
   */
  function loginAddress(req) {
    const peer = req.socket?.remoteAddress ?? 'unknown'
    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
    if (!loopback) return peer
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()
    return forwarded.length > 0 ? forwarded : peer
  }

  /**
   * Answer a login.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves when answered.
   */
  async function login(req, res) {
    const address = loginAddress(req)
    if (!loginAllowed(address)) { sendJson(res, 429, { detail: 'Too many attempts' }); return }
    const body = await readJson(req)
    if (facadeAuth.verifyPassword(body.password) !== true) {
      noteFailure(address)
      sendJson(res, 401, { detail: 'Unauthorized' })
      return
    }
    attempts.delete(address)
    const maxAge = config.tokenTtlSeconds
    const cookie = facadeAuth.issueCookie()
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': sessionCookies({ at: cookie, rt: cookie, maxAge, secure: isSecure(req) }),
    })
    res.end(JSON.stringify({ ok: true, next: '/' }))
  }

  /**
   * The session page for GET /api/sessions.
   * @param {URL} url request url.
   * @returns {Promise<object>} body.
   */
  async function sessionPage(url, profile = DEFAULT_PROFILE) {
    const archived = url.searchParams.get('archived') ?? 'exclude'
    const order = url.searchParams.get('order') ?? 'recent'
    // `?limit=0` is a legal page size (no rows); the old `|| 20` turned it into
    // the default. `sources` is CSV of source names, matched exactly, so a value
    // that merely contains "cron" no longer empties the whole list.
    const parsedLimit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10)
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 0), 100) : 20
    const parsedOffset = Number.parseInt(url.searchParams.get('offset') ?? '0', 10)
    const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0
    const sources = (url.searchParams.get('sources') ?? '').split(',').map(value => value.trim()).filter(Boolean)
    if (url.searchParams.get('scheduled') === '1' || sources.includes('cron')) {
      return { sessions: [], total: 0, limit, offset, storage: {} }
    }
    const reply = await backend.call('GET', '/api/sessions', { query: { include_archived: 1 } })
    if (reply.status !== 200) throw new Error('session list failed (HTTP ' + reply.status + ')')
    let rows = Array.isArray(reply.json?.sessions) ? reply.json.sessions : []
    // One profile's chats ("all": every profile's), never a hidden Bot Chat.
    rows = rows.filter(row => {
      const id = String(row?.session_id ?? row?.sessionId ?? '')
      if (sessions.isHidden(id)) return false
      return profile === 'all' || sessions.profileOf(id) === profile
    })
    if (archived === 'exclude') rows = rows.filter(row => row.archived !== true)
    else if (archived === 'only') rows = rows.filter(row => row.archived === true)
    if (order === 'created') {
      rows = [...rows].sort((left, right) => Number(left.created_at ?? 0) - Number(right.created_at ?? 0))
    } else {
      rows = [...rows].sort((left, right) =>
        Number(right.last_message_at ?? right.updated_at ?? 0) - Number(left.last_message_at ?? left.updated_at ?? 0))
    }
    const total = rows.length
    return {
      sessions: rows.slice(offset, offset + limit).map(row => {
        const shaped = sessionRowOf(row)
        return completeSessionRow({ ...shaped, profile: sessions.profileOf(shaped.id) })
      }),
      total,
      limit,
      offset,
      storage: {},
    }
  }

  /**
   * One page of a session's transcript.
   * @param {string} sessionId session id.
   * @param {URL} url request url.
   * @returns {Promise<object|null>} body, or null when the session is unknown.
   */
  /**
   * The runner key for a session id, including a promoted draft's alias.
   * A cold launch lists the stored DSH id while the live runner and event ring
   * still use the draft id the chat was opened with.
   * @param {string} sessionId requested id.
   * @returns {string|undefined} active key.
   */
  function liveKeyFor(sessionId) {
    if (runner.active.has(sessionId) || runner.starting.has(sessionId)) return sessionId
    for (const key of new Set([...runner.active.keys(), ...runner.starting])) {
      if (sessions.resolve(key) === sessionId) return key
    }
    return undefined
  }

  /**
   * Whether a display row carries real text Hermex can anchor a page on. A
   * synthesized tool row is never the anchor, even when its result has text.
   * @param {object} row display row.
   * @returns {boolean} visible.
   */
  function hasDisplayText(row) {
    if (row?.role === 'tool') return false
    const content = row?.content
    if (typeof content === 'string') return content.trim().length > 0
    if (!Array.isArray(content)) return false
    return content.some(part => part?.type === 'text'
      && typeof part.text === 'string' && part.text.trim().length > 0)
  }

  async function messagePage(sessionId, url) {
    // A chat the user has not sent in yet has no DSH session; its transcript is
    // empty rather than a 404, which the client would treat as a failed read.
    if (sessions.isDraft(sessionId) && sessions.resolve(sessionId) === sessionId) {
      return completeMessagePage({
        session_id: sessionId,
        profile: pageProfile(sessionId, url),
        messages: [],
        pagination: { limit: 0, offset: 0, order: 'latest', returned: 0 },
      })
    }
    const order = url.searchParams.get('order') === 'oldest' ? 'oldest' : 'latest'
    const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get('limit') ?? '500', 10) || 500, 1), 500)
    const offset = Math.max(Number.parseInt(url.searchParams.get('offset') ?? '0', 10) || 0, 0)
    const reply = await backend.call('GET', '/api/session', {
      query: { session_id: sessions.resolve(sessionId), msg_limit: config.historyWindow },
    })
    if (reply.status === 404) return null
    if (reply.status !== 200) throw new Error('session read failed (HTTP ' + reply.status + ')')
    const messages = Array.isArray(reply.json?.session?.messages) ? reply.json.session.messages : []
    // The facade folds a tool result into the top-level `tool_calls` array and
    // deliberately emits no `role:"tool"` rows. Hermex's canonical transcript
    // projection builds tool cards only from those rows, so a reopened chat
    // showed reasoning but no tool/code cards. Re-materialize one tool row per
    // call after its assistant row; the row carries the result snippet and the
    // call id the assistant row declared.
    const persistedCalls = Array.isArray(reply.json?.session?.tool_calls) ? reply.json.session.tool_calls : []
    const persistedIndex = new Map(persistedCalls.map((entry, index) => [String(entry?.tid ?? ''), index]))
    let imageRoots
    /**
     * A tool row's content. The client decodes no `image_path` on a stored row;
     * it looks for one inside a JSON result (ToolCallImage.swift), and still
     * shows `result` as the row's text (ToolCallDisplayFormatter.swift).
     * @param {string} text result text.
     * @param {string|undefined} image image path.
     * @returns {Promise<string>} content.
     */
    const toolContent = async (text, image) => {
      if (image === undefined) return text
      imageRoots ??= fileRoots()
      const path = await loadableImage(image, imageRoots)
      // Without any text the client would print the envelope's keys instead.
      return path === undefined ? text : JSON.stringify({ result: text.trim().length > 0 ? text : basename(path), image_path: path })
    }
    // Build the complete display-row list first: real transcript rows plus one
    // tool row after each assistant call. Hermex pages by *display rows*, not
    // by real messages, so slicing real messages first and appending tools
    // would make its next offset skip rows.
    const display = []
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      display.push(transcriptRowOf(message, index))
      if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue
      for (const call of message.tool_calls) {
        const callId = String(call?.id ?? call?.call_id ?? '')
        if (callId.length === 0) continue
        const callIndex = persistedIndex.get(callId)
        const persisted = callIndex === undefined ? undefined : persistedCalls[callIndex]
        const name = String(persisted?.name ?? call?.function?.name ?? '')
        let rowId = callIndex === undefined ? 0 : 2_000_000 + callIndex
        if (rowId === 0) {
          // A call whose result has not landed yet still gets a stable id.
          for (let offsetChar = 0; offsetChar < callId.length; offsetChar += 1) {
            rowId = (rowId * 31 + callId.charCodeAt(offsetChar)) % 900000
          }
          rowId += 3_000_000
        }
        display.push({
          role: 'tool',
          content: await toolContent(String(persisted?.snippet ?? ''), persisted?.image_path),
          id: rowId,
          row_id: rowId,
          timestamp: message.timestamp,
          tool_call_id: callId,
          tool_name: name,
          ...(persisted?.is_error === true ? { is_error: true } : {}),
        })
      }
    }
    // Cold open: the app has no replay cursor, the ring reports truncated, and
    // it rebuilds from this page instead. The facade's transcript can lag the
    // live turn (the current step's assistant message is not settled yet), so
    // append any active-turn tool rows still only in the event ring. Warm
    // reattach reads the same page after replaying the ring, so this is
    // idempotent by tool_call_id.
    const liveKey = liveKeyFor(sessionId)
    const turnFloor = liveKey === undefined ? undefined : hub.turnFloor(liveKey)
    if (liveKey !== undefined && turnFloor !== undefined) {
      const known = new Set(display.filter(row => row.role === 'tool').map(row => row.tool_call_id))
      const live = new Map()
      // Only the pinned turn: older tool events in the quiet ring belong to
      // settled turns and must not be re-attached to the current reply.
      for (const event of hub.since(liveKey, turnFloor - 1).events) {
        const payload = event.payload ?? {}
        const callId = String(payload.tool_id ?? '')
        if (callId.length === 0) continue
        if (event.type === 'tool.start') live.set(callId, { name: String(payload.name ?? ''), content: '', isError: false })
        if (event.type === 'tool.complete') {
          const entry = live.get(callId) ?? { name: '', content: '', isError: false }
          entry.content = String(payload.result ?? '')
          entry.isError = payload.is_error === true
          entry.image = payload.image_path
          live.set(callId, entry)
        }
      }
      for (const [callId, entry] of live) {
        if (known.has(callId)) continue
        let rowId = 4_000_000
        for (let offsetChar = 0; offsetChar < callId.length; offsetChar += 1) {
          rowId = (rowId * 31 + callId.charCodeAt(offsetChar)) % 900000
        }
        display.push({
          role: 'tool',
          content: await toolContent(entry.content, entry.image),
          id: rowId + 4_000_000,
          row_id: rowId + 4_000_000,
          timestamp: 0,
          tool_call_id: callId,
          tool_name: entry.name,
          ...(entry.isError ? { is_error: true } : {}),
        })
      }
    }
    const end = order === 'latest' ? Math.max(0, display.length - offset) : display.length
    let start = order === 'latest' ? Math.max(0, end - limit) : offset
    if (order === 'latest' && offset === 0 && !display.slice(start, end).some(hasDisplayText)) {
      // Keep at least one visible anchor in the newest page; tool rows alone
      // give Hermex's projection nothing to attach the cards to.
      for (let index = end - 1; index >= 0; index -= 1) {
        if (hasDisplayText(display[index])) { start = Math.min(start, index); break }
      }
    }
    const page = order === 'latest'
      ? display.slice(start, end)
      : display.slice(start, Math.min(start + limit, display.length))
    const pagination = { limit, offset, order, returned: page.length }
    // Older rows exist before this newest page. Paging stays by offset: there
    // is no cursor to hand out.
    if (order === 'latest') pagination.has_more = start > 0
    return completeMessagePage({
      session_id: sessionId,
      profile: pageProfile(sessionId, url),
      messages: page,
      pagination,
    })
  }

  /**
   * The profile a transcript page is stamped with: the one asked for, as
   * Hermes does (the Hermes app refuses a page stamped with another), else the
   * chat's own.
   * @param {string} sessionId session id.
   * @param {URL} url request url.
   * @returns {string} profile name.
   */
  function pageProfile(sessionId, url) {
    const asked = url.searchParams.get('profile')
    return typeof asked === 'string' && asked.length > 0 && asked !== 'all' ? asked : sessions.profileOf(sessionId)
  }

  /**
   * One session row for GET /api/sessions/{id}.
   * @param {string} sessionId session id.
   * @returns {Promise<object|null>} row, or null.
   */
  async function sessionRow(sessionId) {
    const draft = sessions.draft(sessionId)
    if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
      return sessionRowOf({
        session_id: sessionId,
        message_count: 0,
        ...(typeof draft.cwd === 'string' ? { workspace: draft.cwd } : {}),
        ...(typeof draft.title === 'string' ? { title: draft.title } : {}),
        created_at: draft.createdAt,
      })
    }
    const reply = await backend.call('GET', '/api/session', {
      query: { session_id: sessions.resolve(sessionId), msg_limit: 1 },
    })
    if (reply.status === 404) return null
    if (reply.status !== 200) throw new Error('session read failed (HTTP ' + reply.status + ')')
    const detail = reply.json?.session
    if (detail === null || typeof detail !== 'object') return null
    return { ...sessionRowOf(detail), id: String(sessionId) }
  }

  /**
   * The mutation snapshot a client reads before writing a session.
   * @param {string} sessionId client id.
   * @returns {Promise<object>} snapshot body.
   */
  async function mutationSnapshot(sessionId) {
    const draft = sessions.draft(sessionId)
    if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
      const revision = revisionOf(sessionId, draft.createdAt)
      revisions.set(sessionId, revision)
      return { session_id: sessionId, exists: true, runtime_revision: revision }
    }
    const reply = await backend.call('GET', '/api/session', {
      query: { session_id: sessions.resolve(sessionId), msg_limit: 1 },
    })
    const detail = reply.json?.session
    if (reply.status === 404 || detail === null || typeof detail !== 'object') {
      // The client reads exists:false as a 404 of its own; answering a made-up
      // revision would let it write to a session that is not there.
      return { session_id: sessionId, exists: false, runtime_revision: 0 }
    }
    const last = Number(detail.last_message_at ?? detail.updated_at)
    const revision = revisionOf(sessionId, Number.isFinite(last) ? last : 0)
    revisions.set(sessionId, revision)
    return { session_id: sessionId, exists: true, runtime_revision: revision }
  }

  /**
   * The write identity a PATCH may carry, and its error when only half is sent.
   * @param {object} body PATCH body.
   * @returns {{expectedRevision?: number, error?: string}} identity.
   */
  function writeIdentityOf(body) {
    const hasRequest = typeof body?.request_id === 'string' && body.request_id.length > 0
    const hasRevision = Number.isFinite(body?.expected_revision)
    if (hasRequest !== hasRevision) return { error: 'mutation_identity_required' }
    return hasRevision ? { expectedRevision: Math.floor(body.expected_revision) } : {}
  }

  /**
   * Apply one PATCH to a session through the facade's webui routes.
   * @param {string} sessionId session id.
   * @param {object} body patch body.
   * @returns {Promise<object>} reply body.
   */
  async function patchSession(sessionId, body) {
    // DeepSeek Harness has no unread flag. Refuse the whole body instead of
    // applying the rest and clearing a badge the host never remembered.
    if (typeof body.unread === 'boolean') throw new Error('unread is not supported by DeepSeek Harness')
    const draft = sessions.draft(sessionId)
    // An unpromoted draft has no DSH row to write; keep what the rename says and
    // apply it when the first prompt creates the session.
    if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
      const pending = {}
      if (typeof body.title === 'string' && body.title.trim().length > 0) {
        sessions.noteTitle(sessionId, body.title)
        pending.title = body.title
      }
      if (typeof body.pinned === 'boolean' || typeof body.archived === 'boolean') {
        // It is not in the store yet, so there is no row to pin or archive.
        throw new Error('a chat with no messages cannot be pinned or archived')
      }
      return Object.keys(pending).length > 0 ? pending : { ok: true }
    }
    const base = { session_id: sessions.resolve(sessionId) }
    // Every field the body names is applied, not just the first: a PATCH with a
    // title and a pin used to silently drop the pin.
    const applied = {}
    if (typeof body.title === 'string' && body.title.trim().length > 0) {
      const reply = await backend.call('POST', '/api/session/rename', { body: { ...base, title: body.title } })
      if (reply.json?.ok !== true) throw new Error(reply.json?.error ?? 'rename refused')
      applied.title = body.title
    }
    if (typeof body.pinned === 'boolean') {
      const reply = await backend.call('POST', '/api/session/pin', { body: { ...base, pinned: body.pinned } })
      if (reply.json?.ok !== true) throw new Error(reply.json?.error ?? 'pin refused')
      applied.pinned = body.pinned
    }
    if (typeof body.archived === 'boolean') {
      const reply = await backend.call('POST', '/api/session/archive', { body: { ...base, archived: body.archived } })
      if (reply.json?.ok !== true) throw new Error(reply.json?.error ?? 'archive refused')
      applied.archived = body.archived
    }
    return Object.keys(applied).length > 0 ? applied : { ok: true }
  }

  /**
   * Route one HTTP request.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:http').ServerResponse} res response.
   * @returns {Promise<void>} resolves when answered.
   */
  async function handle(req, res) {
    let url
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { sendJson(res, 400, { detail: 'Bad request' }); return }
    const path = url.pathname
    const method = req.method ?? 'GET'

    if (method === 'GET' && (path === '/api/health' || path === '/health')) {
      sendJson(res, 200, { status: 'ok', version: '0.22.5' })
      return
    }
    if (method === 'GET' && path === '/api/status') {
      sendJson(res, 200, statusBody({ installId, activeSessions: runner.active.size }))
      return
    }
    if (method === 'POST' && path === '/auth/password-login') {
      await login(req, res)
      return
    }
    if (method === 'POST' && path === '/auth/logout') {
      facadeAuth.revokeCookie?.(readCookie(req, COOKIE_AT))
      facadeAuth.revokeCookie?.(readCookie(req, COOKIE_RT))
      res.writeHead(302, {
        location: '/login',
        'set-cookie': [COOKIE_AT + '=; Path=/; Max-Age=0', COOKIE_RT + '=; Path=/; Max-Age=0', COOKIE_PROVIDER + '=; Path=/; Max-Age=0'],
      })
      res.end()
      return
    }
    if (!isAuthed(req)) { sendJson(res, 401, { detail: 'Unauthorized' }); return }

    if (method === 'GET' && path === '/api/auth/me') {
      sendJson(res, 200, meBody(Math.floor(Date.now() / 1000) + config.tokenTtlSeconds))
      return
    }
    if (method === 'POST' && path === '/api/auth/ws-ticket') {
      sendJson(res, 200, tickets.issue())
      return
    }
    if (method === 'GET' && path === '/api/auth/providers') {
      sendJson(res, 200, { providers: ['basic'], basic: { enabled: true } })
      return
    }
    if (method === 'GET' && path === '/api/profiles/active') {
      sendJson(res, 200, profilesActiveBody())
      return
    }
    if (method === 'GET' && path === '/api/profiles') {
      // Rows as Hermes sends them (`_profile_to_dict`); every field is
      // optional to Hermex (`ProfileSummary`), and the Hermes app requires them.
      sendJson(res, 200, {
        profiles: [
          httpProfileRow(DEFAULT_PROFILE, profileRow().path, true),
          ...bots.list().map(bot => httpProfileRow(bot.name, join(botFolders, bot.name), false)),
        ],
        active: DEFAULT_PROFILE,
        unfinished_deletes: [],
      })
      return
    }
    // Deleting a bot (both apps; never the main profile). Its chats stay in
    // DeepSeek Harness, out of the apps' lists.
    const profileMatch = /^\/api\/profiles\/([^/]+)$/.exec(path)
    if (profileMatch !== null && method === 'DELETE') {
      const name = decodeURIComponent(profileMatch[1])
      if (name === DEFAULT_PROFILE) { sendJson(res, 400, { detail: 'The main profile cannot be deleted' }); return }
      if (!bots.remove(name)) { sendJson(res, 404, { detail: 'Profile not found' }); return }
      sendJson(res, 200, { ok: true, name })
      return
    }
    if (method === 'GET' && path === '/api/config') {
      // Only the memory flags are read by the Memory screen; this host has no
      // user-profile store and no per-profile memory directory.
      sendJson(res, 200, {
        platform_hints: {},
        profile: profilesActiveBody().active,
        memory: {
          memory_enabled: true,
          user_profile_enabled: false,
          memory_char_limit: 200000,
          user_char_limit: 0,
        },
      })
      return
    }
    // Skills: the facade owns the catalogue, and this listener answers with the
    // bare array the Hermes client decodes rather than the webui {skills} envelope.
    if (method === 'GET' && path === '/api/skills') {
      const reply = await backend.call('GET', '/api/skills')
      if (reply.status !== 200 || !Array.isArray(reply.json?.skills)) {
        sendJson(res, reply.status === 200 ? 500 : reply.status, reply.json ?? { detail: 'Skill catalogue unavailable' })
        return
      }
      sendJson(res, 200, reply.json.skills.map(row => ({
        name: row?.name,
        description: row?.description,
        ...(typeof row?.category === 'string' ? { category: row.category } : {}),
        enabled: row?.enabled !== false,
      })))
      return
    }
    if (method === 'GET' && path === '/api/skills/content') {
      const reply = await backend.call('GET', '/api/skills/content', { query: Object.fromEntries(url.searchParams) })
      sendJson(res, reply.status, reply.json ?? { detail: 'Skill not found.' })
      return
    }
    if (method === 'PUT' && path === '/api/skills/toggle') {
      const body = await readJson(req)
      const reply = await backend.call('PUT', '/api/skills/toggle', { body })
      sendJson(res, reply.status, reply.json ?? { detail: 'Skills cannot be disabled on this host.' })
      return
    }
    // A composer image is staged under the uploads root; the app then names its
    // path in the vision-reference block, and prompt.submit turns it into a
    // native image part.
    if (method === 'POST' && path === '/api/chat/image-upload') {
      // A 20 MiB image is ~27 MiB of base64 before JSON; the route has its own
      // bound rather than the 4 MiB general request cap.
      const body = await readJson(req, 32 * 1024 * 1024)
      const decoded = decodeUpload(body.data_url, 20 * 1024 * 1024)
      if (decoded === null || !new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']).has(decoded.mime)) {
        sendJson(res, 400, { detail: 'data_url must be a base64 PNG, JPEG, WebP or GIF' })
        return
      }
      const extension = ({ 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' })[decoded.mime]
      // The leaf extension must follow the declared MIME, not the client name:
      // DSH compares the native part's media type with the decoded bytes.
      let leaf = sanitizeUploadName(body.filename, 'image')
      const suppliedExtension = extname(leaf).toLowerCase()
      if (new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']).has(suppliedExtension)) leaf = leaf.slice(0, -suppliedExtension.length)
      leaf = (leaf.length > 0 ? leaf : 'image') + extension
      await mkdir(uploads, { recursive: true, mode: 0o700 })
      const target = join(uploads, randomUUID() + '-' + leaf)
      await writeFile(target, decoded.bytes, { mode: 0o600 })
      sendJson(res, 200, { ok: true, path: target, name: basename(target), bytes: decoded.bytes.length, mime_type: decoded.mime })
      return
    }
    // Dictation: one complete recording in, the host's recognized text out.
    //
    // The phone records AAC in an m4a container, while DSH's speech Remote
    // validates one canonical shape before any provider runs: 16 kHz mono
    // PCM16 WAV. A compressed recording is therefore converted on the host
    // first (afconvert on macOS, else ffmpeg) and a host with no converter
    // refuses honestly; compressed bytes are never handed to the speech
    // controller to fail there, and no transcript is ever invented. WAV input
    // still passes through untouched, and a provider's empty string is
    // silence, which stays a real success.
    if (method === 'POST' && path === '/api/audio/transcribe') {
      const profile = url.searchParams.get('profile')
      // One profile exists; a phone names its chat's, so anything else is a
      // stale pairing rather than a recording to transcribe.
      if (profile !== null && profile.length > 0 && profile !== PROFILE_NAME) {
        sendJson(res, 404, { detail: 'Profile not found' })
        return
      }
      const body = await readJson(req, MAX_DICTATION_BODY_BYTES)
      const declared = typeof body.mime_type === 'string' ? body.mime_type.trim().toLowerCase() : ''
      const decoded = decodeUpload(body.data_url, MAX_DICTATION_BYTES)
      if (decoded === null) {
        sendJson(res, 400, { detail: 'data_url must be base64 audio under 25 MiB' })
        return
      }
      if (!decoded.mime.startsWith('audio/')) {
        sendJson(res, 400, { detail: 'data_url must name an audio media type' })
        return
      }
      if (declared.length > 0 && declared !== decoded.mime) {
        sendJson(res, 400, { detail: 'mime_type must match the data_url media type' })
        return
      }
      if (typeof host?.transcribe !== 'function') {
        sendJson(res, 400, { detail: 'Speech-to-text is not available on this host' })
        return
      }
      let recording = decoded.bytes
      if (!WAV_MIME_TYPES.has(decoded.mime)) {
        let converted
        try {
          converted = await convertAudio(decoded.bytes, { mime: decoded.mime })
        } catch (error) {
          if (error?.code === NO_CONVERTER_CODE) {
            sendJson(res, 400, { detail: 'Speech-to-text needs a WAV recording and this host has no audio converter' })
            return
          }
          // A host with no converter is an expected refusal; a converter that
          // ran and failed is worth a line, without the stack.
          if (error?.code !== NO_CONVERTER_CODE) {
            logger.warn?.('hermes-gateway: dictation conversion failed: ' + String(error?.message ?? error))
          }
          sendJson(res, 400, { detail: 'The recording could not be converted to WAV' })
          return
        }
        const bytes = Buffer.isBuffer(converted) ? converted : (converted instanceof Uint8Array ? Buffer.from(converted) : null)
        if (bytes === null || bytes.length === 0) {
          sendJson(res, 400, { detail: 'The recording could not be converted to WAV' })
          return
        }
        if (bytes.length > MAX_DICTATION_BYTES) {
          sendJson(res, 400, { detail: 'The converted recording is too large' })
          return
        }
        recording = bytes
      }
      try {
        const result = await host.transcribe({ audioBase64: recording.toString('base64') })
        // Only real recognized text may reach the composer: a host reply without
        // it is a failure, never an empty success that reads as silence.
        if (typeof result?.text !== 'string') {
          logger.warn?.('hermes-gateway: transcription returned no transcript')
          sendJson(res, 500, { detail: 'Transcription failed' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          transcript: result.text,
          ...(typeof result.provider === 'string' && result.provider.length > 0 ? { provider: result.provider } : {}),
        })
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : ''
        // The speech controller's two named failures are both refusals the
        // caller can act on: malformed/oversize audio and a provider that would
        // not transcribe it.
        if (code === 'speech/invalid-audio' || code === 'speech/transcription-failed') {
          sendJson(res, 400, { detail: String(error?.message ?? 'Transcription refused') })
          return
        }
        if (SPEECH_UNAVAILABLE_CODES.has(code)) {
          sendJson(res, 400, { detail: 'Speech-to-text is not available on this host' })
          return
        }
        logger.warn?.('hermes-gateway: transcription failed: ' + String(error?.stack ?? error))
        sendJson(res, 500, { detail: 'Transcription failed' })
      }
      return
    }
    // Spoken replies, one clip at a time: text in, a WAV data URL out. Redde's
    // "Say a test sentence" asks here and shows `provider`; its replies come
    // over /api/audio/speak-stream instead (see onUpgrade).
    if (method === 'POST' && path === '/api/audio/speak') {
      const profile = url.searchParams.get('profile')
      if (profile !== null && profile.length > 0 && profile !== PROFILE_NAME && bots.get(profile) === undefined) {
        sendJson(res, 404, { detail: 'Profile not found' })
        return
      }
      const body = await readJson(req)
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      if (text.length === 0 || text.length > MAX_SPEECH_CHARS) {
        sendJson(res, 400, { detail: text.length === 0 ? 'Text is required' : 'Text is too long to speak' })
        return
      }
      const gone = new AbortController()
      res.on('close', () => gone.abort())
      try {
        const { wav, provider } = await speech.speak(text, { signal: gone.signal })
        sendJson(res, 200, {
          ok: true,
          data_url: 'data:audio/wav;base64,' + wav.toString('base64'),
          mime_type: 'audio/wav',
          provider,
        })
      } catch (error) {
        if (gone.signal.aborted) return
        if (error instanceof SpeechError) { sendJson(res, error.statusCode, { detail: error.message }); return }
        logger.warn?.('hermes-gateway: speech failed: ' + String(error?.stack ?? error))
        sendJson(res, 502, { detail: 'The speech service could not be reached' })
      }
      return
    }
    // The Memory screen's managed file routes. Only the two paths its Profile
    // row turns into are served: MEMORY.md is the global AGENTS.md, USER.md is
    // absent. Nothing here opens the requested path, so no other file is reachable.
    if (method === 'GET' && path === '/api/files/read') {
      const kind = memoryKindOf(url.searchParams.get('path'))
      if (kind === null || kind === 'user') { sendJson(res, 404, { detail: 'Not Found' }); return }
      const content = await readMemoryText(memoryHome)
      if (content === null) { sendJson(res, 404, { detail: 'Not Found' }); return }
      sendJson(res, 200, { data_url: 'data:text/plain;base64,' + Buffer.from(content, 'utf8').toString('base64') })
      return
    }
    if (method === 'POST' && path === '/api/files/upload') {
      // The Memory screen saves MEMORY.md through this route; it is the global
      // AGENTS.md. USER.md and every other path keep the 404 they answer today,
      // and the requested path never names a file to open, so no other file is
      // writable. The body is the screen's own base64 text/plain data URL.
      let body
      try {
        body = await readJson(req)
      } catch {
        sendJson(res, 400, { detail: 'Memory file is too large' })
        return
      }
      // A body with no path at all is malformed, not a request for some other
      // file; a path that is merely not the managed MEMORY.md keeps its 404.
      if (typeof body.path !== 'string') { sendJson(res, 400, { detail: 'path must be the managed MEMORY.md path' }); return }
      if (memoryKindOf(body.path) !== 'memory') { sendJson(res, 404, { detail: 'Not Found' }); return }
      const bytes = decodeMemoryBody(body.data_url)
      if (bytes === null) {
        sendJson(res, 400, { detail: 'data_url must be a base64 text/plain file of at most 2 MiB' })
        return
      }
      // The Memory screen always overwrites; a caller that passes
      // overwrite:false asks for create-only, so an existing AGENTS.md is a
      // conflict rather than a silent replacement. The detail starts with the
      // managed name and carries no path, so the app shows it verbatim.
      if (body.overwrite === false && await memoryExists(memoryHome)) {
        sendJson(res, 409, { detail: 'MEMORY.md already exists; overwrite is required to replace it.' })
        return
      }
      await writeMemoryText(memoryHome, bytes)
      sendJson(res, 200, { ok: true })
      return
    }
    const soulMatch = /^\/api\/profiles\/([^/]+)\/soul$/.exec(path)
    if (soulMatch !== null) {
      const name = decodeURIComponent(soulMatch[1])
      const bot = bots.get(name)
      if (bot !== undefined) {
        if (method === 'GET') { sendJson(res, 200, { content: bot.soul, exists: bot.soul.length > 0 }); return }
        if (method === 'PUT') {
          const body = await readJson(req)
          if (typeof body?.content !== 'string') { sendJson(res, 400, { detail: 'content must be a string' }); return }
          bots.update(name, { soul: body.content })
          sendJson(res, 200, { ok: true, content: body.content })
          return
        }
        sendJson(res, 405, { detail: 'Method Not Allowed' })
        return
      }
      if (name !== profilesActiveBody().active) { sendJson(res, 404, { detail: 'Not Found' }); return }
      if (method === 'GET') { sendJson(res, 200, { content: '', exists: false }); return }
      if (method === 'PUT') {
        sendJson(res, 400, { detail: 'This host has no SOUL.md; memory lives in AGENTS.md.' })
        return
      }
      sendJson(res, 405, { detail: 'Method Not Allowed' })
      return
    }
    if (method === 'GET' && path === '/api/models') {
      const reply = await backend.call('GET', '/api/models')
      sendJson(res, 200, modelOptionsOf(reply.json ?? {}))
      return
    }
    if (method === 'GET' && path === '/api/commands') {
      const reply = await backend.call('GET', '/api/commands')
      sendJson(res, 200, commandsOf(reply.json ?? {}))
      return
    }
    // Hermex's Discover tab. Without DSH's plugin market this stays a 404, which
    // the app shows as "catalog isn't available".
    if (method === 'GET' && path === '/api/dashboard/plugins/catalog') {
      if (typeof host?.plugins?.marketIndexes !== 'function' || await host.plugins.marketIndexes() === undefined) {
        sendJson(res, 404, { detail: 'This host does not run the DSH plugin market' })
        return
      }
      let catalog
      try {
        catalog = await catalogOf(host.plugins)
      } catch (error) {
        logger.warn?.('hermes-gateway: no plugin index could be read: ' + String(error?.message ?? error))
        sendJson(res, 502, { detail: 'No plugin index could be read' })
        return
      }
      sendCompressed(req, res, catalog)
      return
    }
    // The in-chat Files browser. Every route fences the client's absolute path
    // against the chat folders before reading anything.
    if (method === 'GET' && path === '/api/fs/list') {
      const reply = await files.list(url)
      sendJson(res, reply.status, reply.body)
      return
    }
    if (method === 'GET' && path === '/api/fs/read-text') {
      const reply = await files.readText(url)
      sendJson(res, reply.status, reply.body)
      return
    }
    // Hermex's transcript media and Quick Look fetch /api/media (a Markdown
    // image's absolute path) and /api/file/raw directly. The façade has both;
    // here they are the same fenced download as the Files browser's.
    if (method === 'GET' && ['/api/fs/download', '/api/media', '/api/file/raw'].includes(path)) {
      const reply = await files.download(url, req.headers)
      if (reply.stream !== undefined) { await sendStream(res, reply); return }
      if (reply.bytes === undefined) { sendJson(res, reply.status, reply.body, reply.headers); return }
      res.writeHead(reply.status, reply.headers)
      res.end(reply.bytes)
      return
    }

    // The in-chat Git menu, read-only. The client resolves the repository root
    // from the chat folder, then names that root on every read.
    if (method === 'GET' && path === '/api/fs/git-root') {
      const target = String(url.searchParams.get('path') ?? '').trim()
      if (target.length === 0) { sendJson(res, 400, { detail: 'path required' }); return }
      if (!target.startsWith('/')) { sendJson(res, 400, { detail: 'path must be absolute' }); return }
      const verdict = await fence.check(target, await fileRoots())
      if (verdict.ok !== true) {
        if (verdict.missing === true) { sendJson(res, 200, { root: null }); return }
        sendJson(res, 403, {
          detail: verdict.sensitive === true
            ? 'Access to sensitive files is not allowed'
            : 'Path is outside the session workspace',
        })
        return
      }
      sendJson(res, 200, { root: (await findGitRoot(verdict.path)) ?? null })
      return
    }

    const gitRead = method === 'GET' && (
      path === '/api/git/status' ||
      path === '/api/git/branches' ||
      path === '/api/git/review/list' ||
      path === '/api/git/review/diff' ||
      path === '/api/git/file-diff' ||
      path === '/api/git/review/rev-parse' ||
      path === '/api/git/review/commit-context'
    )
    if (gitRead) {
      const scope = await gitScope(url.searchParams.get('path'))
      if (scope.status !== undefined) { sendJson(res, scope.status, { detail: scope.detail }); return }
      const root = scope.root
      try {
        if (path === '/api/git/status') {
          sendJson(res, 200, root === undefined ? null : await repoStatus(root, gitGuard))
          return
        }
        if (path === '/api/git/branches') {
          sendJson(res, 200, { branches: root === undefined ? [] : await branches(root) })
          return
        }
        if (path === '/api/git/review/rev-parse') {
          sendJson(res, 200, { sha: root === undefined ? null : await revParse(root, url.searchParams.get('ref') ?? undefined) })
          return
        }
        if (path === '/api/git/review/commit-context') {
          sendJson(res, 200, root === undefined
            ? { diff: '', recent: '', branch: null, truncated: false }
            : await commitContext(root, gitGuard))
          return
        }
        const file = url.searchParams.get('file') ?? ''
        const scopeName = url.searchParams.get('scope') ?? 'uncommitted'
        if (!['uncommitted', 'branch', 'lastTurn'].includes(scopeName)) {
          sendJson(res, 400, { detail: 'unknown scope' })
          return
        }
        if (path === '/api/git/review/list') {
          sendJson(res, 200, root === undefined
            ? { files: [], base: null }
            : await reviewList(root, scopeName, url.searchParams.get('base') ?? undefined, gitGuard))
          return
        }
        if (path === '/api/git/review/diff') {
          const staged = url.searchParams.get('staged') === 'true'
          sendJson(res, 200, {
            diff: root === undefined ? '' : await reviewDiff(root, {
              file, scope: scopeName, base: url.searchParams.get('base') ?? undefined, staged,
            }, gitGuard),
          })
          return
        }
        // /api/git/file-diff
        sendJson(res, 200, { diff: root === undefined ? '' : await fileDiff(root, file, gitGuard) })
        return
      } catch (error) {
        if (error instanceof GitRefusal) { sendJson(res, error.status, { detail: error.detail }); return }
        logger.warn?.('hermes-gateway: git read failed: ' + String(error?.message ?? error))
        sendJson(res, 400, { detail: 'git read failed' })
        return
      }
    }

    // Git writes. Every one is refused while any turn is running: staging or
    // committing under a live agent can race its own edits, and the client's
    // idle check is only a hint.
    const gitWrite = method === 'POST' && (
      path === '/api/git/review/stage' ||
      path === '/api/git/review/unstage' ||
      path === '/api/git/review/revert' ||
      path === '/api/git/review/commit' ||
      path === '/api/git/review/push' ||
      path === '/api/git/review/create-pr' ||
      path === '/api/git/branch/switch'
    )
    if (gitWrite) {
      if (runner.active.size > 0) {
        sendJson(res, 409, { detail: 'A turn is running; wait for it to finish before changing git' })
        return
      }
      const body = await readJson(req)
      const scope = await gitScope(body.path)
      if (scope.status !== undefined) { sendJson(res, scope.status, { detail: scope.detail }); return }
      if (scope.root === undefined) { sendJson(res, 400, { detail: 'not a git repository' }); return }
      const root = scope.root
      try {
        if (path === '/api/git/review/stage') {
          await stageFile(root, body.file, gitGuard)
          sendJson(res, 200, { ok: true, git: await repoStatus(root, gitGuard) })
          return
        }
        if (path === '/api/git/review/unstage') {
          await unstageFile(root, body.file, gitGuard)
          sendJson(res, 200, { ok: true, git: await repoStatus(root, gitGuard) })
          return
        }
        if (path === '/api/git/review/revert') {
          await revertFile(root, body.file, gitGuard)
          sendJson(res, 200, { ok: true, git: await repoStatus(root, gitGuard) })
          return
        }
        if (path === '/api/git/review/commit') {
          sendJson(res, 200, await commitRepo(root, { message: body.message, push: body.push === true }, gitGuard))
          return
        }
        if (path === '/api/git/review/push') {
          sendJson(res, 200, await pushRepo(root, gitGuard))
          return
        }
        if (path === '/api/git/review/create-pr') {
          // Pushes the branch, then `gh pr create --fill`; see createPullRequest.
          sendJson(res, 200, await createPullRequest(root, gitGuard))
          return
        }
        sendJson(res, 200, await switchBranch(root, body.branch, gitGuard))
        return
      } catch (error) {
        if (error instanceof GitRefusal) { sendJson(res, error.status, { detail: error.detail }); return }
        logger.warn?.('hermes-gateway: git write failed: ' + redactGhText(String(error?.message ?? error)))
        sendJson(res, 400, { detail: 'git write failed' })
        return
      }
    }
    // The gh-backed reads. ship-info answers `{ghReady, pr}` for the named
    // repository, fenced like the other Git reads; Hermex treats any failure as
    // "gh not ready" (HermesGitClient.swift:396-404), so an unexpected error
    // answers that instead of a 400. gh-auth takes an optional `path`; without
    // one it reports the host's gh against github.com.
    if (method === 'GET' && path === '/api/git/review/ship-info') {
      const scope = await gitScope(url.searchParams.get('path'))
      if (scope.status !== undefined) { sendJson(res, scope.status, { detail: scope.detail }); return }
      if (scope.root === undefined) { sendJson(res, 200, { ghReady: false, pr: null }); return }
      try {
        sendJson(res, 200, await shipInfo(scope.root))
      } catch (error) {
        logger.warn?.('hermes-gateway: ship-info failed: ' + redactGhText(String(error?.message ?? error)))
        sendJson(res, 200, { ghReady: false, pr: null })
      }
      return
    }
    if (method === 'GET' && path === '/api/git/gh-auth') {
      let root
      if (url.searchParams.has('path')) {
        const scope = await gitScope(url.searchParams.get('path'))
        if (scope.status !== undefined) { sendJson(res, scope.status, { detail: scope.detail }); return }
        root = scope.root
      }
      sendJson(res, 200, await ghAuthStatus(root))
      return
    }
    // Everything else under /api/git/ is refused with a reason.
    if (path.startsWith('/api/git/')) {
      if (path === '/api/git/worktrees') { sendJson(res, 200, { worktrees: [] }); return }
      sendJson(res, 400, { detail: 'Git writes are not supported by this DeepSeek Harness host yet' })
      return
    }

    if (method === 'GET' && path === '/api/sessions') {
      // `profile=` names whose chats to list, as on Hermes; a bot's list is its
      // own chats, never the main profile's under the bot's name.
      const profile = url.searchParams.get('profile') ?? DEFAULT_PROFILE
      if (profile !== 'all' && profile !== DEFAULT_PROFILE && !bots.has(profile)) {
        sendJson(res, 200, { sessions: [], total: 0, limit: 0, offset: 0, storage: {} })
        return
      }
      sendJson(res, 200, await sessionPage(url, profile))
      return
    }
    // The cross-profile list (Hermes 0.21+): Redde reads it with All Profiles
    // on (`profile=all`) and for a profile's archived chats. DSH has the one
    // profile, so `all` and `default` are the ordinary list; any other name has
    // no sessions.
    if (method === 'GET' && path === '/api/profiles/sessions') {
      const profile = url.searchParams.get('profile') ?? 'all'
      if (profile !== 'all' && !bots.has(profile)) {
        sendJson(res, 200, { sessions: [], total: 0, limit: 0, offset: 0, storage: {} })
        return
      }
      sendJson(res, 200, await sessionPage(url, profile))
      return
    }
    if (method === 'POST' && path === '/api/sessions/import') {
      sendJson(res, 400, { detail: 'Session import is not supported by DeepSeek Harness' })
      return
    }

    const messagesMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path)
    if (method === 'GET' && messagesMatch !== null) {
      const body = await messagePage(decodeURIComponent(messagesMatch[1]), url)
      if (body === null) { sendJson(res, 404, { detail: 'Session not found' }); return }
      sendJson(res, 200, body)
      return
    }
    const exportMatch = /^\/api\/sessions\/([^/]+)\/export$/.exec(path)
    if (method === 'GET' && exportMatch !== null) {
      const sessionId = decodeURIComponent(exportMatch[1])
      if (sessions.isDraft(sessionId) && sessions.resolve(sessionId) === sessionId) {
        sendJson(res, 404, { detail: 'This chat has no transcript yet' })
        return
      }
      const reply = await backend.call('GET', '/api/session/export', {
        query: { session_id: sessions.resolve(sessionId), format: url.searchParams.get('format') ?? 'json' },
        accept: '*/*',
      })
      if (reply.status !== 200) { sendJson(res, reply.status, { detail: 'Export failed' }); return }
      res.writeHead(200, {
        'content-type': reply.headers.get('content-type') ?? 'application/json',
        'content-disposition': reply.headers.get('content-disposition') ?? 'attachment; filename="hermes-' + sessionId + '.json"',
        'content-length': Buffer.byteLength(reply.text),
      })
      res.end(reply.text)
      return
    }
    if (path.startsWith('/api/analytics/')) {
      const query = Object.fromEntries(url.searchParams)
      const reply = await backend.call('GET', path, { query })
      sendJson(res, reply.status, reply.json ?? { detail: 'Analytics unavailable' })
      return
    }
    // Redde's Tasks screen reads Hermes's job blueprints, and Settings → Agent →
    // Tools the Dashboard's toolsets. DSH has neither: empty lists, so the
    // screens open, and a write is a plain refusal instead of a 404.
    if (path === '/api/cron/blueprints') {
      if (method === 'GET') { sendJson(res, 200, { blueprints: [] }); return }
    }
    if (path === '/api/cron/blueprints/instantiate') {
      sendJson(res, 400, { detail: 'DeepSeek Harness has no task blueprints' })
      return
    }
    // Redde's Settings -> Agent -> Gateway: DSH's built-in MCP manager only.
    if (path === '/api/mcp/servers' || path.startsWith('/api/mcp/servers/')) {
      if (typeof host?.mcpServers !== 'function') { sendJson(res, 404, { detail: 'MCP servers are not available on this host' }); return }
      if (method === 'GET' && path === '/api/mcp/servers') { sendJson(res, 200, await host.mcpServers()); return }
      const mcpMatch = /^\/api\/mcp\/servers\/([^/]+)\/(enabled|test)$/.exec(path)
      if (mcpMatch !== null) {
        const name = decodeURIComponent(mcpMatch[1])
        if (mcpMatch[2] === 'enabled' && method === 'PUT') {
          const body = await readJson(req)
          if (typeof body?.enabled !== 'boolean') { sendJson(res, 400, { detail: 'enabled must be true or false' }); return }
          const outcome = await host.setMcpServerEnabled(name, body.enabled)
          if (outcome.ok !== true) { sendJson(res, outcome.status ?? 400, { detail: outcome.reason }); return }
          sendJson(res, 200, { ok: true, name, enabled: body.enabled })
          return
        }
        if (mcpMatch[2] === 'test' && method === 'POST') { sendJson(res, 200, await host.probeMcpServer(name)); return }
      }
      sendJson(res, 404, { detail: 'Not found' })
      return
    }
    if (path === '/api/tools/toolsets' && method === 'GET') { sendJson(res, 200, []); return }
    if (path.startsWith('/api/tools/toolsets/')) {
      sendJson(res, 400, { detail: 'DeepSeek Harness has no toolsets to switch' })
      return
    }
    if (path === '/api/cron' || path.startsWith('/api/cron/')) {
      // Tasks/cron is one mapping, done by the facade (which also serves the
      // Legacy listener's future callers), so the gateway only forwards it.
      const query = {}
      for (const [key, value] of url.searchParams) query[key] = value
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readJson(req)
      const reply = await backend.call(method, path, {
        query,
        ...(body === undefined ? {} : { body }),
      })
      sendJson(res, reply.status, reply.json ?? { detail: 'Task operation failed' })
      return
    }
    if (method === 'GET' && path === '/api/sessions/search') {
      // The facade builds the host result rows (id, title, snippet, recency) and
      // the Legacy session rows in one reply; Hermex reads `results`.
      const query = {}
      for (const [key, value] of url.searchParams) query[key] = value
      const reply = await backend.call('GET', '/api/sessions/search', { query })
      if (reply.status !== 200) { sendJson(res, 500, { detail: 'Search failed' }); return }
      sendJson(res, 200, { results: Array.isArray(reply.json?.results) ? reply.json.results : [] })
      return
    }
    if (method === 'GET' && path === '/api/sessions/stats') {
      // Unimplemented collection endpoint: a plain 404 (the row regex below would
      // report "Session not found" for a session literally named "stats").
      sendJson(res, 404, { detail: 'Not Found' })
      return
    }
    const snapshotMatch = /^\/api\/sessions\/([^/]+)\/mutation-snapshot$/.exec(path)
    if (snapshotMatch !== null) {
      if (method !== 'GET') { sendJson(res, 405, { detail: 'Method Not Allowed' }); return }
      const sessionId = decodeURIComponent(snapshotMatch[1])
      sendJson(res, 200, await mutationSnapshot(sessionId))
      return
    }
    const rowMatch = /^\/api\/sessions\/([^/]+)$/.exec(path)
    if (rowMatch !== null) {
      const sessionId = decodeURIComponent(rowMatch[1])
      if (method === 'GET') {
        const row = await sessionRow(sessionId)
        if (row === null) { sendJson(res, 404, { detail: 'Session not found' }); return }
        sendJson(res, 200, row)
        return
      }
      if (method === 'PATCH') {
        const body = await readJson(req)
        // The client's write fence: a snapshot read before the write, then a
        // request_id and expected_revision on the PATCH. A write without them is
        // an older client and is applied bare, as it was before the fence.
        const identity = writeIdentityOf(body)
        if (identity.error !== undefined) { sendJson(res, 409, { detail: identity.error }); return }
        if (identity.expectedRevision !== undefined) {
          const current = await sessionRevision(sessionId)
          if (identity.expectedRevision !== current) {
            // "This session changed on the server. Try again." on the phone.
            sendJson(res, 409, { detail: 'revision_conflict' })
            return
          }
        }
        try {
          const result = await patchSession(sessionId, body)
          bumpRevision(sessionId)
          sendJson(res, 200, result)
        } catch (error) {
          sendJson(res, 400, { detail: String(error?.message ?? error) })
        }
        return
      }
      if (method === 'DELETE') {
        try {
          await methods.dispatch('session.delete', { session_id: sessionId })
          sendJson(res, 200, { ok: true })
        } catch (error) {
          sendJson(res, error?.code === 4023 ? 409 : 400, { detail: String(error?.message ?? error) })
        }
        return
      }
    }

    sendJson(res, 404, { detail: 'Not Found' })
  }

  /**
   * Build one HTTP listener with the shared handlers.
   * @returns {import('node:http').Server} server.
   */
  function makeServer() {
    const instance = createServer((req, res) => {
      void handle(req, res).catch(error => {
        logger.warn?.('hermes-gateway: ' + String(error?.stack ?? error))
        const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500
        try { sendJson(res, status, { detail: status === 413 ? 'Body too large' : 'Internal error' }) } catch { /* answered */ }
      })
    })
    instance.on('upgrade', onUpgrade)
    return instance
  }

  /**
   * Handle one WebSocket upgrade.
   * @param {import('node:http').IncomingMessage} req request.
   * @param {import('node:net').Socket} socket raw socket.
   * @param {Buffer} head bytes past the request head.
   * @returns {void}
   */
  function onUpgrade(req, socket, head) {
    const connection = acceptUpgrade(req, socket, head, {
      authorize: ticket => tickets.redeem(ticket),
      rejectStatus: 401,
    })
    if (connection === undefined) return
    // The speech socket carries one reply's audio, never JSON-RPC.
    if (String(req.url).split('?')[0] === '/api/audio/speak-stream') {
      connections.add(connection)
      connection.on('close', () => connections.delete(connection))
      serveSpeechSocket(connection, speech, logger)
      return
    }
    connections.add(connection)
    hub.attach(connection)
    connection.on('close', () => {
      connections.delete(connection)
      foreign?.release(connection)
    })
    connection.sendJson({
      jsonrpc: '2.0',
      method: 'event',
      params: {
        type: 'gateway.ready',
        seq: 0,
        payload: {
          replay_epoch: replayEpoch,
          session_authority: false,
          protocol: 'hermes-gateway-v1',
          server_version: '0.22.5',
        },
      },
    })
    connection.on('message', text => { void onFrame(connection, text) })
  }

  const server = makeServer()

  /**
   * Handle one inbound socket frame.
   * @param {object} connection websocket connection.
   * @param {string} text frame text.
   * @returns {Promise<void>} resolves once answered.
   */
  async function onFrame(connection, text) {
    let frame
    try { frame = JSON.parse(text) } catch { return }
    if (frame === null || typeof frame !== 'object') return
    // A JSON-RPC response to a server-to-client request. It settles the request
    // and withdraws it, exactly as the request.answer/approval.respond path does;
    // leaving the cancel frame out left the card to a timeout on the other side.
    if (typeof frame.method !== 'string') {
      // An error is one client failing to show the card, not an answer: the host
      // still waits, so the card stays open for another client or a reattach.
      if (frame.id !== undefined && frame.result !== undefined && frame.result !== null) {
        requests.resolve(String(frame.id), frame.result, 'resolved')
      }
      return
    }
    if (frame.method === 'client.capabilities' && frame.params?.server_requests === true) {
      serverRequests.add(connection)
    }
    if (frame.id === undefined) return
    // Before the dispatch: a prompt publishes its first frames before it answers.
    hub.follow(connection, frame.params?.session_id)
    try {
      const result = await methods.dispatch(frame.method, frame.params ?? {})
      // A new or branched chat is named by the reply.
      hub.follow(connection, result?.session_id)
      connection.sendJson({ jsonrpc: '2.0', id: frame.id, result })
      noteOpened(connection, frame.method, frame.params ?? {}, result)
    } catch (error) {
      connection.sendJson({
        jsonrpc: '2.0',
        id: frame.id,
        error: {
          code: Number.isInteger(error?.rpcCode) ? error.rpcCode : -32000,
          message: String(error?.message ?? error),
        },
      })
    }
  }

  /**
   * Keep the foreign-turn follower in step with the chats a socket has open.
   *
   * A chat attaches with `session.resume` (`HermesConversation.swift:195`), and
   * a new chat starts from `session.create`, so those open a session on this
   * socket. A draft gets its DSH session on its first `prompt.submit`, which is
   * when it can be followed. The follow starts after the reply, so its frames
   * come after the resume snapshot the chat begins from.
   *
   * @param {object} connection websocket connection.
   * @param {string} method method name.
   * @param {object} params request params.
   * @param {object} result reply.
   * @returns {void}
   */
  function noteOpened(connection, method, params, result) {
    if (foreign === undefined) return
    if (method === 'session.resume' || method === 'session.create') {
      const id = String(result?.session_id ?? params.session_id ?? '')
      if (id.length > 0) foreign.open(connection, id)
    } else if (method === 'prompt.submit') {
      foreign.refresh(String(params.session_id ?? ''))
    }
  }

  const activeServers = []

  const gateway = {
    installId,
    replayEpoch,
    hub,
    speech,
    runner,
    methods,
    requests,
    backend,
    /**
     * Start listening.
     * @returns {Promise<{host: string, port: number}>} bound address.
     */
    async listen() {
      const hosts = [config.gatewayBindHost]
      if (config.gatewayLanHost === 'auto') {
        for (const entries of Object.values(networkInterfaces())) {
          for (const entry of entries ?? []) {
            if (entry.internal) continue
            if (String(entry.family) !== 'IPv4' && String(entry.family) !== '4') continue
            if (!hosts.includes(entry.address)) hosts.push(entry.address)
          }
        }
      } else if (typeof config.gatewayLanHost === 'string' && !hosts.includes(config.gatewayLanHost)) {
        hosts.push(config.gatewayLanHost)
      }
      let first
      try {
        for (const host of hosts) {
          const instance = host === config.gatewayBindHost ? server : makeServer()
          const port = await new Promise((resolve, reject) => {
            instance.once('error', reject)
            instance.listen(config.gatewayPort, host, () => {
              const bound = instance.address()
              resolve(bound !== null && typeof bound === 'object' ? bound.port : config.gatewayPort)
            })
          })
          activeServers.push(instance)
          if (first === undefined) first = { host, port }
        }
      } catch (error) {
        // One host in gatewayLanHost can be stale or unroutable (EADDRNOTAVAIL).
        // A half-bound gateway would keep serving on the addresses that worked
        // while apply() reports the mount failed, so release every one.
        for (const instance of activeServers.splice(0)) {
          try { instance.close() } catch { /* already closed */ }
        }
        throw error
      }
      return first
    },
    /**
     * Stop listening and drop every connection.
     * @returns {Promise<void>} resolves when closed.
     */
    close() {
      disposeSoul?.()
      disposeSubagents?.()
      disposeAgentTool?.()
      runner.dispose()
      foreign?.dispose()
      changes.dispose()
      for (const connection of connections) {
        try { connection.close(1001, 'server stopping') } catch { /* already gone */ }
      }
      connections.clear()
      return Promise.all(activeServers.map(instance => new Promise(resolve => {
        instance.close(() => resolve())
        instance.closeAllConnections?.()
      }))).then(() => undefined)
    },
    /** Session ids with a turn running. */
    get activeSessions() { return runner.active.size },
  }

  return gateway
}
