/**
 * The fields Hermes always sends, for clients that require them.
 *
 * Hermes's own server serialises every field of its reply models, with null
 * (or the model's default) when it has no value. The official Hermes mobile app
 * decodes some of those fields as required, so a reply that leaves one out
 * fails with "The data couldn't be read because it is missing". Hermex and
 * Redde treat them as optional. These helpers add only the fields a reply
 * lacks, with upstream's defaults, and never change a field the facade sets.
 *
 * Sources: hermes-agent `tui_gateway/contracts/*.py`,
 * `persistence/conversation/messages.py` (`_WIRE_ROW_KEYS`),
 * `hermes_cli/web_routers/{profiles,sessions}.py`.
 *
 * @module dsh-hermes-facade/src/hermes/upstream-shapes
 */

import { join } from 'node:path'

/** Server-to-client requests the facade sends (`server_requests.py`). */
export const SERVER_REQUESTS = ['approval', 'clarify']

/**
 * Add each default the object lacks. A function default is called with the object.
 * @param {object} target object to fill in place.
 * @param {object} defaults field defaults.
 * @returns {object} the same object.
 */
function fill(target, defaults) {
  if (target === null || typeof target !== 'object') return target
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.hasOwn(target, key)) target[key] = typeof value === 'function' ? value(target) : structuredClone(value)
  }
  return target
}

/**
 * The `client.capabilities` reply (`ClientCapabilitiesResult`). `ok` stays for
 * the clients that were built against the facade's earlier reply.
 * @returns {object} reply.
 */
export function capabilitiesReply() {
  return {
    ok: true,
    server_requests: [...SERVER_REQUESTS],
    declines_not_shown: false,
    canonical_clarify_batch: false,
    client_activity: false,
    client_activity_connection: false,
    project_sessions_paging: false,
    device_bridge: false,
    device_bridge_profiles: false,
    device_bridge_connections: false,
  }
}

/**
 * Empty replies for features DSH does not have. Each is what upstream sends
 * when the feature is off or has nothing to show, so a client shows nothing
 * instead of an error.
 */
export const EMPTY_REPLIES = Object.freeze({
  'delegation.status': () => ({ active: [], paused: false, max_spawn_depth: 0, max_concurrent_children: 0 }),
  'process.list': () => ({ processes: [] }),
  'rollback.list': () => ({ enabled: false, checkpoints: [] }),
  'gateway.capabilities': () => ({ per_session_exclusive_submit: false, resumed_handshake: false }),
})

/** `ProfileRow` defaults, except `path`. */
const PROFILE_ROW = {
  is_default: false,
  model: null,
  provider: null,
  description: '',
  display_name: '',
  skill_count: 0,
  previous_names: [],
  last_session: null,
  worker_session: null,
  canonical_session: null,
  ui_meta_revisions: {},
  ui_meta: null,
  has_avatar: false,
}

/** `ProfileCanonicalSession` defaults. */
const CANONICAL_SESSION = {
  root_title: '',
  title: '',
  preview: '',
  started_at: 0,
  last_active: 0,
  message_count: 0,
  live_message_count: null,
}

/**
 * Complete a `profiles.list` reply in place. A bot's `path` is its own folder.
 * @param {object} reply `{profiles, ...}`.
 * @param {string} [botsDir] root of the bots' folders.
 * @returns {object} the same reply.
 */
export function completeProfilesList(reply, botsDir) {
  for (const row of Array.isArray(reply?.profiles) ? reply.profiles : []) {
    fill(row, { path: entry => typeof botsDir === 'string' ? join(botsDir, String(entry.name ?? '')) : '', ...PROFILE_ROW })
    if (row.display_name === null) row.display_name = ''
    if (row.canonical_session !== null && typeof row.canonical_session === 'object') fill(row.canonical_session, CANONICAL_SESSION)
  }
  return fill(reply, { bot_mode_protocol: true, install_id: '' })
}

/**
 * One `GET /api/profiles` row (`_profile_to_dict`).
 * @param {string} name profile name.
 * @param {string} path its folder.
 * @param {boolean} isDefault whether it is the main profile.
 * @returns {object} row.
 */
export function httpProfileRow(name, path, isDefault) {
  return {
    name,
    path,
    is_default: isDefault,
    model: null,
    provider: null,
    has_env: false,
    skill_count: 0,
    gateway_running: false,
    description: '',
    description_auto: false,
    display_name: '',
    bot_title: '',
    ui_meta: {},
    distribution_name: null,
    distribution_version: null,
    distribution_source: null,
    has_alias: false,
  }
}

/**
 * `StoredSessionRow` fields whose honest value is null when DSH has none.
 * The counters (`message_count`, `tool_call_count`, the token counts) and
 * `is_active` are left out: DSH does not report them, and 0 is not unknown.
 * Redde shows them ("0 messages") and hides a chat counted 0 on the Watch.
 */
const SESSION_ROW = {
  title: null,
  preview: null,
  source: null,
  model: null,
  started_at: null,
  ended_at: null,
  last_active: null,
  cwd: null,
  git_branch: null,
  git_repo_root: null,
  project_id: null,
  parent_session_id: null,
  pinned: null,
  unread: null,
  archived: null,
  actual_cost_usd: null,
  estimated_cost_usd: null,
  handoff_platform: null,
  handoff_state: null,
  _lineage_root_id: null,
  _lineage_ids: null,
  continuation_kind: null,
}

/**
 * Complete one session list row in place.
 * @param {object} row row.
 * @returns {object} the same row.
 */
export function completeSessionRow(row) {
  return fill(row, SESSION_ROW)
}

/** Transcript row defaults (`_WIRE_ROW_KEYS`), except `session_id`. */
const MESSAGE_ROW = {
  tool_call_id: null,
  tool_calls: null,
  tool_name: null,
  effect_disposition: null,
  timestamp: 0,
  token_count: null,
  finish_reason: null,
  reasoning: null,
  reasoning_content: null,
  reasoning_details: null,
  codex_reasoning_items: null,
  codex_message_items: null,
  platform_message_id: null,
  observed: 0,
  active: 1,
  compacted: 0,
  api_content: null,
  display_kind: null,
  display_metadata: null,
  message_uid: null,
  absorbed_message_uids: null,
  tool_call_uids: null,
  tool_call_uid: null,
}

/**
 * Complete a message page in place: every row's fields, and the cursor fields
 * upstream adds to the newest page.
 * @param {object} page `{session_id, messages, pagination}`.
 * @returns {object} the same page.
 */
export function completeMessagePage(page) {
  for (const row of Array.isArray(page?.messages) ? page.messages : []) {
    fill(row, { session_id: page.session_id, ...MESSAGE_ROW })
  }
  if (page?.pagination?.order === 'latest') fill(page.pagination, { has_more: false, next_cursor: null })
  return page
}

/**
 * Complete a `session.control.read` / `session.control.update` control in place.
 * @param {object} control `{goal?}`.
 * @returns {object} the same control.
 */
export function completeControl(control) {
  return fill(control, { revision: '', updated_at: 0 })
}
