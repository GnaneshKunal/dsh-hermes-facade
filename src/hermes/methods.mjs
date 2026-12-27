/**
 * JSON-RPC method table for the Hermes socket.
 *
 * Only the methods Hermex actually sends for chat, sessions and the composer
 * are implemented. Everything else answers -32601, which the client records as
 * an unavailable method and uses to hide the control (it is the same path an
 * older Hermes host takes).
 *
 * @module dsh-hermes-facade/src/hermes/methods
 */

import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { basename, extname, join, sep } from 'node:path'

import { approvalInfoOf, ASK_PRESET, AUTO_PRESET, FULL_ACCESS_PRESET, presetForMode, readPreset } from './approvals.mjs'
import { commandsOf, contextBreakdownOf, controlOf, subagentRowOf, HOST_GOAL_COMMAND, modelOptionsOf, resumeReplyOf, sessionRowOf } from './shapes.mjs'
import { SpeechError, VOICE_COMMAND } from './speech.mjs'
import { FastUnavailable, OPENROUTER_PLUS_HINT } from './fast.mjs'

/** Hermes's /fast words, mapped to what the facade does with each. */
const FAST_WORDS = {
  fast: 'fast', on: 'fast', priority: 'fast', 1: 'fast', true: 'fast',
  normal: 'normal', off: 'normal', default: 'normal', standard: 'normal', none: 'normal', 0: 'normal', false: 'normal',
  '': 'toggle', toggle: 'toggle', status: 'status',
  ultrafast: 'ultrafast', ultra: 'ultrafast', auto: 'auto', cold: 'cold',
}
import { fastInfoOf, infoPayload } from './turn.mjs'
import { decodeUpload, imageMediaType, sanitizeUploadName, sniffImage } from './uploads.mjs'
import { profilesListBody, profileRow, PROFILE_NAME, TERMINAL_BACKEND } from './protocol.mjs'
import { BOT_CHAT_TITLE, createProfileMethods } from './profiles.mjs'
import { capabilitiesReply, completeControl, completeProfilesList, EMPTY_REPLIES } from './upstream-shapes.mjs'
import { catalogVersionOf, featuredSpecOf, installSpecOf } from './plugin-catalog.mjs'
import {
  assertChanged, installReplyOf, listableBundle, parseManageParams, PLUGIN_CODES, pluginRowOf, pluginsBodyOf, removalRefusalOf, toggleReplyOf,
  updateReplyOf,
} from './plugins.mjs'

/**
 * Build an RPC error with an explicit JSON-RPC code.
 * @param {number} code code.
 * @param {string} message message.
 * @returns {Error} error.
 */
function rpcError(code, message) {
  const error = new Error(message)
  error.rpcCode = code
  return error
}

/** Largest image `image.attach_bytes` takes, as on a Hermes host. */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024

/** Hermex goal subcommands DSH's `/goal` grammar has no equivalent for. */
const GOAL_RESERVED_VERBS = ['wait', 'gate', 'draft', 'unwait']

/**
 * Translate one Hermex `/goal` argument onto DeepSeek Harness's own grammar.
 *
 * Hermex sends the webui's goal vocabulary — `status`, `show`, `pause`,
 * `resume`, `clear`, `done`, `stop`, and the `wait`/`gate`/`draft`/
 * `unwait` subcommands — while DSH's `/goal` command understands
 * `[<objective>|clear|edit <objective>|pause|resume]`. Forwarding a control
 * verb blindly would make `/goal status` create a goal whose objective is
 * "status", so the exact verbs are translated here and every translated verb
 * still runs through the host's own command.
 *
 * Hermex treats `done` and `stop` as ending the goal, which is what DSH's own
 * `clear` does. A subcommand DSH's command does not have — bare or with
 * arguments, such as `wait 123` or `gate add` — is refused instead of being
 * executed as an objective. An ordinary sentence stays an objective
 * (`clear the backlog` is not the `clear` verb).
 *
 * @param {string} argument exact text after `/goal`.
 * @returns {{line: string}|{refusal: string}} translated line, or the honest refusal.
 */
function goalLineOf(argument) {
  const text = String(argument ?? '').trim()
  const verb = text.toLowerCase()
  if (verb.length === 0 || verb === 'status' || verb === 'show') return { line: '/goal' }
  if (verb === 'pause' || verb === 'resume' || verb === 'clear') return { line: '/goal ' + verb }
  // Both are how Hermex ends a goal; DSH ends one by clearing it.
  if (verb === 'done' || verb === 'stop') return { line: '/goal clear' }
  // A reserved subcommand is refused with its arguments too: "wait 123" must
  // never become a goal whose objective is that sentence.
  for (const reserved of GOAL_RESERVED_VERBS) {
    if (verb === reserved || verb.startsWith(reserved + ' ')) {
      return {
        refusal: 'DeepSeek Harness has no /goal ' + reserved +
          ' subcommand; its goal command offers status, pause, resume, clear and edit.',
      }
    }
  }
  // Anything else is an objective, exactly as DSH's command parses it.
  return { line: '/goal ' + text }
}

/**
 * The `display.status` reply: this profile has no Agent's Screen.
 *
 * The shape is Hermes's `DisplayStatus`, with every field present. DSH has no
 * bot desktop on any platform, so `supported` is false and nothing is
 * installed or running. The agent holds the lease, because no person can take
 * over a screen that does not exist.
 *
 * @param {string} profile profile name.
 * @returns {object} DisplayStatus.
 */
export function displayStatusOf(profile) {
  return {
    profile,
    profile_key: profile,
    supported: false,
    installed: false,
    missing: [],
    running: false,
    geometry: '',
    install_command: null,
    blocker: null,
    lease: { holder: 'agent', viewer_hash: null, reason: '', epoch: 0 },
  }
}

/**
 * The `setup.status` reply for one DSH model catalog.
 *
 * `provider_configured` is reported only when the catalog settles it:
 * `true` when any provider route is routable, `false` when none is and no
 * provider failed to list, and absent otherwise. `routableProviders` is DSH's
 * own answer; a host too old to send it falls back to the provider groups that
 * list at least one model, which is how DSH derives that field.
 *
 * @param {object} catalog `session/modelCatalog` value (`{}` when the read failed).
 * @returns {{provider_configured?: boolean}} reply.
 */
export function setupStatusOf(catalog) {
  const value = catalog !== null && typeof catalog === 'object' ? catalog : {}
  let routable
  if (Array.isArray(value.routableProviders)) {
    routable = value.routableProviders.filter(id => typeof id === 'string' && id.length > 0)
  } else if (Array.isArray(value.groups)) {
    routable = value.groups.filter(group => Array.isArray(group?.models) && group.models.length > 0)
  }
  if (routable === undefined) return {}
  if (routable.length > 0) return { provider_configured: true }
  const failures = Array.isArray(value.failures) ? value.failures : []
  return failures.length === 0 ? { provider_configured: false } : {}
}

/** DSH `/compact`'s success line (dsh-command-compact `executeCompact`). */
const COMPACTED_LINE = /^Compacted (\d+) history items? \(~(\d+) tokens\)\.?$/

/**
 * The `session.compress` reply for one DSH `/compact` execution.
 *
 * Hermex 2.5.0's Hermes chat reads the reply in
 * `HermesChatTurnCoordinator.compress` (non-canonical branch):
 * `status:"compressed"` with a non-zero `removed` reloads the transcript and
 * notes `summary.headline` / `summary.token_line`; `compressed` with
 * `removed:0`, or `aborted`, leaves the chat as it is and shows the first of
 * `message`, `summary.note`, `summary.headline`. Anything else is treated as
 * an unsupported host.
 *
 * DSH's command answers one human line, and that line is its whole wire
 * contract: `Compacted N history items (~T tokens).`, `No compactable history
 * yet.`, or an error such as the busy refusal while a turn runs. A success
 * line that does not parse still compacted, so it reloads (no `removed`,
 * which the client reads as non-zero) with DSH's own words as the headline.
 *
 * @param {{result?: {kind?: string, text?: string}}|undefined} execution host command execution.
 * @returns {object} session.compress reply.
 */
export function compressReplyOf(execution) {
  const kind = execution?.result?.kind
  const text = typeof execution?.result?.text === 'string' ? execution.result.text.trim() : ''
  if (kind !== 'success') {
    return { status: 'aborted', message: text.length > 0 ? text : 'Compaction was refused.' }
  }
  const match = COMPACTED_LINE.exec(text)
  if (match !== null) {
    const removed = Number.parseInt(match[1], 10)
    if (removed === 0) return { status: 'compressed', removed: 0, message: text }
    return {
      status: 'compressed',
      removed,
      summary: {
        headline: 'Compacted ' + removed + ' history ' + (removed === 1 ? 'item' : 'items'),
        token_line: '~' + match[2] + ' tokens condensed',
      },
    }
  }
  if (/^No compactable history/i.test(text)) return { status: 'compressed', removed: 0, message: text }
  return { status: 'compressed', summary: { headline: text.length > 0 ? text : 'Context compacted' } }
}

/**
 * One Hermes project from a DSH workspace.
 * @param {object} workspace facade workspace entry.
 * @returns {object} project.
 */
function projectOf(workspace) {
  const id = String(workspace?.id ?? workspace?.path ?? '')
  const sessionIds = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.map(String) : []
  return {
    id,
    label: String(workspace?.name ?? id),
    path: String(workspace?.path ?? ''),
    sessionIds,
    sessionCount: sessionIds.length,
    isAuto: false,
    isNoProject: false,
  }
}

/** Characters of a subagent's output one read returns; the client shows 16 KiB. */
const SUBAGENT_TAIL = 16_000

/**
 * Create the method table.
 * @param {object} options options.
 * @param {object} options.backend facade client.
 * @param {object} options.hub event hub.
 * @param {object} options.runner turn runner.
 * @param {object} options.requests reverse-request manager.
 * @param {object} [options.host] DSH host adapter, for the surfaces only the
 *   host can answer (slash-command execution and the durable goal projection).
 * @param {object} [options.logger] logger.
 * @returns {{dispatch: Function, unavailable: Set<string>}} methods.
 */
