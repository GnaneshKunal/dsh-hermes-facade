/**
 * Runs one chat turn against the facade's SSE stream and republishes it as the
 * Hermes event vocabulary.
 *
 * The facade already did the hard mapping (DSH assistant-stream chunks, tool
 * calls, approvals, clarify, turn outcome). This module only renames and
 * re-shapes its frames, and owns the reverse requests for approvals and
 * clarifications.
 *
 * @module dsh-hermes-facade/src/hermes/turn
 */

import { DEFAULT_INTERACTION_TIMEOUT_MS } from '../config.mjs'
import { approvalInfoOf, readPreset, withoutApprovals } from './approvals.mjs'
import { publishSessionsChanged } from './events.mjs'
import { TERMINAL_BACKEND } from './protocol.mjs'
import { usageOf } from './shapes.mjs'

/**
 * The notice key a failed compaction is shown under. One key per session, so
 * a second failure replaces the first in place and a committed compaction
 * withdraws it with one `notification.clear`.
 */
export const COMPACTION_FAILED_KEY = 'compaction.failed'

/** Longest first line of an error drawn in a notice; the rest is its `detail`. */
const NOTICE_LINE_MAX = 200

/**
 * Parse an SSE data payload.
 * @param {string} data raw data.
 * @returns {object} parsed object, or {}.
 */
