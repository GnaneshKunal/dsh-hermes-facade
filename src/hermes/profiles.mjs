/**
 * The Hermes profile calls, with bots.
 *
 * Both iOS apps treat every `profiles.list` row as a bot ("default" is the
 * main agent, shown as "Hermes"), open a bot through its one hidden "Bot
 * Chat" (found by `session.list {profile, title, include_hidden}`), and edit
 * it through `profiles.describe` / `profiles.configure` / the avatar assets.
 * The bots themselves are kept by `bots.mjs`; this module answers the calls.
 * @module hermes/profiles
 */

import { DEFAULT_PROFILE, isBotName } from './bots.mjs'
import { profileRow } from './protocol.mjs'

/** The title both apps give a bot's one chat. */
export const BOT_CHAT_TITLE = 'Bot Chat'

/** Names Hermex refuses for a new bot, and Hermes with it. */
const RESERVED_NAMES = new Set(['hermes', 'default', 'test', 'tmp', 'root', 'sudo'])

/**
 * A JSON-RPC error.
 * @param {number} code code.
 * @param {string} message message.
 * @returns {Error} error carrying the code.
 */
function rpcError(code, message) {
  const error = new Error(message)
  error.rpcCode = code
  return error
}

/**
 * A non-empty string, or undefined.
 * @param {unknown} value candidate.
 * @returns {string|undefined} string.
 */
function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Find a model in the host catalog.
 * @param {object} catalog ModelCatalog `{groups: [{id, models: [{id}]}]}`.
 * @param {string} model model id.
 * @param {string} [provider] provider id; omitted takes the first group that offers the model.
 * @returns {{model: string, provider: string}|undefined} the match.
 */
export function catalogMatch(catalog, model, provider) {
  for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
    if (provider !== undefined && group?.id !== provider) continue
    const models = Array.isArray(group?.models) ? group.models : []
    if (models.some(entry => entry?.id === model)) return { model, provider: String(group.id) }
  }
  return undefined
}

/**
 * The soul a bot's chats are given: its own, or one made from its name and
 * description when it has none (a bot Hermex made without a personality).
 * @param {object} bot stored bot.
 * @returns {string} system-prompt text, empty for none.
 */
export function soulOf(bot) {
  if (bot === undefined) return ''
  const own = text(bot.soul)
  if (own !== undefined) return own
  const title = text(bot.ui_meta?.['hermes-bots']?.title) ?? bot.name
  const description = text(bot.description)
  return description === undefined ? '' : 'You are ' + title + '. ' + description
}

/**
 * Create the profile call handlers.
 * @param {object} options options.
 * @param {object} options.bots bot store.
 * @param {object} options.sessions session registry.
 * @param {object} [options.host] DSH host (models, setDefaultModel).
 * @param {() => Promise<object[]>} options.listSessions every DSH session row, archived included.
 * @returns {object} handlers.
 */