export function createMethods({ backend, hub, runner, requests, sessions, uploadsDir, botsDir, host, foreign, bots, bumpRevision = () => {}, transcript, fast, speech, logger = console }) {
  /** Commands this listener runs itself, for the phone's slash panel. */
  const hostCommands = [HOST_GOAL_COMMAND, ...(speech === undefined ? [] : [VOICE_COMMAND])]

  const unavailable = new Set()
  /** Bot profiles; a gateway built without a bot store has only the main profile. */
  const profiles = bots === undefined ? undefined : createProfileMethods({ bots, sessions, host, listSessions: rawRows })

  /**
   * Whether a profile exists here: the main one, or a bot.
   * @param {string} name profile name.
   * @returns {boolean} known.
   */
  function knownProfile(name) {
    return name === PROFILE_NAME || profiles?.has(name) === true
  }

  /**
   * The profile a call names, defaulting to the main one; 4001 for an unknown name.
   * @param {unknown} value requested profile.
   * @returns {string} profile name.
   */
  function profileParam(value) {
    const name = value === undefined || value === null || value === '' ? PROFILE_NAME : String(value)
    if (!knownProfile(name)) throw rpcError(4001, 'There is no profile named "' + name + '" on this DeepSeek Harness')
    return name
  }

  /**
   * Whether a chat shows in a profile's lists: it is that profile's, and not a
   * hidden Bot Chat unless hidden ones were asked for.
   * @param {string} id DSH or client session id.
   * @param {string} profile profile name.
   * @param {boolean} includeHidden include hidden chats.
   * @returns {boolean} listed.
   */
  function listedIn(id, profile, includeHidden) {
    return sessions.profileOf(id) === profile && (includeHidden || !sessions.isHidden(id))
  }

  /**
   * Find the app's appended image reference blocks and resolve them to staged
   * files inside the uploads root. The text is left exactly as the app sent it:
   * Hermex parses the same two-line reference into an attachment chip, so the
   * history row keeps it while DSH receives the bytes as a native image part.
   * A path that resolves outside the uploads root (including a symlink) is
   * ignored; an unrecognized block stays text.
   * @param {string} text prompt text.
   * @returns {Promise<{text: string, images: Array<{path: string, mediaType: string, name: string}>}>} text and staged files.
   */
  async function extractImages(text) {
    const images = []
    const root = await realpath(uploadsDir).catch(() => null)
    if (root === null) return { text, images }
    const pattern = /\[The user attached an image: ([^\]\n]*)\]\n\[Examine it with the vision_analyze tool using image_url: ([^\]\n]+)\]/g
    for (const match of [...text.matchAll(pattern)]) {
      const target = await realpath(match[2]).catch(() => null)
      if (target === null || !target.startsWith(root + sep)) continue
      const mediaType = imageMediaType(target)
      if (mediaType === null) continue
      images.push({ path: target, mediaType, name: basename(target) })
    }
    return { text, images }
  }

  /**
   * Images `image.attach_bytes` queued for a chat's next prompt, oldest first.
   * Each keeps the id it was attached under: a draft gets its DSH session id on
   * its first prompt, so chats are compared by what their ids resolve to.
   */
  let attachedImages = []

  /**
   * The images waiting for a chat's next prompt.
   * @param {string} sessionId client id.
   * @returns {Array<object>} queued images.
   */
  function attachedTo(sessionId) {
    const backendId = sessions.resolve(sessionId)
    return attachedImages.filter(image => sessions.resolve(image.sessionId) === backendId)
  }

  /** Cached catalog/reasoning defaults for chats that have no DSH session yet. */
  let defaultsCache

  /** Tail of the permission work per chat, so a switch and a first prompt cannot interleave. */
  const permissionTails = new Map()

  /**
   * Run permission work for a chat after the work already queued for it.
   * @param {string} sessionId client or DSH id.
   * @param {() => Promise<any>} work work.
   * @returns {Promise<any>} its result.
   */
  async function withPermissionLock(sessionId, work) {
    const key = sessions.ownerOf(sessionId)?.id ?? sessionId
    const run = (permissionTails.get(key) ?? Promise.resolve()).then(work)
    const tail = run.catch(() => {})
    permissionTails.set(key, tail)
    try {
      return await run
    } finally {
      if (permissionTails.get(key) === tail) permissionTails.delete(key)
    }
  }

  /**
   * The permission a chat picked before it had a DSH session, until it is applied.
   * @param {string} sessionId client or DSH id.
   * @returns {string|undefined} preset.
   */
  function pendingPreset(sessionId) {
    const preset = sessions.ownerOf(sessionId)?.permission
    return typeof preset === 'string' && preset.length > 0 ? preset : undefined
  }

  /**
   * Replace or clear a chat's pending permission.
   * @param {string} sessionId client or DSH id.
   * @param {string} [preset] preset; none clears it.
   * @returns {void}
   */
  function setPendingPreset(sessionId, preset) {
    const owner = sessions.ownerOf(sessionId)
    if (owner !== undefined && owner.permission !== preset) sessions.update(owner.id, { permission: preset })
  }

  /**
   * Whether a chat has no DSH session yet.
   * @param {string} sessionId client id.
   * @returns {boolean} unpromoted.
   */
  function isUnpromoted(sessionId) {
    return sessions.isDraft(sessionId) && sessions.resolve(sessionId) === sessionId
  }

  /** Prompts between being accepted and their turn being live, as client ids. */
  const submitting = []

  /**
   * Delete a chat for good, in DSH and in the draft map.
   * @param {string} sessionId client id.
   * @returns {Promise<void>} resolves once it is gone.
   */
  async function deleteChat(sessionId) {
    const backendId = sessions.resolve(sessionId)
    // Asked before the draft check: a draft whose first prompt is on its way has
    // no DSH session yet, but is about to get one.
    if (submitting.some(id => sessions.resolve(id) === backendId)
      || runner.isRunning(runner.keyOf(sessionId)) || foreign?.isActive(sessionId) === true) {
      throw rpcError(4023, 'This chat is still working. Stop it first, then delete it.')
    }
    if (!isUnpromoted(sessionId)) {
      const reply = await backend.call('POST', '/api/session/delete', { body: { session_id: backendId } })
      if (reply.json?.ok !== true) {
        // Hermex drops the message and reads 4023 as "open in another app, so
        // nothing was deleted"; for a chat DSH still holds that is DSH itself.
        throw rpcError(['busy', 'loaded'].includes(reply.json?.code) ? 4023 : -32000, String(reply.json?.error ?? 'Delete refused'))
      }
    }
    foreign?.forget(backendId)
    // A chat created here is also known by its draft id, whichever id was sent.
    for (let owner = sessions.ownerOf(backendId); owner !== undefined; owner = sessions.ownerOf(backendId)) sessions.forget(owner.id)
  }

  /**
   * Apply a pending permission before anything runs in the new session.
   *
   * It is cleared only once the host confirms it. Until then each prompt fails
   * here rather than running under another mode than the phone shows; picking
   * a different mode replaces it.
   * @param {string} sessionId client id of a promoted chat.
   * @returns {Promise<void>} resolves when nothing is pending.
   */
  async function applyPendingPreset(sessionId) {
    await withPermissionLock(sessionId, async () => {
      const preset = pendingPreset(sessionId)
      if (preset === undefined) return
      try {
        await host.setSessionPermission(sessions.resolve(sessionId), preset)
      } catch (error) {
        throw rpcError(-32000, 'The approval mode chosen for this chat could not be applied, so nothing was sent: ' +
          String(error?.message ?? error) + '. Choose another mode and try again.')
      }
      setPendingPreset(sessionId)
    })
  }

  /**
   * Push a chat's current approval state to the screens that have it open.
   *
   * The config.set reply alone is not enough: Hermex changes only the control
   * it wrote, so after YOLO → Manual its YOLO switch would stay on. `running`
   * is left out because the switch says nothing about the turn; the rest of
   * the info has to be there, since the client clears a missing effort.
   * @param {string} sessionId client or DSH id.
   * @returns {Promise<void>} resolves once published.
   */
  async function publishApprovals(sessionId) {
    const owner = sessions.ownerOf(sessionId)
    const backendId = sessions.resolve(sessionId)
    let info
    if (owner !== undefined && isUnpromoted(owner.id)) {
      const { running, ...rest } = draftInfo(owner, await defaultState())
      info = rest
    } else {
      info = await infoPayload(backend, backendId, host, fast)
      const pending = pendingPreset(sessionId)
      if (pending !== undefined) Object.assign(info, approvalInfoOf(pending))
    }
    for (const id of new Set([sessionId, backendId, ...(owner === undefined ? [] : [owner.id])])) {
      hub.publish('session.info', { ...info, session_id: id }, id)
    }
  }

  /**
   * Switch one chat to a preset, or remember it for a chat with no session yet.
   * Runs under the chat's permission lock.
   * @param {string} sessionId client or DSH id.
   * @param {string} preset preset.
   * @returns {Promise<void>} resolves once confirmed (or remembered).
   */
  async function switchPreset(sessionId, preset) {
    const draft = isUnpromoted(sessionId)
    if (typeof host?.setSessionPermission !== 'function') {
      throw rpcError(-32000, 'Approval modes are not available on this host')
    }
    // A live switch is confirmed by the host itself. Auto review may not be
    // loaded, and a draft's choice is only tried later, so those are checked
    // against what the host offers first.
    if (draft || preset === AUTO_PRESET) {
      let catalog
      try {
        catalog = await host.permissionCatalog()
      } catch (error) {
        throw rpcError(-32000, 'The host\'s approval modes could not be read: ' + String(error?.message ?? error))
      }
      if (!catalog.presets.includes(preset)) {
        throw rpcError(-32000, preset === AUTO_PRESET
          ? 'Smart needs DeepSeek Harness\'s Auto review, which is not enabled on this host'
          : 'This host has no ' + preset + ' permission preset')
      }
    }
    if (draft) {
      setPendingPreset(sessionId, preset)
    } else {
      try {
        await host.setSessionPermission(sessions.resolve(sessionId), preset)
      } catch (error) {
        // The host may have switched without confirming: show what it reports.
        await publishApprovals(sessionId)
        throw rpcError(-32000, 'The approval mode could not be changed: ' + String(error?.message ?? error))
      }
      setPendingPreset(sessionId)
    }
    await publishApprovals(sessionId)
  }

  /**
   * Turn one chat's YOLO on or off.
   *
   * Off goes to the preset new sessions get, or to the asking preset when that
   * default is itself Full access or cannot be read. A chat that is not in
   * Full access is left as it is, so Smart survives a redundant "off".
   * @param {string} sessionId client or DSH id.
   * @param {boolean} enabled wanted state.
   * @returns {Promise<void>} resolves once confirmed (or remembered).
   */
  async function switchYolo(sessionId, enabled) {
    if (enabled) return switchPreset(sessionId, FULL_ACCESS_PRESET)
    let fallback
    try { fallback = (await host?.permissionCatalog?.())?.defaultPreset } catch { /* unknown default */ }
    const current = pendingPreset(sessionId)
      ?? (isUnpromoted(sessionId) ? fallback : await readPreset(host, sessions.resolve(sessionId)))
    if (current !== undefined && current !== FULL_ACCESS_PRESET) return undefined
    return switchPreset(sessionId, fallback === undefined || fallback === FULL_ACCESS_PRESET ? ASK_PRESET : fallback)
  }

  /**
   * The provider route a chat runs on: its own pick, else the host default.
   * @param {string} sessionId client or DSH id.
   * @returns {Promise<string|undefined>} provider.
   */
  async function providerOf(sessionId) {
    if (isUnpromoted(sessionId)) {
      const draft = sessions.ownerOf(sessionId)
      if (typeof draft?.provider === 'string' && draft.provider.length > 0) return draft.provider
    } else {
      const selection = await host?.modelSelection?.(sessions.resolve(sessionId)).catch(() => undefined)
      if (typeof selection?.provider === 'string' && selection.provider.length > 0) return selection.provider
    }
    return (await defaultState()).provider
  }

  /**
   * Turn Fast on or off for one chat, or remember it for a chat with no
   * session yet. A draft is checked now, so the switch is refused at once
   * when it could never apply.
   * @param {string} sessionId client or DSH id.
   * @param {boolean} enabled wanted state.
   * @returns {Promise<void>} resolves once the relay confirms (or the draft remembers).
   */
  async function switchFast(sessionId, enabled) {
    const provider = await providerOf(sessionId)
    const owner = sessions.ownerOf(sessionId)
    let state
    try {
      if (isUnpromoted(sessionId)) {
        await fast.check(provider)
        if (owner !== undefined) sessions.update(owner.id, { fast: enabled })
        state = enabled
      } else {
        state = await fast.set(sessions.resolve(sessionId), provider, enabled)
      }
    } catch (error) {
      if (error instanceof FastUnavailable) throw rpcError(-32000, error.message)
      throw error
    }
    if (state !== enabled) {
      throw rpcError(-32000, 'dsh-openrouter-plus kept this chat ' + (state ? 'on' : 'off') + ' a Fast preset.')
    }
    // Hermex changes only the control it wrote; the rest of the info is resent
    // so the chips it clears on a missing field stay.
    await publishApprovals(sessionId)
  }

  /**
   * Whether Fast is on for one chat now: a draft's remembered choice, else
   * the relay's preset. Unknown reads as off, as Hermes reads no tier.
   * @param {string} sessionId client or DSH id.
   * @returns {Promise<boolean>} current state.
   */
  async function fastStateOf(sessionId) {
    if (isUnpromoted(sessionId)) return sessions.ownerOf(sessionId)?.fast === true
    try {
      return (await fast.read(sessions.resolve(sessionId), await providerOf(sessionId))) === true
    } catch {
      return false
    }
  }

  /**
   * Apply a draft's Fast choice once it has a DSH session, before its first
   * prompt runs. Off needs no write: a new session starts on the default.
   * @param {string} sessionId client id of a promoted chat.
   * @returns {Promise<void>} resolves when nothing is pending.
   */
  async function applyPendingFast(sessionId) {
    const owner = sessions.ownerOf(sessionId)
    if (owner?.fast !== true || fast === undefined) return
    try {
      await fast.set(sessions.resolve(sessionId), await providerOf(sessionId), true)
    } catch (error) {
      throw rpcError(-32000, 'Fast was on for this chat but could not be applied, so nothing was sent: ' +
        String(error?.message ?? error) + '. Turn Fast off and try again.')
    }
    sessions.update(owner.id, { fast: undefined })
  }

  /**
   * Run one slash command through the host's command execution.
   * Shared by command.dispatch and slash.exec.
   * @param {string} sessionId session id (a draft id resolves to its promoted id).
   * @param {string} name command name without its slash.
   * @param {string} argument text after the name.
   * @returns {Promise<{type: string, output: string}>} the exec reply.
   */
  async function runCommand(sessionId, name, argument) {
    // The voice is the facade's own setting; DSH has no such command.
    if (name === VOICE_COMMAND.name && speech !== undefined) {
      try {
        return { type: 'exec', output: await speech.command(argument) }
      } catch (error) {
        if (error instanceof SpeechError) throw rpcError(-32000, error.message)
        throw error
      }
    }
    if (typeof host?.executeCommand !== 'function') {
      // A host without the command service refuses every dispatch instead of
      // pretending one ran; the phone shows this message.
      throw rpcError(-32000, 'Command dispatch is not available on this host')
    }
    // The host's parser owns the grammar, so only the wire vocabulary is
    // translated: an objective travels as written.
    let line = '/' + name + (argument.length > 0 ? ' ' + argument : '')
    if (name === 'goal') {
      const translated = goalLineOf(argument)
      if (translated.refusal !== undefined) throw rpcError(-32000, translated.refusal)
      line = translated.line
    }
    // A command can start work (/goal does), so it waits for the chosen mode
    // too. A typed /permission is itself the newer choice and replaces it.
    const switchesPermission = name === 'permission' && argument.trim().length > 0
    if (!switchesPermission && !isUnpromoted(sessionId)) await applyPendingPreset(sessionId)
    // DSH knows a promoted draft only by its promoted id.
    const execute = () => host.executeCommand({ sessionId: sessions.resolve(sessionId), line })
    const execution = switchesPermission
      ? await withPermissionLock(sessionId, async () => {
        const reply = await execute()
        if (reply?.result?.kind === 'success') {
          setPendingPreset(sessionId)
          await publishApprovals(sessionId)
        }
        return reply
      })
      : await execute()
    if (execution === undefined) throw rpcError(-32000, 'Unknown command: /' + name)
    const text = typeof execution.result?.text === 'string' ? execution.result.text : ''
    // A command the host refused is a refusal. Answering "exec" would show
    // the refusal in the transcript as if it had succeeded.
    if (execution.result.kind === 'error') throw rpcError(-32000, text.length > 0 ? text : 'The command was refused.')
    // A goal command changed (or reported) the goal; push the current
    // snapshot so the open goal menu updates without a reconnect.
    if (name === 'goal') await publishGoalControl(sessionId)
    // DSH's command handlers and their domain own the next physical action:
    // /goal creates the goal and the goal round driver continues it, so the
    // phone must not also submit a kickoff prompt ("send").
    return { type: 'exec', output: text }
  }

  /**
   * Fetch one session detail, or throw the host's not-found.
   * @param {string} sessionId session id.
   * @returns {Promise<object>} detail.
   */
  async function detailOf(sessionId) {
    const backendId = sessions.resolve(sessionId)
    const reply = await backend.call('GET', '/api/session', { query: { session_id: backendId, msg_limit: 1 } })
    if (reply.status === 404) throw rpcError(-32000, 'Session not found')
    if (reply.status !== 200) throw rpcError(-32000, 'Session read failed (HTTP ' + reply.status + ')')
    const session = reply.json?.session
    if (session === null || typeof session !== 'object') throw rpcError(-32000, 'Session read failed')
    // The phone holds the draft id for this chat, so the reply speaks it.
    session.session_id = String(sessionId)
    // The composer's effort chip is restored from session.info / the resume snapshot,
    // so the current level has to travel with the session.
    try {
      const state = await backend.call('GET', '/api/reasoning', { query: { session_id: backendId } })
      const effort = state.json?.effective_effort ?? state.json?.effort
      if (typeof effort === 'string' && effort.length > 0) session.reasoning_effort = effort
    } catch { /* the effort is advisory */ }
    // A choice still waiting for the first prompt is the mode that prompt runs
    // under, so it is what the phone shows until then.
    const preset = pendingPreset(sessionId) ?? await readPreset(host, backendId)
    if (preset !== undefined) session.permission_preset = preset
    return session
  }

  /**
   * The host's defaults for a chat that has no session yet: the catalog's
   * selected model and the effort a new session runs at, so the composer's chips
   * are populated instead of empty.
   * @returns {Promise<{model?: string, provider?: string, effort?: string, permission?: string}>} defaults.
   */
  async function defaultState() {
    if (defaultsCache !== undefined && Date.now() - defaultsCache.at < 5000) return defaultsCache.value
    const value = {}
    try {
      const models = await backend.call('GET', '/api/models')
      if (typeof models.json?.default_model === 'string' && models.json.default_model.length > 0) {
        value.model = models.json.default_model
      }
      if (typeof models.json?.active_provider === 'string' && models.json.active_provider.length > 0) {
        value.provider = models.json.active_provider
      }
    } catch { /* the catalog is advisory */ }
    try {
      const reasoning = await backend.call('GET', '/api/reasoning')
      const effort = reasoning.json?.effective_effort ?? reasoning.json?.effort
      if (typeof effort === 'string' && effort.length > 0) value.effort = effort
    } catch { /* the effort is advisory */ }
    try {
      value.permission = (await host?.permissionCatalog?.())?.defaultPreset
    } catch { /* unknown, and shown as unknown */ }
    defaultsCache = { at: Date.now(), value }
    return value
  }

  /**
   * The working folder a new chat starts in: DSH's own current workspace, which
   * is what the webui host used when the app sent no project with the create.
   * @returns {Promise<string|undefined>} folder.
   */
  async function defaultWorkspace() {
    try {
      const reply = await backend.call('GET', '/api/workspaces')
      const last = reply.json?.last
      if (typeof last === 'string' && last.length > 0) return last
      const workspaces = Array.isArray(reply.json?.workspaces) ? reply.json.workspaces : []
      const path = workspaces[0]?.path
      if (typeof path === 'string' && path.length > 0) return path
    } catch { /* fall back to no folder */ }
    return undefined
  }

  /**
   * The working folder a bot's chat starts in when the app names none: the
   * bot's own folder under `botsDir`, made on first use. A bot never inherits
   * DSH's last workspace, which is whatever repository was used last and would
   * hand the bot that repository's files.
   * @param {string} name bot name (already checked by the bot store).
   * @returns {Promise<string|undefined>} folder, or undefined without a botsDir.
   */
  async function botWorkspace(name) {
    if (typeof botsDir !== 'string' || botsDir.length === 0) return undefined
    const folder = join(botsDir, name)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    return folder
  }

  /**
   * The info block for a draft (a chat whose DSH session does not exist yet).
   * @param {object} draft draft record.
   * @param {object} defaults catalog/reasoning defaults.
   * @returns {object} info.
   */
  function draftInfo(draft, defaults) {
    const title = typeof draft.title === 'string' && draft.title.length > 0 ? draft.title : undefined
    const model = typeof draft.model === 'string' && draft.model.length > 0 ? draft.model : defaults.model
    const provider = typeof draft.provider === 'string' && draft.provider.length > 0 ? draft.provider : defaults.provider
    const effort = typeof draft.effort === 'string' && draft.effort.length > 0 ? draft.effort : defaults.effort
    return {
      session_id: draft.id,
      running: false,
      stored_session_id: draft.id,
      session_key: draft.id,
      ...(title === undefined ? {} : { title }),
      ...(typeof draft.cwd === 'string' && draft.cwd.length > 0 ? { cwd: draft.cwd } : {}),
      ...(typeof model === 'string' && model.length > 0 ? { model } : {}),
      ...(typeof provider === 'string' && provider.length > 0 ? { provider } : {}),
      ...(typeof effort === 'string' && effort.length > 0 ? { reasoning_effort: effort } : {}),
      ...approvalInfoOf(draft.permission ?? defaults.permission),
      ...(typeof draft.fast === 'boolean' ? fastInfoOf(draft.fast) : {}),
      terminal_backend: TERMINAL_BACKEND,
    }
  }

  /**
   * List every facade session row.
   * @returns {Promise<object[]>} rows.
   */
  async function rawRows() {
    const reply = await backend.call('GET', '/api/sessions', { query: { include_archived: 1 } })
    if (reply.status !== 200) throw rpcError(-32000, 'Session list failed (HTTP ' + reply.status + ')')
    return Array.isArray(reply.json?.sessions) ? reply.json.sessions : []
  }

  /**
   * One profile's session rows: a bot's chats are its own, never the main list's.
   * @param {object} [scope] scope.
   * @param {string} [scope.profile] profile name.
   * @param {boolean} [scope.includeHidden] include hidden Bot Chats.
   * @returns {Promise<object[]>} rows.
   */
  async function rows({ profile = PROFILE_NAME, includeHidden = false } = {}) {
    return (await rawRows()).filter(row => listedIn(String(row?.session_id ?? row?.sessionId ?? ''), profile, includeHidden))
  }

  /**
   * The session keys one live chat answers to.
   *
   * The client-facing id is what every frame for the chat already speaks. Once
   * a draft has been promoted, the DSH session id is also what the chat's row
   * carries in session.list, and the list maps a live state onto a row by
   * exactly that key, so both name the same conversation and both are listed.
   * The client keeps one state per key and lets Input win, so an alias can
   * never weaken the state.
   *
   * @param {string} sessionId client-facing id.
   * @returns {string[]} keys.
   */
  function activeKeysOf(sessionId) {
    const backendId = sessions.resolve(sessionId)
    return backendId === sessionId ? [sessionId] : [sessionId, backendId]
  }

  /**
   * The live sessions for session.active_list.
   *
   * Idle sessions are omitted: the client draws Working for a turn that is
   * starting or running, and Input/Needs you for an unanswered approval or
   * question. A start that races its own active turn reads as streaming, and
   * an open request outranks both.
   *
   * @returns {Array<{session_key: string, status: string}>} rows.
   */
  function activeRows() {
    /** Client ids with an unanswered approval/clarify. */
    const asked = new Set()
    for (const entry of requests.open.values()) {
      if (typeof entry.sessionId === 'string' && entry.sessionId.length > 0) asked.add(entry.sessionId)
    }
    /** The urgency order of one conversation's states: Input outranks Working. */
    const priority = { starting: 0, streaming: 1, waiting: 2 }
    /** key -> status. */
    const states = new Map()
    // A turn another client started on a chat open here is Working too.
    const foreignIds = new Set(foreign?.activeIds() ?? [])
    for (const sessionId of new Set([...runner.active.keys(), ...runner.starting, ...asked, ...foreignIds])) {
      const status = asked.has(sessionId) ? 'waiting'
        : runner.active.has(sessionId) || foreignIds.has(sessionId) ? 'streaming'
          : 'starting'
      for (const key of activeKeysOf(sessionId)) {
        const previous = states.get(key)
        if (previous === undefined || priority[status] > priority[previous]) states.set(key, status)
      }
    }
    return [...states].map(([session_key, status]) => ({ session_key, status }))
  }

  /**
   * Publish the session's current goal after a successful goal command.
   *
   * Hermex applies a `session.control.update` frame to the goal menu it is
   * showing, so a goal command updates the phone immediately instead of waiting
   * for the next attach. The snapshot is read back from the same durable goal
   * projection `session.control.read` uses, so the frame can never disagree
   * with the next read. Loop and heartbeat stay absent: DSH has no such domain.
   * A failed read is contained — the command's own answer stands, and the phone
   * reads the goal again on its next attach.
   *
   * @param {string} sessionId session whose goal changed.
   * @returns {Promise<void>} resolves after the publish, or after an honest skip.
   */
  async function publishGoalControl(sessionId) {
    if (typeof host?.sessionGoal !== 'function') return
    try {
      const projection = await host.sessionGoal(sessions.resolve(sessionId))
      hub.publish('session.control.update', { control: completeControl(controlOf(projection).control) }, sessionId)
    } catch (error) {
      logger.warn?.('hermes-gateway: goal control update failed: ' + String(error?.message ?? error))
    }
  }

  /**
   * Dispatch one method.
   * @param {string} method method name.
   * @param {object} params params.
   * @returns {Promise<object>} result.
   */
  async function dispatch(method, params = {}) {
    const p = params !== null && typeof params === 'object' ? params : {}
    switch (method) {
      case 'gateway.ping':
        return { ok: true }
      case 'client.capabilities':
        // Acknowledging server_requests is what makes the host send approval and
        // clarify as reverse requests. Refusing it withdraws approvals silently.
        // The reply lists those requests as Hermes does: the Hermes mobile app
        // drops the connection on any other shape.
        return capabilitiesReply()
      case 'profiles.list':
        return completeProfilesList(profiles === undefined ? profilesListBody() : await profiles.list(p), botsDir)
      case 'profiles.create':
        if (profiles === undefined) throw rpcError(-32601, 'Bots are not available on this host')
        return await profiles.create(p)
      case 'profiles.get_asset':
        return profiles === undefined ? { found: false, asset: String(p.asset ?? '') } : profiles.getAsset(p)
      case 'profiles.set_asset':
        if (profiles === undefined) throw rpcError(-32601, 'Bots are not available on this host')
        return profiles.setAsset(p)
      case 'profiles.describe': {
        // Hermex's Default Model page (#1685, `HermesDefaultModelView.swift`)
        // reads the Profile's model as `model.default` + `model.provider`
        // (`BotProfileEditor.swift:25`). DSH's Profile model is the deployment
        // default the catalog reports; profiles.configure below writes it.
        const requested = typeof p.name === 'string' && p.name.length > 0 ? p.name : PROFILE_NAME
        if (requested !== PROFILE_NAME) {
          if (profiles !== undefined) return profiles.describe(requested)
          throw rpcError(4001, 'DeepSeek Harness has one Profile, "' + PROFILE_NAME + '", not "' + requested + '"')
        }
        const selection = typeof host?.models === 'function' ? (await host.models().catch(() => ({})))?.default : undefined
        const pinned = typeof selection?.model === 'string' && selection.model.length > 0
          && typeof selection?.provider === 'string' && selection.provider.length > 0
        return {
          ...profileRow(),
          description: '',
          soul: '',
          ...(profiles !== undefined ? bots.uiMetaOf(PROFILE_NAME) : {}),
          ...(pinned ? { model: { default: selection.model, provider: selection.provider } } : {}),
        }
      }
      case 'insights.get':
        // DSH exposes no message count; the Usage screen marks its Messages total
        // approximate, and 0 is the honest value rather than a fabricated count.
        return { messages: 0 }
      case 'session.most_recent':
        return { ok: true }
      case 'session.list': {
        // Scoped as Hermes scopes it: one profile's chats, hidden Bot Chats
        // only when asked for, and an exact title when one is named. A bot's
        // chat is found this way: `{profile, title: "Bot Chat", include_hidden}`,
        // which both apps need to answer with exactly one row carrying a
        // resolved_id (the id it resumes by).
        const profile = profileParam(p.profile)
        const includeHidden = p.include_hidden === true
        const title = typeof p.title === 'string' && p.title.length > 0 ? p.title : undefined
        const lookup = title !== undefined || includeHidden || profile !== PROFILE_NAME
        let list = (await rows({ profile, includeHidden }))
          .filter(row => title === undefined || row.title === title)
          .map(row => {
            const shaped = sessionRowOf(row)
            return { ...shaped, profile, hidden: sessions.isHidden(shaped.id), resolved_id: lookup ? shaped.id : null }
          })
        // A Bot Chat opened but never written to has no DSH session yet; it is
        // still the bot's chat, so a second open finds it instead of making another.
        if (lookup) {
          for (const draft of sessions.unpromotedOf(profile)) {
            if (title !== undefined && draft.title !== title) continue
            if (!includeHidden && draft.hidden === true) continue
            list.push({
              id: draft.id, source: 'gui', ...(typeof draft.title === 'string' ? { title: draft.title } : {}),
              started_at: draft.createdAt, last_active: draft.createdAt, pinned: false, archived: false, unread: false,
              hidden: draft.hidden === true, message_count: 0, profile, resolved_id: draft.id,
            })
          }
        }
        if (Number.isSafeInteger(p.limit) && p.limit >= 0) list = list.slice(0, p.limit)
        return { sessions: list }
      }
      case 'session.archive': {
        // Redde's Start Fresh puts a bot's chat aside this way.
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const archived = p.archived !== false
        if (sessions.draft(sessionId) !== undefined && sessions.resolve(sessionId) === sessionId) {
          // Never written to: there is nothing in DSH to archive, so the draft goes.
          if (archived) sessions.forget(sessionId)
          return { ok: true, session_id: sessionId, archived }
        }
        const reply = await backend.call('POST', '/api/session/archive', { body: { session_id: sessions.resolve(sessionId), archived } })
        if (reply.json?.ok !== true) throw rpcError(-32000, String(reply.json?.error ?? 'Archive refused'))
        bumpRevision(sessionId)
        return { ok: true, session_id: sessionId, archived }
      }
      case 'session.active_list':
        // The list's live-state read; the contract maps streaming to Working
        // and waiting to Input, and the rest to no state at all.
        return { sessions: activeRows() }
      case 'session.create': {
        // A draft: DSH bakes a session's cwd at creation and validates workspace
        // membership against it, so creating it now would lock the folder before
        // the composer can pick one. promote() creates it on the first prompt.
        const requestedCwd = typeof p.cwd === 'string' && p.cwd.trim().length > 0 ? p.cwd.trim() : undefined
        // A bot's chat names the bot: it is listed under the bot, given the
        // bot's soul, and starts on the bot's model.
        const profile = profileParam(p.profile)
        const bot = profile === PROFILE_NAME ? undefined : bots?.get(profile)
        // A bot with no folder named gets its own folder, never DSH's last one.
        const fallbackCwd = profile === PROFILE_NAME ? await defaultWorkspace() : await botWorkspace(profile)
        const draft = sessions.createDraft({
          cwd: requestedCwd ?? fallbackCwd,
          ...(profile !== PROFILE_NAME ? { profile } : {}),
          hidden: p.hidden === true,
        })
        if (typeof p.title === 'string' && p.title.length > 0) sessions.noteTitle(draft.id, p.title)
        // /clear opens a chat on its old folder and model; a plain new chat takes
        // the host's defaults, so the composer's chips start populated.
        if (typeof p.model === 'string' && p.model.length > 0) {
          sessions.update(draft.id, { model: p.model })
          if (typeof p.provider === 'string' && p.provider.length > 0) sessions.update(draft.id, { provider: p.provider })
        } else if (bot?.model !== undefined) {
          sessions.update(draft.id, { model: bot.model, ...(bot.provider !== undefined ? { provider: bot.provider } : {}) })
        } else if (typeof p.provider === 'string' && p.provider.length > 0) {
          sessions.update(draft.id, { provider: p.provider })
        }
        const defaults = await defaultState()
        return {
          session_id: draft.id,
          stored_session_id: draft.id,
          session_key: draft.id,
          message_count: 0,
          messages: [],
          info: draftInfo(draft, defaults),
        }
      }
      case 'session.resume': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const draft = sessions.draft(sessionId)
        // An unpromoted draft has no DSH session yet: answer from the draft so
        // the attach completes and the composer can still pick a folder.
        if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
          const info = draftInfo(draft, await defaultState())
          return {
            session_id: sessionId,
            stored_session_id: sessionId,
            session_key: sessionId,
            message_count: 0,
            messages: [],
            messages_omitted: true,
            info,
            running: false,
            open_requests: requests.openFor(sessionId),
          }
        }
        const detail = await detailOf(sessionId)
        // Every attach reads this; an empty list is a clear, so a request that
        // survived a reconnect must be replayed here as well as in the replay.
        const reply = { ...resumeReplyOf(detail), open_requests: requests.openFor(sessionId) }
        // Hermex always sends omit_messages:true and reads the transcript over
        // REST. Redde (like stock `hermes serve` clients) opens a chat with an
        // explicit omit_messages:false and renders the resume's own rows, so an
        // empty list opened every chat blank. Only that explicit false fills it,
        // with the same newest-500 rows GET /api/sessions/{id}/messages serves.
        if (p.omit_messages === false && typeof transcript === 'function') {
          const page = await transcript(sessionId)
          if (page !== null && Array.isArray(page?.messages)) {
            reply.messages = page.messages
            reply.messages_omitted = false
            reply.message_count = Math.max(reply.message_count, page.messages.length)
          }
        }
        return reply
      }
      case 'session.title': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        // The contract's read form: omitting the title asks for the current one.
        if (typeof p.title !== 'string' || p.title.trim().length === 0) {
          const resolvedId = sessions.resolve(sessionId)
          const draft = sessions.draft(sessionId)
          if (draft !== undefined && resolvedId === sessionId) {
            return { title: typeof draft.title === 'string' ? draft.title : null, session_key: sessionId }
          }
          const detail = await detailOf(sessionId)
          return { title: typeof detail.title === 'string' ? detail.title : null, session_key: sessionId }
        }
        const title = p.title.trim()
        const resolved = sessions.resolve(sessionId)
        if (sessions.draft(sessionId) !== undefined && resolved === sessionId) {
          // An unpromoted draft: remember the title and write it when promoted.
          sessions.noteTitle(sessionId, title)
          return { title, session_key: sessionId }
        }
        const reply = await backend.call('POST', '/api/session/rename', { body: { session_id: resolved, title } })
        if (reply.json?.ok !== true) throw rpcError(-32000, reply.json?.error ?? 'Rename refused')
        return { title, session_key: sessionId }
      }
      case 'session.delete': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        await deleteChat(sessionId)
        return { deleted: sessionId }
      }
      case 'session.branch': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const reply = await backend.call('POST', '/api/session/branch', {
          body: { session_id: sessions.resolve(sessionId), ...(Number.isSafeInteger(p.count) ? { keep_count: p.count, text_only: true } : {}) },
        })
        if (reply.json?.ok !== true) throw rpcError(-32000, reply.json?.error ?? 'Branch refused')
        const created = String(reply.json.session_id ?? '')
        return {
          session_id: created,
          stored_session_id: created,
          session_key: created,
          title: null,
          parent: sessionId,
          message_count: 0,
          messages: [],
          info: { session_id: created, running: false, session_key: created, ...approvalInfoOf(await readPreset(host, created)) },
        }
      }
      case 'session.workspace.move': {
        // A chat nothing has been sent in yet is still a draft: record the folder
        // and create the DSH session there on the first prompt. Once a session
        // exists, DSH cannot change its cwd (workspace membership is validated
        // against the creation folder), so refuse instead of silently reverting.
        const sessionId = String(p.session_key ?? p.session_id ?? '')
        const cwd = String(p.cwd ?? '').trim()
        if (sessionId.length === 0 || cwd.length === 0) throw rpcError(-32602, 'session_key and cwd required')
        const draft = sessions.draft(sessionId)
        if (draft !== undefined && sessions.resolve(sessionId) === sessionId) {
          // The host answers 4017 for a folder it cannot open, and the client has
          // a message for exactly that code.
          try {
            if (statSync(cwd).isDirectory() !== true) throw new Error('not a directory')
          } catch {
            throw rpcError(4017, 'the working folder does not exist')
          }
          sessions.update(sessionId, { cwd })
          return { cwd, branch: null, git_repo_root: null }
        }
        throw rpcError(-32000, "DeepSeek Harness cannot change a session's folder after its first message; start a new chat in that folder")
      }
      case 'session.interrupt': {
        const sessionId = String(p.session_id ?? '')
        const own = await runner.interrupt(sessionId)
        if (own.interrupted === true) return own
        // Stop works on a turn another client started too, as on a Hermes host:
        // DSH cancels it and its turn/end ends it on the phone.
        return (await foreign?.interrupt(sessionId)) ?? own
      }
      case 'session.steer':
        return runner.steer(String(p.session_id ?? ''), String(p.text ?? ''))
      case 'session.close':
        return { ok: true }
      case 'prompt.submit': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const extracted = await extractImages(typeof p.text === 'string' ? p.text : '')
        // Taken before the next await, so two sends cannot both carry an image.
        const attached = attachedTo(sessionId)
        attachedImages = attachedImages.filter(image => !attached.includes(image))
        const named = new Set(extracted.images.map(image => image.path))
        const images = [
          ...extracted.images,
          ...attached.filter(image => !named.has(image.path)).map(({ path, mediaType, name }) => ({ path, mediaType, name })),
        ]
        // History drops a message without text, so an image sent alone gets
        // the line Hermes uses for one.
        const text = extracted.text.trim().length === 0 && attached.length > 0
          ? attached.map(image => '[User attached image: ' + image.name + ']').join('\n')
          : extracted.text
        // Validate before promoting: an empty prompt used to create the DSH
        // session first and then fail, burning the draft's id for nothing.
        if (text.trim().length === 0 && images.length === 0) throw rpcError(-32602, 'text required')
        // The first prompt is when a draft becomes a real DSH session, in the
        // folder the composer picked (or the host default when it picked none).
        submitting.push(sessionId)
        try {
          try {
            await sessions.promote(sessionId)
          } catch (error) {
            throw rpcError(-32000, String(error?.message ?? error))
          }
          await applyPendingPreset(sessionId)
          await applyPendingFast(sessionId)
          const accepted = await runner.start({ sessionId, text, images })
          bumpRevision(sessionId)
          return accepted
        } catch (error) {
          // The app puts a refused message back in the composer; its images
          // must still be there when it is sent again.
          attachedImages = [...attached, ...attachedImages]
          throw error
        } finally {
          submitting.splice(submitting.indexOf(sessionId), 1)
        }
      }
      case 'image.attach_bytes': {
        // The Hermes apps send the bytes here and then a prompt that does not
        // name them: the image waits for the chat's next prompt.submit.
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const payload = String(p.content_base64 || p.data || '').replace(/^data:[^,]*,/i, '').replace(/\s+/g, '')
        if (payload.length === 0) throw rpcError(4015, 'content_base64 required')
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) throw rpcError(4017, 'data is not valid base64')
        const bytes = Buffer.from(payload, 'base64')
        if (bytes.length === 0) throw rpcError(4017, 'image is empty')
        if (bytes.length > MAX_IMAGE_BYTES) throw rpcError(4018, 'image is too large (the limit is 25 MiB)')
        const type = sniffImage(bytes)
        if (type === null) throw rpcError(4016, 'unsupported image: send a PNG, JPEG, WebP or GIF')
        const leaf = sanitizeUploadName(p.filename, 'image')
        const stem = leaf.slice(0, leaf.length - extname(leaf).length) || 'image'
        await mkdir(uploadsDir, { recursive: true, mode: 0o700 })
        const target = join(uploadsDir, randomUUID() + '-' + stem + type.extension)
        await writeFile(target, bytes, { mode: 0o600 })
        const name = basename(target)
        // Resolved first: a send during the await replaces the list.
        const path = await realpath(target)
        attachedImages.push({ sessionId, attachedPath: target, path, mediaType: type.mediaType, name })
        return {
          attached: true, path: target, count: attachedTo(sessionId).length,
          remainder: '', text: '[User attached image: ' + name + ']', bytes: bytes.length, name,
        }
      }
      case 'image.detach': {
        // The user removed the image from the composer before sending.
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const path = String(p.path ?? '').trim()
        if (path.length === 0) throw rpcError(4015, 'path required')
        const dropped = attachedTo(sessionId).filter(image => image.attachedPath === path)
        attachedImages = attachedImages.filter(image => !dropped.includes(image))
        return { detached: dropped.length > 0, count: attachedTo(sessionId).length }
      }
      case 'file.attach': {
        // A document is staged under the facade's uploads directory; its
        // absolute path travels in the prompt as @file:<path>, and the app's
        // preview reads the same path through /api/fs/download.
        const decoded = decodeUpload(p.data_url, 25 * 1024 * 1024)
        if (decoded === null) throw rpcError(-32602, 'data_url required')
        await mkdir(uploadsDir, { recursive: true, mode: 0o700 })
        const target = join(uploadsDir, randomUUID() + '-' + sanitizeUploadName(p.name, 'upload'))
        await writeFile(target, decoded.bytes, { mode: 0o600 })
        // Hermex's @file parser stops at whitespace; pick a quote absent from the path.
        const quote = /\s/.test(target) ? ['`', '"', "'"].find(char => !target.includes(char)) : undefined
        const ref = quote === undefined ? '@file:' + target : '@file:' + quote + target + quote
        return { attached: true, path: target, ref_text: ref }
      }
      case 'session.events.since': {
        const sessionId = String(p.session_id ?? '')
        // The replay always carries open_requests, and a missing key clears the
        // client's list, so the unanswered cards must travel with it.
        return {
          ...hub.since(sessionId, Number.isSafeInteger(p.last_seen) ? p.last_seen : 0),
          open_requests: requests.openFor(sessionId),
        }
      }
      case 'approval.respond': {
        const requestId = String(p.request_id ?? '')
        const resolved = requests.resolve(requestId, { choice: String(p.choice ?? 'deny') }, 'resolved')
        return { resolved: resolved ? 1 : 0 }
      }
      case 'request.answer': {
        const id = String(p.id ?? '')
        const result = p.result !== null && typeof p.result === 'object' ? p.result : {}
        const resolved = requests.resolve(id, { answer: result.answer ?? result.value ?? '' }, 'resolved')
        return { status: resolved ? 'ok' : 'expired' }
      }
      case 'clarify.respond': {
        // The method-call answer (Redde answers a clarify this way from a
        // notification, or one replayed after a reconnect); a live reverse
        // request is answered with its response frame instead.
        const requestId = String(p.request_id ?? '')
        if (requestId.length === 0) throw rpcError(-32602, 'request_id required')
        const resolved = requests.resolve(requestId, { answer: String(p.answer ?? '') }, 'resolved')
        return { status: resolved ? 'ok' : 'expired' }
      }
      case 'complete.slash': {
        // Redde's composer completion for a draft starting with "/": the same
        // catalogue commands.catalog serves, matched on the command name.
        const text = typeof p.text === 'string' ? p.text : ''
        if (!text.startsWith('/') || /\s/.test(text)) return { items: [], replace_from: 1 }
        const typed = text.slice(1).toLowerCase()
        const reply = await backend.call('GET', '/api/commands')
        const catalog = commandsOf(reply.json ?? {}, hostCommands)
        const items = []
        for (const pair of Array.isArray(catalog?.pairs) ? catalog.pairs : []) {
          const name = String(pair?.[0] ?? '').replace(/^\/+/, '')
          if (name.length === 0 || !name.toLowerCase().startsWith(typed)) continue
          const hint = typeof pair?.[2] === 'string' && pair[2].length > 0 ? ' ' + pair[2] : ''
          items.push({ text: name, display: '/' + name + hint, meta: String(pair?.[1] ?? ''), kind: 'command' })
        }
        return { items, replace_from: 1 }
      }
      case 'profiles.configure': {
        // Redde's "Make default" (model picker), Hermex's Settings -> Default
        // Model, and either app's Edit Bot for the main agent.
        // DSH has one profile; its model is the deployment default
        // (`agent-default-model`). Nothing else here maps onto DSH, so every
        // other section reports applied:false instead of pretending it was kept.
        const name = p.name === undefined || p.name === null || p.name === '' ? PROFILE_NAME : String(p.name)
        if (name !== PROFILE_NAME) {
          if (profiles !== undefined) return await profiles.configure(p)
          throw rpcError(4001, 'DeepSeek Harness has one Profile, "' + PROFILE_NAME + '", not "' + name + '"')
        }
        const applied = {}
        if (typeof p.model === 'string' && p.model.length > 0) {
          if (typeof host?.setDefaultModel !== 'function') throw rpcError(-32601, 'Changing the default model is not available on this host')
          const outcome = await host.setDefaultModel({ model: p.model, provider: typeof p.provider === 'string' ? p.provider : undefined })
          if (outcome?.ok !== true) throw rpcError(-32000, String(outcome?.reason ?? 'The default model was not changed.'))
          applied.model = true
        }
        if (p.soul !== undefined) applied.soul = false
        if (p.description !== undefined) applied.description = false
        if (p.enabled_toolsets !== undefined) applied.toolsets = false
        // The main profile's app settings (Redde's bot messaging switch, a face).
        if (p.ui_meta !== undefined) {
          if (profiles !== undefined) profiles.configureMainMeta(p, applied)
          else applied.ui_meta = false
        }
        if (p.disabled_skills !== undefined) applied.skills = false
        if (p.enabled_mcp_servers !== undefined) applied.mcp_servers = false
        return { ok: true, name, applied }
      }
      case 'clarify.lock': {
        const requestId = String(p.request_id ?? '')
        const resolved = requests.resolve(requestId, { answer: String(p.answer ?? '') }, 'resolved')
        return { status: resolved ? 'ok' : 'expired' }
      }
      case 'model.options': {
        const reply = await backend.call('GET', '/api/models')
        const options = modelOptionsOf(reply.json ?? {})
        // The picker's active tick comes from this reply, not from session.info,
        // so a chat must answer with the model the session actually runs.
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length > 0) {
          try {
            const detail = await detailOf(sessionId)
            if (typeof detail.model === 'string' && detail.model.length > 0) options.model = detail.model
            if (typeof detail.model_provider === 'string' && detail.model_provider.length > 0) {
              options.provider = detail.model_provider
            }
          } catch { /* fall back to the catalog default */ }
        }
        return options
      }
      case 'commands.catalog': {
        const reply = await backend.call('GET', '/api/commands')
        // The facade's catalogue is empty (DSH's registry has no webui shape),
        // so the listener adds the host command it executes itself: the phone's
        // slash panel needs /goal listed, with its argument hint.
        return commandsOf(reply.json ?? {}, hostCommands)
      }
      case 'command.dispatch': {
        // Hermex drives its /goal controls (and skill dispatch) through this
        // call. The host owns the command grammar and the domain state behind
        // it; only the webui's goal vocabulary is translated in runCommand.
        const name = typeof params.name === 'string' ? params.name.trim().replace(/^\/+/, '') : ''
        if (name.length === 0 || /\s/.test(name)) throw rpcError(-32602, 'command.dispatch needs a command name')
        const sessionId = typeof params.session_id === 'string' && params.session_id.length > 0 ? params.session_id : undefined
        if (sessionId === undefined) throw rpcError(-32602, 'command.dispatch needs a session_id')
        return runCommand(sessionId, name, typeof params.arg === 'string' ? params.arg : '')
      }
      case 'slash.exec': {
        // A typed slash line: Hermex sends "/hello world", Redde "hello world".
        // Hermes runs it in its slash worker; here it is the same host command
        // execution command.dispatch uses, so both apps' /commands run.
        const line = typeof params.command === 'string' ? params.command.trim().replace(/^\/+/, '') : ''
        const space = line.search(/\s/)
        const name = space < 0 ? line : line.slice(0, space)
        if (name.length === 0) throw rpcError(-32602, 'slash.exec needs a command')
        const sessionId = typeof params.session_id === 'string' && params.session_id.length > 0 ? params.session_id : undefined
        if (sessionId === undefined) throw rpcError(-32602, 'slash.exec needs a session_id')
        return runCommand(sessionId, name, space < 0 ? '' : line.slice(space + 1).trim())
      }
      case 'session.compress': {
        // Hermex's /compress (and its /compact alias) on a Hermes chat. DSH has
        // a real manual compaction, the `/compact` command (dsh-command-compact),
        // run here through the host's command execution exactly as /goal is.
        // It takes no focus topic, so a focused request is refused rather than
        // silently compacting something else; it refuses on its own while a
        // turn or another compaction runs.
        const sessionId = typeof params.session_id === 'string' && params.session_id.length > 0 ? params.session_id : undefined
        if (sessionId === undefined) throw rpcError(-32602, 'session.compress needs a session_id')
        profileParam(params.profile)
        if (typeof host?.executeCommand !== 'function') {
          throw rpcError(-32601, 'session.compress is not available on this host')
        }
        const focus = typeof params.focus_topic === 'string' ? params.focus_topic.trim() : ''
        if (focus.length > 0) {
          return { status: 'aborted', message: 'DeepSeek Harness compacts without a focus topic. Send /compress on its own.' }
        }
        // An unpromoted draft has no DSH session and so no history yet.
        if (sessions.draft(sessionId) !== undefined && sessions.resolve(sessionId) === sessionId) {
          return { status: 'compressed', removed: 0, message: 'No compactable history yet.' }
        }
        // No turn stream is attached to an idle chat, so DSH's own
        // compaction/start and compaction/end never reach the socket here. The
        // bracket is published around the command instead: "Compacting
        // context" shows while DSH condenses and ends when it returns
        // (HermesChatTurnCoordinator.swift:1083-1095).
        hub.publish('status.update', { kind: 'compacting', text: 'Compacting context' }, sessionId)
        let execution
        try {
          // The phone may still hold the draft id of a chat promoted on its
          // first prompt; DSH knows only the promoted id.
          execution = await host.executeCommand({ sessionId: sessions.resolve(sessionId), line: '/compact' })
        } finally {
          hub.publish('status.update', { kind: 'compacted', text: 'Context compacted' }, sessionId)
        }
        if (execution === undefined) throw rpcError(-32601, 'This DeepSeek Harness has no /compact command')
        return compressReplyOf(execution)
      }
      case 'projects.tree': {
        // Hermes projects are host folders: DSH workspaces are exactly that, and
        // their session membership is what the client draws its lanes from.
        const reply = await backend.call('GET', '/api/workspaces')
        const workspaces = Array.isArray(reply.json?.workspaces) ? reply.json.workspaces : []
        return {
          projects: workspaces.map(projectOf)
            .map(project => {
              // A bot's chats are its own, not the folder's lane.
              const sessionIds = project.sessionIds.filter(id => listedIn(id, PROFILE_NAME, false))
              return { ...project, sessionIds, sessionCount: sessionIds.length }
            }),
        }
      }
      case 'projects.project_sessions': {
        // One project with its sessions, in the tree's repos[].groups[] lanes.
        // Redde opens a project with this (Hermex draws its lanes from the
        // tree's sessionIds instead). DSH has no repos or branches inside a
        // workspace, so it is one repo with one `main` lane.
        const projectId = String(p.project_id ?? '')
        if (projectId.length === 0) throw rpcError(-32602, 'project_id required')
        const reply = await backend.call('GET', '/api/workspaces')
        const workspaces = Array.isArray(reply.json?.workspaces) ? reply.json.workspaces : []
        const workspace = workspaces.find(entry => String(entry?.id ?? entry?.path ?? '') === projectId)
        if (workspace === undefined) throw rpcError(-32602, 'project not found: ' + projectId)
        const project = projectOf(workspace)
        const members = new Set(project.sessionIds)
        const listed = await backend.call('GET', '/api/sessions', { query: { include_archived: 1 } })
        if (listed.status !== 200) throw new Error('session list failed (HTTP ' + listed.status + ')')
        const rows = (Array.isArray(listed.json?.sessions) ? listed.json.sessions : [])
          .filter(item => item?.archived !== true && members.has(String(item?.session_id ?? item?.sessionId ?? '')))
          .filter(item => listedIn(String(item?.session_id ?? item?.sessionId ?? ''), PROFILE_NAME, false))
          .sort((left, right) =>
            Number(right.last_message_at ?? right.updated_at ?? 0) - Number(left.last_message_at ?? left.updated_at ?? 0))
          .map(sessionRowOf)
        const lastActive = rows.reduce((newest, row) => Math.max(newest, Number(row.last_active ?? 0)), 0)
        return {
          project: {
            ...project,
            ...(lastActive > 0 ? { lastActive } : {}),
            repos: [{ id: project.id, label: project.label, groups: [{ id: 'main', label: 'main', sessions: rows }] }],
          },
        }
      }
      case 'config.set': {
        // The composer's model, effort, Fast and yolo writes. The client checks
        // that the reply echoes key/scope/value, so a bare acknowledgement reads
        // as an unknown outcome and the picker errors out.
        const sessionId = String(p.session_id ?? '')
        const key = String(p.key ?? '')
        const value = String(p.value ?? '')
        if (key === 'model') {
          if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
          const tokens = value.split(/\s+/).filter(Boolean)
          const model = tokens[0] ?? ''
          if (model.length === 0) throw rpcError(-32602, 'model required')
          let provider
          for (let index = 0; index < tokens.length; index += 1) {
            if (tokens[index] === '--provider' && typeof tokens[index + 1] === 'string') provider = tokens[index + 1]
          }
          const draftModel = sessions.draft(sessionId)
          if (draftModel !== undefined && sessions.resolve(sessionId) === sessionId) {
            sessions.update(sessionId, { model, ...(provider === undefined ? {} : { provider }) })
            return { ok: true, key: 'model', scope: 'session', value, confirm_required: false, deferred: false }
          }
          const applied = await backend.call('POST', '/api/session/update', {
            body: { session_id: sessions.resolve(sessionId), model, ...(provider === undefined ? {} : { model_provider: provider }) },
          })
          if (applied.status !== 200 || applied.json?.ok === false) {
            throw rpcError(-32000, String(applied.json?.error ?? 'model change refused'))
          }
          return { ok: true, key: 'model', scope: 'session', value, confirm_required: false, deferred: false }
        }
        if (key === 'reasoning') {
          if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
          const draftEffort = sessions.draft(sessionId)
          if (draftEffort !== undefined && sessions.resolve(sessionId) === sessionId) {
            sessions.update(sessionId, { effort: value })
            return { ok: true, key: 'reasoning', scope: 'session', value, effort: value }
          }
          const applied = await backend.call('POST', '/api/reasoning', { body: { session_id: sessions.resolve(sessionId), effort: value } })
          if (applied.status !== 200 || applied.json?.ok !== true) {
            throw rpcError(-32000, String(applied.json?.error ?? 'reasoning change refused'))
          }
          return {
            ok: true,
            key: 'reasoning',
            scope: 'session',
            value,
            effort: String(applied.json?.effective_effort ?? value),
          }
        }
        // DSH has no fast mode; dsh-openrouter-plus's throughput presets are
        // the nearest real thing, so Fast drives those when the plugin is
        // there. Without it the refusal says what to install. A key-level
        // error keeps config.set available and lets the control revert,
        // where an echoed success would show a state nothing stored.
        if (key === 'fast') {
          if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
          // Hermes's words: pickers send fast or normal, /fast may send on,
          // off, toggle, status or nothing. The reply names the mode as
          // Hermes does, fast or normal.
          const word = value.trim().toLowerCase()
          const mode = Object.hasOwn(FAST_WORDS, word) ? FAST_WORDS[word] : undefined
          if (mode === undefined) throw rpcError(-32602, 'unknown fast mode: ' + value)
          if (fast === undefined) {
            throw rpcError(-32000, 'config.set fast is not supported by DeepSeek Harness. ' + OPENROUTER_PLUS_HINT)
          }
          if (mode === 'ultrafast' || mode === 'auto' || mode === 'cold') {
            throw rpcError(-32000, mode + ' mode is not available here: dsh-openrouter-plus offers Fast on or off.')
          }
          let enabled = mode === 'fast'
          if (mode === 'status' || mode === 'toggle') {
            const current = await fastStateOf(sessionId)
            if (mode === 'status') return { ok: true, key, scope: 'session', value: current ? 'fast' : 'normal' }
            enabled = !current
          }
          await switchFast(sessionId, enabled)
          return { ok: true, key, scope: 'session', value: enabled ? 'fast' : 'normal', confirm_required: false, deferred: false }
        }
        if (key === 'yolo') {
          if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
          const enabled = ['on', '1', 'true'].includes(value)
          if (!enabled && !['off', '0', 'false'].includes(value)) throw rpcError(-32602, 'yolo takes on or off')
          await withPermissionLock(sessionId, () => switchYolo(sessionId, enabled))
          return { ok: true, key, scope: 'session', value: enabled ? '1' : '0' }
        }
        if (key === 'approvals.mode') {
          // Hermex calls this a Profile setting. Here it switches the chat it
          // was tapped in and nothing else: DSH's default also governs desktop
          // sessions, which a tap on the phone must not change.
          const preset = presetForMode(value)
          if (preset === undefined) throw rpcError(-32602, 'approvals.mode takes manual, smart or off')
          if (sessionId.length === 0) {
            throw rpcError(-32602, 'approvals.mode needs a session_id: it is set per chat on DeepSeek Harness')
          }
          await withPermissionLock(sessionId, () => switchPreset(sessionId, preset))
          return { ok: true, key, scope: 'session', value, confirm_required: false, deferred: false }
        }
        // personality is a Profile-wide host write DSH has no equivalent for. A key-level error keeps this write failing without
        // marking config.set itself unavailable, which would disable the model,
        // effort and Fast controls on every chat of the connection.
        throw rpcError(-32000, 'config.set ' + key + ' is not supported by DeepSeek Harness')
      }
      case 'session.control.read': {
        const sessionId = typeof params.session_id === 'string' && params.session_id.length > 0 ? params.session_id : undefined
        if (sessionId === undefined) throw rpcError(-32602, 'session.control.read needs a session_id')
        // Without the host read there is nothing honest to report, so the method
        // stays unavailable and the phone hides the control.
        if (typeof host?.sessionGoal !== 'function') throw rpcError(-32601, 'session.control.read is not available on this host')
        // The goal only: DSH has no loop or heartbeat domain, so their keys are
        // absent (never empty objects) and the phone offers no Pause/Resume.
        const read = controlOf(await host.sessionGoal(sessions.resolve(sessionId)))
        completeControl(read.control)
        return read
      }
      case 'prompt.btw': {
        // Hermex's /btw: a question beside the chat. The reply names a task and
        // the answer follows as `btw.complete`; the chat never sees either.
        if (typeof host?.openAside !== 'function') throw rpcError(-32601, 'prompt.btw is not available on this host')
        const sessionId = String(p.session_id ?? '')
        const question = String(p.text ?? '').trim()
        if (sessionId.length === 0 || question.length === 0) throw rpcError(-32602, 'session_id and text required')
        if (isUnpromoted(sessionId)) throw rpcError(-32000, 'Send this chat a message before asking a side question')
        const asideId = await host.openAside(sessions.resolve(sessionId))
          .catch(error => { throw rpcError(-32000, String(error?.message ?? error)) })
        // The client has no failure state for an answer, so a failure is the text.
        void host.askAside(asideId, question).catch(error => String(error?.message ?? error)).then(text => {
          hub.publish('btw.complete', { task_id: asideId, text }, sessionId)
        })
        return { status: 'running', task_id: asideId }
      }
      case 'subagent.roster': {
        if (typeof host?.subagentCounts !== 'function') throw rpcError(-32601, 'subagent.roster is not available on this host')
        const profile = profileParam(p.profile)
        const counts = [...await host.subagentCounts()].filter(([id]) => sessions.profileOf(id) === profile)
        return { sessions: counts.map(([id, subagents]) => ({ session_id: id, subagents, background: 0 })) }
      }
      case 'subagent.list':
      case 'subagent.tail':
      case 'subagent.interrupt':
      case 'subagent.steer': {
        if (typeof host?.runningSubagents !== 'function') throw rpcError(-32601, method + ' is not available on this host')
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const root = sessions.resolve(sessionId)
        const workers = isUnpromoted(sessionId) ? [] : await host.runningSubagents(root).catch(error => {
          throw rpcError(error?.code === 'unsupported' ? -32601 : -32000, String(error?.message ?? error))
        })
        if (method === 'subagent.list') return { subagents: workers.map(worker => subagentRowOf(worker, root)) }
        const id = String(p.subagent_id ?? '')
        if (id.length === 0) throw rpcError(-32602, 'subagent_id required')
        // Only a worker of this chat, and only while it works.
        const worker = workers.find(candidate => candidate.id === id)
        if (method === 'subagent.tail') {
          const text = worker === undefined ? '' : await host.subagentTail(worker)
          return { subagent_id: id, available: text.length > 0, text: text.slice(-SUBAGENT_TAIL), truncated: text.length > SUBAGENT_TAIL }
        }
        if (method === 'subagent.interrupt') {
          if (worker !== undefined) await host.interruptSubagent(id)
          return { subagent_id: id, found: worker !== undefined }
        }
        const text = String(p.text ?? '').trim()
        if (text.length === 0) throw rpcError(-32602, 'text required')
        // A one-shot worker takes no messages, and DSH says so by refusing.
        const status = worker === undefined ? 'rejected' : await host.steerSubagent(id, text).then(() => 'queued', error => {
          logger.info?.('hermes-gateway: DSH refused to steer a subagent: ' + String(error?.message ?? error))
          return 'rejected'
        })
        return { subagent_id: id, status }
      }
      case 'session.context_breakdown': {
        const sessionId = String(p.session_id ?? '')
        if (sessionId.length === 0) throw rpcError(-32602, 'session_id required')
        const parts = isUnpromoted(sessionId) ? undefined : await host.contextBreakdown(sessions.resolve(sessionId))
        if (parts === undefined) throw rpcError(-32000, 'This chat has no context to break down yet')
        return contextBreakdownOf(parts)
      }
      case 'display.status': {
        // Hermes 0.22's Agent's Screen is a profile's own Linux desktop (Xvnc +
        // Xfce, `tools/bot_desktop/`) that its computer_use tool draws on. DSH
        // has no such desktop, so there is nothing to watch. -32601 here is
        // wrong: Redde reads it as "this Hermes predates display.*" and tells
        // the user to upgrade to 0.22 (`BotScreen.swift`, `isMissingMethod`).
        // An unsupported status is the true answer, and Redde shows it as "no
        // screen on this host". The other display.* methods stay -32601: Redde
        // calls them only after a status that says a screen exists.
        const profile = profileParam(p.profile)
        return displayStatusOf(profile)
      }
      case 'setup.status': {
        // Hermex 2.5.0's session list asks this once per connect, on refresh and
        // on a Profile switch, and shows "No model provider yet. Add an API key
        // so Hermes can answer." only when the reply says `provider_configured:
        // false` (`SessionListViewModel.swift:2116-2126`). A missing field shows
        // nothing, and -32601 stops the reads for this socket.
        //
        // DSH answers the question itself: `session/modelCatalog`'s
        // `routableProviders` lists the provider routes with at least one
        // available model (session-controller `types.ts` ModelCatalog), and every
        // DSH provider offers no models until its credential resolves (pi-ai
        // returns [] on MISSING_CREDENTIAL; the DeepSeek API-key and account
        // providers return [] when unauthenticated). An empty list is therefore
        // "no working provider", and a non-empty one is a provider that can
        // answer. Two cases stay unknown and omit the field rather than guess: a
        // catalog that could not be read at all, and a catalog with no routable
        // provider but a provider whose listing failed (it may well have a key).
        if (typeof host?.models !== 'function') {
          throw rpcError(-32601, 'setup.status is not available on this host')
        }
        // A Webapp host answers a Profile it does not have with 4001
        // profile_mismatch; a bot runs on the same providers as the main one.
        profileParam(p.profile)
        return setupStatusOf(await host.models())
      }
      case 'plugins.manage': {
        // Hermex 2.1.0 drives Settings -> Server -> Plugins entirely through this
        // one method: `list`, `toggle`, `update`, and the lifecycle actions
        // (install, remove, settings) it renders as buttons. A row is one plugin
        // bundle - a package the profile selects - because that is the layer DSH
        // can version and replace; the Loader entries a bundle contributes are
        // internal wiring with no package identity of their own.
        const parsed = parseManageParams(p)
        // -32601 is how this facade tells Hermex a method does not exist. On
        // Hermex 2.1.0 the Settings row is unconditional and this answer becomes
        // its "Couldn't Load Plugins" screen, so the host reports that it cannot
        // manage plugins instead of drawing a broken list.
        if (typeof host?.plugins !== 'object' || host.plugins === null) {
          throw rpcError(-32601, 'plugins.manage is not available on this host')
        }
        if (!(await host.plugins.available())) {
          throw rpcError(-32601, 'plugins.manage is not available on this host')
        }
        /**
         * Read one plugin's row back after a write.
         *
         * The reply carries a row read after the change: the row the request
         * started from would show the state the write replaced, and a failed
         * read answers null, which is the client's cue to take its own read()
         * fallback.
         *
         * @returns {Promise<object|null>} the row, or null when the read failed.
         */
        async function readBackRow() {
          return host.plugins.listBundles()
            .then(bundles => bundles.map(pluginRowOf).find(candidate => candidate?.key === parsed.key) ?? null)
            .catch(() => null)
        }
        switch (parsed.action) {
          case 'list':
            return pluginsBodyOf(await host.plugins.listBundles())
          case 'toggle': {
            // Bundles are addressed by package name, which is also the row key the
            // phone sends back, so a key names exactly one package.
            const bundles = await host.plugins.listBundles()
            const before = bundles.find(bundle => String(bundle?.name ?? '') === parsed.key)
            if (before === undefined) throw rpcError(PLUGIN_CODES.missing, 'No plugin on this host has that key')
            // A package the phone is not shown must not be switchable by a crafted
            // key. The desktop hides launch-mode and missing bundles for a reason:
            // selecting one on a live profile can leave the next start in a mode
            // this profile cannot compose.
            if (!listableBundle(before)) {
              throw rpcError(
                PLUGIN_CODES.refused,
                'That package is not a plugin this host manages from the phone: it is part of the installation, ' +
                  'or nothing is installed under that name.',
              )
            }
            // A bundle carrying a read-only reason belongs to the installation
            // or cannot be addressed by the profile patch. DSH's reason is a
            // two-value union, and both are said in plain words rather than being
            // sent as a code.
            if (before.readOnlyReason !== undefined) {
              // listBundles only reports 'management-required' for a bundle, so the
              // named case is the whole story; an unknown future reason still reads
              // as a plain refusal rather than a code.
              throw rpcError(
                PLUGIN_CODES.refused,
                'DSH cannot enable or disable that plugin from here' +
                  (before.readOnlyReason === 'management-required'
                    ? ': it is part of the DSH installation, which has to stay enabled.'
                    : '.'),
              )
            }
            const change = await host.plugins.setBundleEnabled(parsed.key, parsed.enable)
            // A refused change is the host's own answer, so it is forwarded in the
            // host's words rather than reported as a silent no-op. The host's
            // ManagementError carries {code, diagnostic} - never a message - so
            // the diagnostic is what the phone shows, then the code.
            if (change?.application === 'failed' || change?.application === 'cancelled') {
              const detail = change?.error?.diagnostic ?? change?.error?.code ?? change?.application
              throw rpcError(PLUGIN_CODES.refused, String(detail))
            }
            // `overridden` saved the patch but a higher-priority layer keeps the
            // row in its old state. Answering it as applied would contradict the
            // row the screen shows, and Hermex has no field for it, so it is a
            // refusal carrying DSH's own wording.
            if (change?.application === 'overridden') {
              const detail = change?.error?.diagnostic ?? change?.error?.code
              throw rpcError(
                PLUGIN_CODES.refused,
                'DSH saved the change, but a higher-priority layer keeps that plugin as it was, so it is not in effect' +
                  (detail === undefined ? '.' : ': ' + String(detail)),
              )
            }
            // The reply carries the row read back after the change. A failed
            // re-read answers `plugin: null`, which is what makes the client take
            // its own read() fallback; reusing the pre-toggle row instead would
            // show the switch returning to a state the host may no longer be in.
            return toggleReplyOf(change ?? {}, await readBackRow())
          }
          case 'update': {
            // An update replaces the installed package with a newer release, so
            // the bundle has to name the way it can be replaced before anything is
            // asked for: DSH reports no `update` for one the installation supplies
            // or one installed from a path, and no newer release can replace those.
            const bundles = await host.plugins.listBundles()
            const before = bundles.find(bundle => String(bundle?.name ?? '') === parsed.key)
            if (before === undefined) throw rpcError(PLUGIN_CODES.missing, 'No plugin on this host has that key')
            if (!listableBundle(before)) {
              throw rpcError(
                PLUGIN_CODES.refused,
                'That package is not a plugin this host manages from the phone: it is part of the installation, ' +
                  'or nothing is installed under that name.',
              )
            }
            if (before.update === undefined) {
              throw rpcError(
                PLUGIN_CODES.refused,
                'That plugin has no update from the phone: the DSH installation supplies it, it was installed from ' +
                  'a path or an alias, its version is not semver, or DSH manages it as part of the installation.',
              )
            }
            // A git-pinned copy updates to another commit of the host's repository
            // directory, which is a host-side operation, not a release the phone
            // can pick.
            if (before.update === 'git') {
              throw rpcError(
                PLUGIN_CODES.refused,
                'That plugin is pinned to a git commit on this host, so it updates to another commit on the host, ' +
                  'not from the phone.',
              )
            }
            const versions = await host.plugins.listVersions(parsed.key)
            // A refused list carries DSH's own reason; forwarding it is the only
            // honest answer, since no version can be chosen from a list that was
            // never read.
            if (versions?.status !== 'listed') {
              throw rpcError(
                PLUGIN_CODES.refused,
                String(versions?.reason ?? 'DSH could not read a version list for that plugin'),
              )
            }
            // The list is newest first. The candidate is DSH's own: the newest
            // version that still declares a bundle, accepts this DSH build, and is
            // neither deprecated nor a prerelease. The phone has no version chooser
            // and no confirmation - one tap installs - so taking a prerelease or a
            // deprecated release here would install what the desktop would skip.
            const eligible = (versions.versions ?? []).find(
              version => version?.bundle === true &&
                version?.incompatible === undefined &&
                version?.deprecated === undefined &&
                version?.prerelease !== true,
            )
            if (eligible === undefined) {
              // Nothing newer to install: the unchanged form of the toggle reply
              // still carries the row read back now.
              return updateReplyOf(undefined, await readBackRow())
            }
            const update = await host.plugins.updateBundle(parsed.key, eligible.version, { registry: versions.registry })
            // A failed or cancelled installation is the host's own answer, so it is
            // forwarded in the host's words; ChangeResult.error carries {code,
            // diagnostic}, never a message.
            if (update?.result?.application === 'failed' || update?.result?.application === 'cancelled') {
              const detail = update.result.error?.diagnostic ?? update.result.error?.code ?? update.result.application
              throw rpcError(PLUGIN_CODES.refused, String(detail))
            }
            return updateReplyOf(update, await readBackRow())
          }
          case 'install': {
            let change
            let name
            if (parsed.identifier.length > 0) {
              change = await host.plugins.installBundle(installSpecOf(parsed.identifier), { enabled: parsed.enable })
              name = String(change?.bundle ?? parsed.identifier)
            } else {
              name = parsed.catalogName
              if (await host.plugins.marketIndexes() === undefined) {
                throw rpcError(PLUGIN_CODES.refused, 'This host does not run the DSH plugin market.')
              }
              let version
              try {
                version = await catalogVersionOf(host.plugins, name, parsed.ref)
              } catch (error) {
                // A featured plugin no index lists installs from its repository.
                if (featuredSpecOf(name) === undefined || error?.rpcCode !== PLUGIN_CODES.missing) throw error
              }
              const installed = (await host.plugins.listBundles())
                .find(bundle => bundle?.name === name && bundle.availability !== 'missing')
              if (version === undefined) {
                if (installed !== undefined) {
                  throw rpcError(PLUGIN_CODES.refused, name + ' already exists on this host (version ' + String(installed.version ?? 'unknown') + ').')
                }
                change = await host.plugins.installBundle(featuredSpecOf(name), { enabled: parsed.enable })
              } else if (installed === undefined) {
                // `expected` makes DSH undo an install that delivers anything else.
                change = await host.plugins.installBundle(version.install.spec, {
                  enabled: parsed.enable,
                  expected: { name, version: version.version },
                  ...(version.install.registry === undefined ? {} : { registry: version.install.registry }),
                })
              } else if (!parsed.replace) {
                // The app offers Replace on the words "already exists".
                throw rpcError(PLUGIN_CODES.refused, name + ' already exists on this host (version ' + String(installed.version ?? 'unknown') + ').')
              } else if (installed.version === version.version) {
                change = { changed: false, application: 'applied' }
              } else if (installed.update === 'registry') {
                const update = await host.plugins.updateBundle(name, version.version, { registry: version.install.registry ?? null })
                change = update?.result
              } else {
                throw rpcError(PLUGIN_CODES.refused, 'DSH cannot replace the installed copy of ' + name + '. Remove it first.')
              }
            }
            assertChanged(change)
            const row = await host.plugins.listBundles()
              .then(after => after.map(pluginRowOf).find(candidate => candidate?.key === name) ?? null)
              .catch(() => null)
            return installReplyOf(change ?? {}, row, name)
          }
          case 'remove': {
            const bundle = (await host.plugins.listBundles()).find(candidate => candidate?.name === parsed.key)
            if (bundle === undefined) throw rpcError(PLUGIN_CODES.missing, 'No plugin on this host has that key')
            const refusal = removalRefusalOf(bundle)
            if (refusal !== undefined) throw rpcError(PLUGIN_CODES.refused, refusal)
            const change = await host.plugins.removeBundle(parsed.key)
            assertChanged(change)
            return { ...toggleReplyOf(change, null), name: parsed.key, cleared_memory_provider: false }
          }
          case 'settings':
            throw rpcError(PLUGIN_CODES.refused, 'DSH plugins have no settings form on the phone. Change their settings in DSH.')
          default:
            throw rpcError(4021, 'plugins.manage action "' + String(parsed.action) + '" is not supported')
        }
      }
      default: {
        // Features DSH lacks that the Hermes mobile app reads on every chat
        // open: an empty reply hides them, where -32601 shows an error.
        if (Object.hasOwn(EMPTY_REPLIES, method)) return EMPTY_REPLIES[method]()
        if (!unavailable.has(method)) {
          unavailable.add(method)
          logger.info?.('hermes-gateway: unsupported method ' + method + ' answered -32601')
        }
        throw rpcError(-32601, 'method not found: ' + method)
      }
    }
  }

  return { dispatch, unavailable, PROFILE_NAME }
}
