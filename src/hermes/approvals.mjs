/**
 * Hermex's approval vocabulary over DSH's permission presets.
 *
 * Hermex has three modes (manual, smart, off) and a YOLO switch; DSH has one
 * named permission preset per session. Everything that reports or changes a
 * chat's mode goes through this mapping, and an unreadable preset is its own
 * answer: it is never reported as Manual or as YOLO off.
 *
 * @module dsh-hermes-facade/src/hermes/approvals
 */

/** DSH's preset that asks before wider access. */
export const ASK_PRESET = 'workspace-write'

/** DSH's preset that never asks. */
export const FULL_ACCESS_PRESET = 'danger-full-access'

/** DSH's Auto review, present only while that integration is loaded. */
export const AUTO_PRESET = 'auto'

/** Hermex mode -> DSH preset. */
const PRESETS = new Map([['manual', ASK_PRESET], ['smart', AUTO_PRESET], ['off', FULL_ACCESS_PRESET]])

/**
 * The DSH preset a Hermex mode selects.
 * @param {string} mode manual|smart|off.
 * @returns {string|undefined} preset, undefined for an unknown mode.
 */
export function presetForMode(mode) {
  return PRESETS.get(mode)
}

/**
 * The `session.info` approval fields for a preset.
 *
 * Full access reports `approval_mode: "yolo"`, not `"off"`: Hermex takes `off`
 * to mean the host itself approves everything and locks the YOLO switch on
 * (`HermesChatRequests.swift` `mayTurnOffApprovalBypass`), while here the chat
 * can always be switched back. Hermex shows "YOLO" for it either way. Hermex
 * prints a mode it does not know capitalized, so `custom` reads "Custom".
 *
 * An unreadable preset reports `unknown` and no `yolo`: the client keeps its
 * YOLO switch as it was, so Full access it already showed is not cleared.
 *
 * @param {string|undefined} preset DSH preset, undefined when it could not be read.
 * @returns {{yolo?: boolean, approval_mode: string}} fields.
 */
export function approvalInfoOf(preset) {
  if (typeof preset !== 'string' || preset.length === 0) return { approval_mode: 'unknown' }
  if (preset === FULL_ACCESS_PRESET) return { yolo: true, approval_mode: 'yolo' }
  const mode = preset === ASK_PRESET ? 'manual' : preset === AUTO_PRESET ? 'smart' : 'custom'
  return { yolo: false, approval_mode: mode }
}

/**
 * The info without its approval fields.
 *
 * A turn's closing `session.info` repeats what was read when it started. The
 * mode may have been switched since, and the client leaves absent fields as
 * they are, so the closing frame must not carry the old one.
 * @param {object} info info fields.
 * @returns {object} copy without `yolo` and `approval_mode`.
 */
export function withoutApprovals(info) {
  const { yolo, approval_mode: mode, ...rest } = info
  return rest
}

/**
 * Read a session's preset for display, where a failed read means unknown.
 * @param {object|undefined} host host adapter.
 * @param {string} sessionId DSH session id.
 * @returns {Promise<string|undefined>} preset, undefined when unknown.
 */
export async function readPreset(host, sessionId) {
  try { return await host?.sessionPermission?.(sessionId) } catch { return undefined }
}