export function createProfileMethods({ bots, sessions, host, listSessions }) {
  /**
   * The model catalog, or an empty one.
   * @returns {Promise<object>} catalog.
   */
  async function catalog() {
    if (typeof host?.models !== 'function') return { groups: [] }
    return await host.models().catch(() => ({ groups: [] }))
  }

  /**
   * Each profile's Bot Chat, as list rows carry it (`canonical_session`).
   * @returns {Promise<Map<string, object>>} profile -> canonical session.
   */
  async function canonicalSessions() {
    const found = new Map()
    /**
     * Keep the newest chat per profile.
     * @param {string} profile profile name.
     * @param {object} chat canonical session.
     * @returns {void}
     */
    const offer = (profile, chat) => {
      const previous = found.get(profile)
      if (previous === undefined || chat.last_active > previous.last_active) found.set(profile, chat)
    }
    for (const row of await listSessions().catch(() => [])) {
      const id = String(row?.session_id ?? row?.sessionId ?? '')
      if (id.length === 0 || row?.archived === true || row?.title !== BOT_CHAT_TITLE) continue
      offer(sessions.profileOf(id), {
        id,
        resolved_id: id,
        last_active: Number(row.last_message_at ?? row.updated_at ?? row.created_at ?? 0),
        ...(typeof row.preview === 'string' && row.preview.length > 0 ? { preview: row.preview } : {}),
        ...(Number.isSafeInteger(row.message_count) ? { live_message_count: row.message_count } : {}),
      })
    }
    for (const profile of [DEFAULT_PROFILE, ...bots.list().map(bot => bot.name)]) {
      for (const draft of sessions.unpromotedOf(profile)) {
        if (draft.title !== BOT_CHAT_TITLE) continue
        offer(profile, { id: draft.id, resolved_id: draft.id, last_active: draft.createdAt, live_message_count: 0 })
      }
    }
    return found
  }

  /**
   * The main profile's row.
   * @returns {object} row.
   */
  function mainRow() {
    return { ...profileRow(), description: '', ...bots.uiMetaOf(DEFAULT_PROFILE) }
  }

  /**
   * A bot's row.
   * @param {object} bot stored bot.
   * @returns {object} row.
   */
  function botRow(bot) {
    const meta = bots.uiMetaOf(bot.name)
    return {
      name: bot.name,
      display_name: text(meta.ui_meta['hermes-bots']?.title) ?? null,
      description: bot.description,
      is_default: false,
      is_active: false,
      home: bot.name,
      ...(bot.model !== undefined ? { model: bot.model } : {}),
      ...(bot.provider !== undefined ? { provider: bot.provider } : {}),
      has_avatar: typeof bot.avatar === 'string',
      avatar: null,
      created_at: bot.created_at,
      session_count: null,
      gateway_running: false,
      previous_names: [],
      ...meta,
    }
  }

  /**
   * The bot a call names; throws 4001 when there is none.
   * @param {unknown} name requested name.
   * @returns {object} bot.
   */
  function botNamed(name) {
    const bot = bots.get(String(name ?? ''))
    if (bot === undefined) throw rpcError(4001, 'There is no profile named "' + String(name ?? '') + '"')
    return bot
  }

  /**
   * Apply a `ui_meta` write and report it the way both apps read it.
   * @param {string} name profile.
   * @param {object} params call params.
   * @param {object} applied the reply's applied map, filled in place.
   * @returns {void}
   */
  function applyUiMeta(name, params, applied) {
    const meta = params.ui_meta
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
      applied.ui_meta = false
      return
    }
    const outcome = bots.setUiMeta(name, meta, params.ui_meta_expected_revisions)
    if (outcome === undefined) {
      applied.ui_meta = false
    } else if (outcome.applied) {
      applied.ui_meta = true
      applied.ui_meta_revisions = bots.uiMetaOf(name).ui_meta_revisions
    } else {
      applied.ui_meta = false
      applied.ui_meta_conflicts = outcome.conflicts
    }
  }

  return {
    /**
     * profiles.list: the main profile, then every bot.
     * @param {object} params `{include_sessions}`.
     * @returns {Promise<object>} reply.
     */
    async list(params) {
      const rows = [mainRow(), ...bots.list().map(botRow)]
      if (params?.include_sessions !== false) {
        const chats = await canonicalSessions()
        for (const row of rows) {
          const chat = chats.get(row.name)
          if (chat !== undefined) row.canonical_session = chat
        }
      }
      return { profiles: rows, active: DEFAULT_PROFILE, current: DEFAULT_PROFILE }
    },

    /**
     * profiles.describe for a bot (the main profile stays with the caller).
     * @param {string} name bot name.
     * @returns {object} reply.
     */
    describe(name) {
      const bot = botNamed(name)
      return {
        ...botRow(bot),
        soul: bot.soul,
        ...(bot.model !== undefined ? { model: { default: bot.model, ...(bot.provider !== undefined ? { provider: bot.provider } : {}) } } : {}),
        skills: [],
        toolsets: [],
        toolsets_pinned: false,
        mcp_servers: [],
      }
    },

    /**
     * profiles.create: a new bot. Copying the main profile (`clone_from`,
     * `share_auth`) needs nothing here: every bot runs on this host's providers.
     * @param {object} params call params.
     * @returns {Promise<object>} reply.
     */
    async create(params) {
      const name = String(params?.name ?? '').trim()
      if (RESERVED_NAMES.has(name) || !isBotName(name)) {
        throw rpcError(4062, 'A bot name is lowercase letters, digits, "_" and "-", and not one of ' + [...RESERVED_NAMES].join(', ') + '.')
      }
      if (bots.get(name) !== undefined) throw rpcError(4062, 'A bot named ' + name + ' exists already.')
      let chosen
      const model = text(params.model)
      if (model !== undefined) chosen = catalogMatch(await catalog(), model, text(params.provider))
      const outcome = bots.create({
        name,
        description: typeof params.description === 'string' ? params.description : '',
        soul: typeof params.soul === 'string' ? params.soul : '',
        model: chosen?.model,
        provider: chosen?.provider,
      })
      if (!outcome.ok) throw rpcError(4062, outcome.reason)
      // No model asked for: the bot runs on the host's default, which Hermex
      // reads as inherited rather than "No model is set".
      return {
        ok: true,
        name,
        model_set: chosen !== undefined,
        mirrored: { model_inherited: model === undefined },
        profile: botRow(outcome.bot),
      }
    },

    /**
     * profiles.configure for a bot.
     * @param {object} params call params.
     * @returns {Promise<object>} reply.
     */
    async configure(params) {
      const bot = botNamed(params.name)
      const applied = {}
      const patch = {}
      if (params.soul !== undefined) {
        if (typeof params.soul === 'string') { patch.soul = params.soul; applied.soul = true } else applied.soul = false
      }
      if (params.description !== undefined) {
        if (typeof params.description === 'string') { patch.description = params.description; applied.description = true } else applied.description = false
      }
      const model = text(params.model)
      if (model !== undefined) {
        const chosen = catalogMatch(await catalog(), model, text(params.provider))
        if (chosen === undefined) {
          applied.model = false
        } else {
          patch.model = chosen.model
          patch.provider = chosen.provider
          applied.model = true
        }
      }
      if (Object.keys(patch).length > 0) bots.update(bot.name, patch)
      if (params.ui_meta !== undefined) applyUiMeta(bot.name, params, applied)
      // DSH gives every chat the host's tools, skills and MCP servers.
      if (params.enabled_toolsets !== undefined) applied.toolsets = false
      if (params.disabled_skills !== undefined) applied.skills = false
      if (params.enabled_mcp_servers !== undefined) applied.mcp_servers = false
      return { ok: true, name: bot.name, applied }
    },

    /**
     * The main profile's `ui_meta` (Redde's bot messaging switch and face).
     * @param {object} params call params.
     * @param {object} applied the reply's applied map, filled in place.
     * @returns {void}
     */
    configureMainMeta(params, applied) {
      applyUiMeta(DEFAULT_PROFILE, params, applied)
    },

    /**
     * profiles.get_asset.
     * @param {object} params `{name, asset}`.
     * @returns {object} reply.
     */
    getAsset(params) {
      const bot = bots.get(String(params?.name ?? ''))
      if (params?.asset !== 'avatar' || typeof bot?.avatar !== 'string') return { found: false, asset: String(params?.asset ?? '') }
      return { found: true, asset: 'avatar', name: bot.name, data: bot.avatar }
    },

    /**
     * profiles.set_asset.
     * @param {object} params `{name, asset, data}` or `{name, asset, clear: true}`.
     * @returns {object} reply.
     */
    setAsset(params) {
      if (params?.asset !== 'avatar') throw rpcError(-32602, 'Only the avatar asset is kept')
      if (String(params?.name ?? '') === DEFAULT_PROFILE) throw rpcError(-32000, 'The main agent has no picture on this host')
      const bot = botNamed(params.name)
      const outcome = bots.setAvatar(bot.name, params.clear === true ? null : params.data)
      if (!outcome.ok) throw rpcError(-32602, outcome.reason)
      return { ok: true, asset: 'avatar', name: bot.name }
    },

    /**
     * Whether a profile exists: the main one or a bot.
     * @param {string} name profile name.
     * @returns {boolean} exists.
     */
    has(name) {
      return bots.has(name)
    },
  }
}
