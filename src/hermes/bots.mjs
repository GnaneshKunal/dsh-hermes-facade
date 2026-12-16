/**
 * Bots: Hermes profiles other than "default", kept by the facade.
 *
 * Redde and Hermex make a bot as a Hermes profile: a name, a personality
 * ("soul"), a description, a model, an avatar, and app settings under
 * `ui_meta` (revision-checked per key). DeepSeek Harness has one profile, so
 * the facade keeps the bots itself, in `<state dir>/bots.json` (0600), and
 * gives each bot's chats its soul through a DSH system-prompt section the host
 * registers (see `host.promptSection`). A bot's chat is an ordinary DSH
 * session whose gateway draft names the bot.
 *
 * The main profile ("default") is not a bot, but its `ui_meta` lives here too:
 * Redde writes it to turn bot messaging on and to give the main agent a face.
 * @module hermes/bots
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The main profile's name. */
export const DEFAULT_PROFILE = 'default'

/** Hermes profile names: lowercase, digits, `_` and `-`, starting with a letter or digit. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

/** Largest avatar data URL kept, in characters (a phone sends a small JPEG). */
export const MAX_AVATAR_CHARS = 3 * 1024 * 1024

/** Longest soul or description kept, in characters. */
const MAX_TEXT_CHARS = 64 * 1024

/**
 * Whether a string is a name a new bot may take.
 * @param {unknown} name candidate.
 * @returns {boolean} valid.
 */
export function isBotName(name) {
  return typeof name === 'string' && NAME_PATTERN.test(name) && name !== DEFAULT_PROFILE
}

/**
 * Read the persisted store; a missing or unreadable file is an empty one.
 * @param {string|undefined} dir state directory.
 * @returns {{bots: object[], main: object}} state.
 */
function load(dir) {
  const empty = { bots: [], main: { ui_meta: {}, ui_meta_revisions: {} } }
  if (typeof dir !== 'string' || dir.length === 0) return empty
  const file = join(dir, 'bots.json')
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const bots = Array.isArray(parsed?.bots) ? parsed.bots.filter(bot => isBotName(bot?.name)) : []
    const main = parsed?.main !== null && typeof parsed?.main === 'object' ? parsed.main : empty.main
    return {
      bots: bots.map(normalize),
      main: { ui_meta: objectOr(main.ui_meta), ui_meta_revisions: objectOr(main.ui_meta_revisions) },
    }
  } catch {
    return empty
  }
}

/**
 * A plain object, or an empty one.
 * @param {unknown} value candidate.
 * @returns {object} object.
 */