function jsonOf(data) {
  try {
    const value = JSON.parse(data)
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/**
 * The live state a session.info frame must carry: the composer restores its
 * model and effort chips from it, and a missing field clears them.
 *
 * @param {object} backend facade client.
 * @param {string} sessionId session id.
 * @param {object} [host] host adapter, for the permission preset.
 * @param {object} [fast] Fast switch (`fast.mjs`); `fast` is left out when it cannot tell.
 * @returns {Promise<object>} info fields without `running`.
 */
export async function infoPayload(backend, sessionId, host, fast) {
  // The Files/Git entries appear only when the host names a local backend.
  const info = { session_id: sessionId, terminal_backend: TERMINAL_BACKEND }
  try {
    const list = await backend.call('GET', '/api/sessions', { query: { include_archived: 1 } })
    const rows = Array.isArray(list.json?.sessions) ? list.json.sessions : []
    const row = rows.find(entry => String(entry?.session_id ?? entry?.sessionId ?? '') === sessionId)
    if (row !== undefined) {
      if (typeof row.model === 'string' && row.model.length > 0) info.model = row.model
      if (typeof row.model_provider === 'string' && row.model_provider.length > 0) info.provider = row.model_provider
      if (typeof row.title === 'string' && row.title.length > 0) info.title = row.title
      if (typeof row.workspace === 'string' && row.workspace.length > 0) info.cwd = row.workspace
    }
  } catch { /* the state is advisory; the turn still runs */ }
  // A session that has never picked a model has no modelSelection projection,
  // so its row names none and the composer's chip would be blank. It still runs
  // on the catalog's default, which is what the picker already shows.
  if (info.model === undefined || info.provider === undefined) {
    try {
      const models = await backend.call('GET', '/api/models')
      if (info.model === undefined && typeof models.json?.default_model === 'string' && models.json.default_model.length > 0) {
        info.model = models.json.default_model
      }
      if (info.provider === undefined && typeof models.json?.active_provider === 'string' && models.json.active_provider.length > 0) {
        info.provider = models.json.active_provider
      }
    } catch { /* the catalog is advisory */ }
  }
  try {
    const reasoning = await backend.call('GET', '/api/reasoning', { query: { session_id: sessionId } })
    const effort = reasoning.json?.effective_effort ?? reasoning.json?.effort
    if (typeof effort === 'string' && effort.length > 0) info.reasoning_effort = effort
  } catch { /* the effort is advisory */ }
  Object.assign(info, approvalInfoOf(await readPreset(host, sessionId)))
  const on = await fast?.read(sessionId, info.provider)
  if (typeof on === 'boolean') Object.assign(info, fastInfoOf(on))
  return info
}

/**
 * Fast as Hermes reports it: the switch and the tier behind it
 * (`priority` when on, empty for normal).
 * @param {boolean} on whether Fast is on.
 * @returns {{fast: boolean, service_tier: string}} info fields.
 */
export function fastInfoOf(on) {
  return { fast: on, service_tier: on ? 'priority' : '' }
}

/**
 * Create the turn runner.
 * @param {object} options options.
 * @param {object} options.backend facade client.
 * @param {object} options.hub event hub.
 * @param {Function} options.requestClient reverse-request sender.
 * @param {object} [options.host] host adapter, for the permission preset.
 * @param {(sessionId: string) => string} [options.resolveBackendSession] client id -> DSH id.
 * @param {(sessionId: string) => void} [options.onSettled] called when a turn settles.
 * @param {(sessionId: string) => boolean} [options.externalBusy] whether a turn
 *   another client started is running on the session, so a prompt must wait.
 * @param {(id: string) => string[]} [options.aliasesOf] other ids the same chat is open on.
 * @param {number} [options.interactionTimeoutMs] how long a card waits; 0 never expires it.
 * @param {(path: string) => Promise<string|undefined>} [options.loadableImage] the
 *   path when the app may download it, for a tool row's `image_path`.
 * @param {object} [options.logger] logger.
 * @param {() => number} [options.now] epoch seconds.
 * @returns {object} runner.
 */
export function createTurnRunner({
  backend,
  hub,
  requestClient,
  host,
  fast,
  resolveBackendSession = id => id,
  onSettled,
  externalBusy = () => false,
  aliasesOf = () => [],
  interactionTimeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS,
  loadableImage = async () => undefined,
  logger = console,
  now = () => Math.floor(Date.now() / 1000),
}) {
  /** @type {Map<string, {streamId: string, controller: AbortController, startedAt: number, info: object}>} */
  const active = new Map()
  /** Prompts submitted while the session already had a turn, oldest first. */
  const queued = new Map()
  /**
   * Sessions whose start is in flight: accepted, not yet live. The set both
   * closes the race two concurrent submits had and is the wire's starting
   * state, so a status read during the gap draws Working instead of nothing.
   */
  const starting = new Set()
  /**
   * Sessions showing the failed-compaction notice, so the next compaction that
   * commits can withdraw it. Process memory only: a restart starts a new replay
   * epoch, and the client drops a previous epoch's notices on its own.
   */
  const compactionNotices = new Set()
  /**
   * How many turns this runner has started per client id. The foreign-turn
   * follower (`foreign.mjs`) watches the same DSH session and must tell the
   * phone's own turn from another client's; a turn is the runner's when it
   * starts while the runner is starting or running one whose serial the
   * follower has not claimed yet. A stale `active` entry left between DSH's
   * `turn/end` and this pump's `finally` therefore cannot claim the next turn.
   * @type {Map<string, number>}
   */
  const serials = new Map()

  /**
   * The id a session's turn runs under.
   *
   * A chat created here runs under its draft id, but a phone that reopens it
   * from the list names the stored DSH id. Both are one conversation, so a
   * prompt or a Stop sent under either must reach the same turn.
   * @param {string} sessionId client id.
   * @returns {string} the live turn's key, or the id itself when none runs.
   */
  function keyOf(sessionId) {
    if (active.has(sessionId) || starting.has(sessionId)) return sessionId
    const backendId = resolveBackendSession(sessionId)
    for (const key of new Set([...active.keys(), ...starting])) {
      if (resolveBackendSession(key) === backendId) return key
    }
    return sessionId
  }

  /**
   * Publish one frame of a runner turn under every id the chat is open on.
   * @param {string} type event type.
   * @param {object} payload payload.
   * @param {string} sessionId the turn's key.
   * @returns {void}
   */
  function emit(type, payload, sessionId) {
    hub.publish(type, payload, sessionId)
    for (const id of aliasesOf(sessionId)) {
      hub.publish(type, payload.session_id === sessionId ? { ...payload, session_id: id } : payload, id)
    }
  }

  /**
   * Republish one DSH compaction bracket as the host's compaction vocabulary.
   *
   * Hermex 2.5.0 reads compaction from `status.update`, not from a notice
   * (`HermesChatTurnCoordinator.swift:1083-1095`): `kind:"compacting"` turns
   * the tail row into "Compacting context · 1m 3s", and `kind:"compacted"`
   * returns it to "Working for …". The client also ends the label on the
   * turn's next output and on `message.complete`, so a start whose end never
   * arrives cannot leave it stuck.
   *
   * A compaction whose end carries DSH's error chain still ends the label, and
   * the failure is shown as a standing warning notice, which is what DSH's own
   * chat does with the same field (an error status row on the compaction).
   * The notice uses the shape `HermesHostNotices.show` decodes
   * (`HermesChatRequests.swift:593-619`): `key` identifies it, `text` is the
   * one line drawn, `level` `warn` reads as a warning, `detail` opens the full
   * error chain on a tap. It carries no `kind:"ttl"`, so a replay restores it
   * until the next committed compaction clears it by `key`.
   *
   * @param {string} sessionId session id.
   * @param {object} data facade `compaction` payload `{phase, error?}`.
   * @returns {void}
   */
  function publishCompaction(sessionId, data) {
    if (data.phase === 'start') {
      hub.publish('status.update', { kind: 'compacting', text: 'Compacting context' }, sessionId)
      return
    }
    if (data.phase !== 'end') return
    const error = typeof data.error === 'string' ? data.error.trim() : ''
    if (error.length === 0) {
      hub.publish('status.update', { kind: 'compacted', text: 'Context compacted' }, sessionId)
      if (compactionNotices.delete(sessionId)) {
        hub.publish('notification.clear', { key: COMPACTION_FAILED_KEY }, sessionId)
      }
      return
    }
    // "compacted" is the only kind that ends the label mid-turn; the notice,
    // not the status text, is what tells the user the attempt did not commit.
    hub.publish('status.update', { kind: 'compacted', text: 'Context compaction failed' }, sessionId)
    const firstLine = error.split('\n')[0].trim()
    const headline = firstLine.length > NOTICE_LINE_MAX ? firstLine.slice(0, NOTICE_LINE_MAX - 1) + '…' : firstLine
    hub.publish('notification.show', {
      key: COMPACTION_FAILED_KEY,
      text: 'Context compaction failed: ' + headline,
      level: 'warn',
      ...(headline !== error ? { detail: error } : {}),
    }, sessionId)
    compactionNotices.add(sessionId)
  }

  /**
   * Whether a turn is running for a session.
   * @param {string} sessionId session id.
   * @returns {boolean} running.
   */
  function isRunning(sessionId) {
    return active.has(sessionId)
  }

  /**
   * Whether a session's turn is being started: accepted, not yet live.
   * @param {string} sessionId session id.
   * @returns {boolean} starting.
   */
  function isStarting(sessionId) {
    return starting.has(sessionId)
  }

  /**
   * Start one turn.
   * @param {object} input input.
   * @param {string} input.sessionId session id.
   * @param {string} input.text prompt text.
   * @param {Array<object>} [input.images] image parts ({mediaType,data,name?}).
   * @returns {Promise<object>} prompt.submit reply.
   */
  async function start({ sessionId: requestedId, text, images = [] }) {
    if ((typeof text !== 'string' || text.length === 0) && (!Array.isArray(images) || images.length === 0)) {
      throw new Error('text required')
    }
    if (typeof requestedId !== 'string' || requestedId.length === 0) throw new Error('session_id required')
    const sessionId = keyOf(requestedId)
    if (active.has(sessionId) || starting.has(sessionId) || externalBusy(sessionId)) {
      // A turn another client started counts too: chat/start would follow that
      // turn's frames and end this prompt at its turn/end. `drain` starts the
      // prompt once the follower sees DSH end the other turn.
      // A second chat/start would create a second stream, and two consumers of
      // the same session split its frames and publish two turn boundaries. Keep
      // the text and run it when the current turn settles. `starting` closes the
      // window between this check and `active.set` below, where two concurrent
      // submits used to both pass.
      const pending = queued.get(sessionId) ?? []
      pending.push({ text, images })
      queued.set(sessionId, pending)
      return { status: 'queued', session_id: requestedId, turn_isolation: null }
    }
    starting.add(sessionId)
    serials.set(sessionId, (serials.get(sessionId) ?? 0) + 1)
    try {
      const backendSessionId = resolveBackendSession(sessionId)
      const started = await backend.call('POST', '/api/chat/start', {
        body: { session_id: backendSessionId, message: text, ...(images.length > 0 ? { images } : {}) },
      })
      const streamId = started.json?.stream_id
      if (started.status !== 200 || typeof streamId !== 'string' || streamId.length === 0) {
        const detail = started.json?.detail ?? started.json?.error ?? ('HTTP ' + started.status)
        throw new Error(String(detail))
      }
      const controller = new AbortController()
      const info = await infoPayload(backend, backendSessionId, host, fast)
      // The phone holds the draft id for this chat; every frame speaks it.
      info.session_id = sessionId
      const wasRunning = active.has(sessionId)
      active.set(sessionId, { streamId, controller, startedAt: now(), info })
      // Pin the replay ring before the turn's first event: everything this turn
      // emits then stays replayable, so a screen that reattaches mid-turn finds
      // the tool, code and reasoning rows it was showing instead of a hole that
      // makes it rebuild from a transcript without them.
      hub.beginTurn?.(sessionId)
      emit('session.info', { ...info, running: true, turn_started_at: now() }, sessionId)
      // The session list watches the live set, not this chat: tell it a turn
      // started so its row shows Working without waiting for its poll.
      publishSessionsChanged(hub)
      emit('message.start', { role: 'assistant' }, sessionId)
      void pump(sessionId, streamId, controller, withoutApprovals(info))
      // The client turns the reply's status into the send's outcome: only
      // "streaming" (this send started the turn) and "queued" (a turn was already
      // running) count as accepted. Anything else rolls the optimistic message
      // back into the composer and shows an error, while the turn still runs.
      return {
        status: wasRunning ? 'queued' : 'streaming',
        session_id: requestedId,
        turn_isolation: null,
      }
    } finally {
      starting.delete(sessionId)
    }
  }

  /**
   * Follow the facade stream and republish it.
   * @param {string} sessionId session id.
   * @param {string} streamId facade stream id.
   * @param {AbortController} controller abort handle.
   * @returns {Promise<void>} resolves when the turn ends.
   */
  async function pump(sessionId, streamId, controller, info = { session_id: sessionId }) {
    const toolNames = new Map()
    let text = ''
    let finished = false
    /** Request ids this turn has already raised, open or answered. */
    const raised = new Set()
    const isLive = () => active.get(sessionId)?.controller === controller
    /**
     * Bring the phone's card of one kind in line with what the host holds now.
     *
     * Each facade frame states the host's current ask of that kind, or none.
     * The answer is awaited outside the stream loop: waiting inside it would
     * hide the very frames that say the ask was resolved elsewhere or that the
     * turn ended, and leave the chat stuck on a card nobody can answer.
     * @param {string} method approval or clarify.
     * @param {object|null|undefined} pending the host's current ask.
     * @param {string} requestId its id, or ''.
     * @param {Function} raise card handler.
     * @returns {void}
     */
    const syncCard = (method, pending, requestId, raise) => {
      requestClient.retract?.(sessionId, method, requestId)
      if (requestId.length === 0 || raised.has(requestId)) return
      raised.add(requestId)
      void raise(sessionId, pending, isLive)
    }
    try {
      for await (const frame of backend.stream('/api/chat/stream', {
        query: { stream_id: streamId },
        signal: controller.signal,
      })) {
        const data = jsonOf(frame.data)
        if (frame.event === 'token') {
          const delta = typeof data.text === 'string' ? data.text : ''
          if (delta.length > 0) { text += delta; emit('message.delta', { text: delta }, sessionId) }
        } else if (frame.event === 'reasoning') {
          if (typeof data.text === 'string' && data.text.length > 0) emit('reasoning.delta', { text: data.text }, sessionId)
        } else if (frame.event === 'interim_assistant') {
          emit('message.interim', {
            text: typeof data.text === 'string' ? data.text : '',
            already_streamed: data.already_streamed === true,
          }, sessionId)
        } else if (frame.event === 'tool') {
          const toolId = String(data.tid ?? '')
          const name = String(data.name ?? '')
          if (toolId.length > 0) toolNames.set(toolId, name)
          emit('tool.start', {
            name,
            args: data.args ?? {},
            ...(toolId.length > 0 ? { tool_id: toolId } : {}),
          }, sessionId)
        } else if (frame.event === 'tool_complete') {
          const toolId = String(data.tid ?? '')
          const image = data.image_path === undefined ? undefined : await loadableImage(data.image_path)
          emit('tool.complete', {
            name: toolNames.get(toolId) ?? '',
            ...(toolId.length > 0 ? { tool_id: toolId } : {}),
            result: typeof data.preview === 'string' ? data.preview : '',
            ...(data.is_error === true ? { is_error: true } : {}),
            ...(image === undefined ? {} : { image_path: image }),
          }, sessionId)
        } else if (frame.event === 'title') {
          if (typeof data.title === 'string' && data.title.length > 0) {
            emit('session.title', { session_id: sessionId, title: data.title }, sessionId)
          }
        } else if (frame.event === 'compaction') {
          for (const id of [sessionId, ...aliasesOf(sessionId)]) publishCompaction(id, data)
        } else if (frame.event === 'usage') {
          // The facade's Legacy snapshot shape → the host's context-window
          // vocabulary, which is what the app's ring reads.
          const usage = usageOf(data)
          if (Object.keys(usage).length > 0) emit('session.usage', { usage }, sessionId)
        } else if (frame.event === 'approval') {
          syncCard('approval', data.pending, String(data.pending?.approval_id ?? ''), handleApproval)
        } else if (frame.event === 'clarify') {
          syncCard('clarify', data.pending, String(data.pending?.clarify_id ?? ''), handleClarify)
        } else if (frame.event === 'done') {
          finished = true
          // The contract's literal is "complete"; the client renders anything
          // but interrupted/error as completed, so this only removes drift.
          // An absent/empty usage is not a measurement: reporting input/output 0
          // would look authoritative. The ring needs context_max anyway, so only
          // fields the facade sent are mapped.
          const measured = data.usage !== null && typeof data.usage === 'object'
            && Object.keys(data.usage).length > 0
          emit('message.complete', {
            status: 'complete',
            text,
            ...(measured ? { usage: usageOf(data.usage) } : {}),
          }, sessionId)
          emit('session.info', { ...info, running: false }, sessionId)
          break
        } else if (frame.event === 'error') {
          finished = true
          const message = typeof data.message === 'string' && data.message.length > 0 ? data.message : 'The turn failed.'
          emit('message.complete', { status: 'error', text: message }, sessionId)
          emit('session.info', { ...info, running: false }, sessionId)
          break
        } else if (frame.event === 'cancel') {
          finished = true
          emit('message.complete', { status: 'interrupted', text }, sessionId)
          emit('session.info', { ...info, running: false }, sessionId)
          break
        } else if (frame.event === 'stream_end') {
          break
        }
      }
    } catch (error) {
      if (controller.signal.aborted !== true) {
        logger.warn?.('hermes-gateway: turn stream failed: ' + String(error?.message ?? error))
        emit('message.complete', { status: 'error', text: String(error?.message ?? error) }, sessionId)
        emit('session.info', { ...info, running: false }, sessionId)
        finished = true
      }
    } finally {
      active.delete(sessionId)
      // The turn is over, so its rows are durable history now: releasing the pin
      // returns the ring to its quiet size before a queued prompt pins its own.
      hub.endTurn?.(sessionId)
      // A settling turn can never still be "starting": drop the state here too,
      // so a start that somehow outlived its turn cannot leave a stale row.
      starting.delete(sessionId)
      // The list must stop showing this session as busy the moment its turn
      // ends; a status read after this sees it idle and omits it.
      publishSessionsChanged(hub)
      // One turn changes the transcript, so a write-fence revision read before
      // it must no longer match.
      onSettled?.(sessionId)
      requestClient.cancelSession?.(sessionId, 'resolved')
      if (!finished) {
        emit('session.info', { ...info, running: false }, sessionId)
      }
      // A prompt queued behind this turn starts now, on a single stream.
      const pending = queued.get(sessionId)
      const next = pending?.shift()
      if (pending !== undefined && pending.length === 0) queued.delete(sessionId)
      if (next !== undefined) {
        setTimeout(() => {
          start({ sessionId, text: next.text, images: next.images }).catch(error => {
            logger.warn?.('hermes-gateway: queued prompt failed: ' + String(error?.message ?? error))
          })
        }, 0)
      }
    }
  }

  /**
   * Send an approval card as a reverse request and apply the client's choice.
   *
   * An answer the host did not take leaves its ask open, so the card is raised
   * again; otherwise the turn would wait on a card no phone shows.
   * @param {string} sessionId session id.
   * @param {object} pending facade pending payload.
   * @param {() => boolean} isLive whether the turn that asked still runs.
   * @returns {Promise<void>} resolves once answered or withdrawn.
   */
  async function handleApproval(sessionId, pending, isLive) {
    const requestId = String(pending.approval_id)
    const command = typeof pending.command === 'string' && pending.command.length > 0 ? pending.command : undefined
    const description = typeof pending.description === 'string' && pending.description.length > 0 ? pending.description : undefined
    while (isLive()) {
      const result = await requestClient('approval', {
        session_id: sessionId,
        request_id: requestId,
        ...(command === undefined ? {} : { command }),
        ...(description === undefined ? {} : { description }),
        ...(command === undefined ? {} : { tool_name: command, pattern_key: command }),
        choices: ['once', 'session', 'always', 'deny'],
        allow_permanent: true,
        allow_session: true,
        smart_denied: false,
      }, { sessionId, timeoutMs: interactionTimeoutMs })
      if (result === null || result === undefined) return
      const choice = String(result.choice ?? 'deny')
      try {
        const answer = await backend.call('POST', '/api/approval/respond', {
          body: { approval_id: requestId, choice, session_id: sessionId },
        })
        // 409 means the ask is already over, so there is nothing to ask again.
        if (answer.status === 409 || (answer.status === 200 && answer.json?.ok === true)) return
        logger.warn?.('hermes-gateway: approval answer refused: HTTP ' + answer.status)
      } catch (error) {
        logger.warn?.('hermes-gateway: approval answer failed: ' + String(error?.message ?? error))
      }
    }
  }

  /**
   * Send a clarification as a reverse request and apply the answer.
   * @param {string} sessionId session id.
   * @param {object} pending facade pending payload.
   * @param {() => boolean} isLive whether the turn that asked still runs.
   * @returns {Promise<void>} resolves once answered or withdrawn.
   */
  async function handleClarify(sessionId, pending, isLive) {
    const requestId = String(pending.clarify_id)
    const question = typeof pending.question === 'string' ? pending.question : ''
    const choices = Array.isArray(pending.choices_offered) ? pending.choices_offered.filter(value => typeof value === 'string') : []
    while (isLive()) {
      const result = await requestClient('clarify', {
        session_id: sessionId,
        request_id: requestId,
        question,
        ...(choices.length > 0 ? { choices } : {}),
        ...(pending.multi_select === true ? { multi_select: true } : {}),
      }, { sessionId, timeoutMs: interactionTimeoutMs })
      if (result === null || result === undefined) return
      const response = String(result.answer ?? result.value ?? '')
      try {
        const answer = await backend.call('POST', '/api/clarify/respond', {
          body: { clarify_id: requestId, response, session_id: sessionId },
        })
        // 200 {ok:false} is the facade's "that question is already over".
        if (answer.status === 200) return
        logger.warn?.('hermes-gateway: clarify answer refused: HTTP ' + answer.status)
      } catch (error) {
        logger.warn?.('hermes-gateway: clarify answer failed: ' + String(error?.message ?? error))
      }
    }
  }

  /**
   * Stop the running turn of a session.
   * @param {string} requestedId client id.
   * @returns {Promise<object>} reply.
   */
  async function interrupt(requestedId) {
    const sessionId = keyOf(requestedId)
    // A stop withdraws prompts queued behind the running turn, as the host does.
    queued.delete(sessionId)
    // Withdraw the cards first, so they go as "interrupted", not "resolved".
    requestClient.cancelSession?.(sessionId, 'interrupted')
    const entry = active.get(sessionId)
    if (entry === undefined) return { status: 'not_interrupted', interrupted: false }
    entry.controller.abort()
    try {
      await backend.call('GET', '/api/chat/cancel', { query: { stream_id: entry.streamId } })
    } catch (error) {
      logger.warn?.('hermes-gateway: cancel failed: ' + String(error?.message ?? error))
    }
    return { status: 'interrupted', interrupted: true }
  }

  /**
   * Queue a mid-run message.
   * @param {string} sessionId session id.
   * @param {string} text text.
   * @returns {Promise<object>} reply.
   */
  async function steer(sessionId, text) {
    const reply = await backend.call('POST', '/api/chat/steer', {
      body: { session_id: resolveBackendSession(sessionId), text },
    })
    // The steer branch of the client's outcome map reads "queued" as guidance
    // accepted and "rejected" as a refusal; anything else is an unknown outcome.
    return { status: reply.json?.accepted === true ? 'queued' : 'rejected', text }
  }

  /**
   * The serial of the latest turn this runner started for a client id.
   * @param {string} sessionId client id.
   * @returns {number} serial, 0 before the first.
   */
  function serialOf(sessionId) {
    return serials.get(sessionId) ?? 0
  }

  /**
   * Start the oldest prompt queued behind a turn this runner does not own.
   *
   * A prompt sent while another client's turn runs is queued (see `start`);
   * the foreign-turn follower calls this when DSH ends that turn.
   *
   * @param {string} sessionId client id.
   * @returns {void}
   */
  function drain(sessionId) {
    if (active.has(sessionId) || starting.has(sessionId)) return
    const pending = queued.get(sessionId)
    const next = pending?.shift()
    if (pending !== undefined && pending.length === 0) queued.delete(sessionId)
    if (next === undefined) return
    setTimeout(() => {
      start({ sessionId, text: next.text, images: next.images }).catch(error => {
        logger.warn?.('hermes-gateway: queued prompt failed: ' + String(error?.message ?? error))
      })
    }, 0)
  }

  /**
   * Stop every running turn (plugin dispose).
   * @returns {void}
   */
  function dispose() {
    for (const entry of active.values()) {
      try { entry.controller.abort() } catch { /* already closed */ }
    }
    active.clear()
  }

  return {
    start,
    interrupt,
    steer,
    isRunning,
    keyOf,
    isStarting,
    serialOf,
    drain,
    publishCompaction,
    dispose,
    active,
    starting,
  }
}