function objectOr(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/**
 * One stored bot with every field present.
 * @param {object} bot stored bot.
 * @returns {object} bot.
 */
function normalize(bot) {
  return {
    name: bot.name,
    description: typeof bot.description === 'string' ? bot.description : '',
    soul: typeof bot.soul === 'string' ? bot.soul : '',
    ...(typeof bot.model === 'string' && bot.model.length > 0 ? { model: bot.model } : {}),
    ...(typeof bot.provider === 'string' && bot.provider.length > 0 ? { provider: bot.provider } : {}),
    ...(typeof bot.avatar === 'string' && bot.avatar.length > 0 ? { avatar: bot.avatar } : {}),
    ui_meta: objectOr(bot.ui_meta),
    ui_meta_revisions: objectOr(bot.ui_meta_revisions),
    created_at: Number.isFinite(bot.created_at) ? bot.created_at : Math.floor(Date.now() / 1000),
  }
}

/**
 * Create the bot store.
 * @param {object} options options.
 * @param {string} [options.dir] state directory; omitted keeps bots in memory only.
 * @returns {object} store.
 */
export function createBotStore({ dir } = {}) {
  const state = load(dir)
  /** name -> bot */
  const bots = new Map(state.bots.map(bot => [bot.name, bot]))
  const main = state.main

  /**
   * Write the store through, atomically (temp file + rename), 0600.
   * @returns {void}
   */
  function save() {
    if (typeof dir !== 'string' || dir.length === 0) return
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, 'bots.json')
    const temp = file + '.tmp'
    writeFileSync(temp, JSON.stringify({ version: 1, bots: [...bots.values()], main }, null, 2), { mode: 0o600 })
    renameSync(temp, file)
  }

  /**
   * The record that holds a profile's ui_meta: a bot, or the main profile.
   * @param {string} name profile name.
   * @returns {object|undefined} record.
   */
  function metaHolder(name) {
    return name === DEFAULT_PROFILE ? main : bots.get(name)
  }

  return {
    /** @returns {object[]} every bot, oldest first. */
    list() {
      return [...bots.values()].sort((left, right) => left.created_at - right.created_at)
    },

    /**
     * @param {string} name bot name.
     * @returns {object|undefined} the bot.
     */
    get(name) {
      return bots.get(String(name))
    },

    /**
     * Whether a profile exists: the main one or a bot.
     * @param {string} name profile name.
     * @returns {boolean} exists.
     */
    has(name) {
      return name === DEFAULT_PROFILE || bots.has(String(name))
    },

    /**
     * Add a bot.
     * @param {object} input fields.
     * @param {string} input.name handle.
     * @param {string} [input.description] description.
     * @param {string} [input.soul] personality.
     * @param {string} [input.model] model id, already checked.
     * @param {string} [input.provider] provider id.
     * @returns {{ok: true, bot: object}|{ok: false, reason: string}} outcome.
     */
    create({ name, description, soul, model, provider }) {
      if (!isBotName(name)) return { ok: false, reason: 'A bot name is lowercase letters, digits, "_" and "-" (not "default").' }
      if (bots.has(name)) return { ok: false, reason: 'A bot named ' + name + ' exists already.' }
      const bot = normalize({
        name,
        description: String(description ?? '').slice(0, MAX_TEXT_CHARS),
        soul: String(soul ?? '').slice(0, MAX_TEXT_CHARS),
        model,
        provider,
        created_at: Math.floor(Date.now() / 1000),
      })
      bots.set(name, bot)
      save()
      return { ok: true, bot }
    },

    /**
     * Change a bot's soul, description or model; fields left undefined stay.
     * @param {string} name bot name.
     * @param {object} patch fields.
     * @returns {object|undefined} the bot, or undefined when there is none.
     */
    update(name, patch) {
      const bot = bots.get(String(name))
      if (bot === undefined) return undefined
      if (typeof patch.soul === 'string') bot.soul = patch.soul.slice(0, MAX_TEXT_CHARS)
      if (typeof patch.description === 'string') bot.description = patch.description.slice(0, MAX_TEXT_CHARS)
      if (typeof patch.model === 'string' && patch.model.length > 0) {
        bot.model = patch.model
        if (typeof patch.provider === 'string' && patch.provider.length > 0) bot.provider = patch.provider
        else delete bot.provider
      }
      save()
      return bot
    },

    /**
     * Write ui_meta keys, each checked against the revision the client read.
     * A key whose revision moved is not written and is named in `conflicts`
     * with the current revision; a null value removes the key.
     * @param {string} name profile name (a bot or "default").
     * @param {object} meta key -> value.
     * @param {object} [expected] key -> revision the client read.
     * @returns {{applied: boolean, conflicts?: object}|undefined} outcome, or undefined for no such profile.
     */
    setUiMeta(name, meta, expected = {}) {
      const holder = metaHolder(String(name))
      if (holder === undefined) return undefined
      const conflicts = {}
      for (const key of Object.keys(meta)) {
        const current = Number.isSafeInteger(holder.ui_meta_revisions[key]) ? holder.ui_meta_revisions[key] : 0
        if (expected !== null && typeof expected === 'object' && expected[key] !== undefined && Number(expected[key]) !== current) {
          conflicts[key] = current
        }
      }
      if (Object.keys(conflicts).length > 0) return { applied: false, conflicts }
      for (const [key, value] of Object.entries(meta)) {
        if (value === null) delete holder.ui_meta[key]
        else holder.ui_meta[key] = value
        holder.ui_meta_revisions[key] = (Number.isSafeInteger(holder.ui_meta_revisions[key]) ? holder.ui_meta_revisions[key] : 0) + 1
      }
      save()
      return { applied: true }
    },

    /**
     * A profile's ui_meta and its revisions.
     * @param {string} name profile name.
     * @returns {{ui_meta: object, ui_meta_revisions: object}} meta (empty for an unknown name).
     */
    uiMetaOf(name) {
      const holder = metaHolder(String(name))
      return { ui_meta: holder?.ui_meta ?? {}, ui_meta_revisions: holder?.ui_meta_revisions ?? {} }
    },

    /**
     * Set or clear a bot's avatar.
     * @param {string} name bot name.
     * @param {string|null} dataUrl `data:image/...;base64,...`, or null to clear.
     * @returns {{ok: true}|{ok: false, reason: string}} outcome.
     */
    setAvatar(name, dataUrl) {
      const bot = bots.get(String(name))
      if (bot === undefined) return { ok: false, reason: 'There is no bot named ' + name + '.' }
      if (dataUrl === null) {
        delete bot.avatar
      } else {
        if (typeof dataUrl !== 'string' || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
          return { ok: false, reason: 'An avatar is a base64 image data URL.' }
        }
        if (dataUrl.length > MAX_AVATAR_CHARS) return { ok: false, reason: 'That picture is too large.' }
        bot.avatar = dataUrl
      }
      save()
      return { ok: true }
    },

    /**
     * Remove a bot. Its chats stay in DeepSeek Harness, no longer a bot's.
     * @param {string} name bot name.
     * @returns {boolean} whether there was one.
     */
    remove(name) {
      const removed = bots.delete(String(name))
      if (removed) save()
      return removed
    },
  }
}
