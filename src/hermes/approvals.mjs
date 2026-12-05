/**
 * The approval vocabulary bridge between Hermex and DeepSeek Harness.
 *
 * Hermex speaks three profile-wide modes (manual, smart, off) plus a
 * per-chat YOLO switch. DSH has no such config: it exposes permission
 * presets that bundle a sandbox mode with an approval policy. The mapping
 * below is the whole translation; every other module reads it from here so
 * the wire, the session info and the config write cannot drift apart.
 *
 * @module dsh-hermes-facade/src/hermes/approvals
 */

/** Hermex profile approval mode -> DSH permission preset. */
const PRESET_BY_MODE = Object.freeze({
  manual: 'workspace-write',
  smart: 'auto',
  off: 'danger-full-access',
})

/** DSH permission preset -> Hermex profile approval mode. */
const MODE_BY_PRESET = Object.freeze({
  'workspace-write': 'manual',
  auto: 'smart',
  'danger-full-access': 'off',
})

/**
 * Resolve a Hermex approval mode to the DSH preset that implements it.
 * @param {string} mode manual|smart|off.
 * @returns {string|undefined} preset, undefined for an unknown mode.
 */
export function presetForMode(mode) {
  return PRESET_BY_MODE[mode]
}

/**
 * Resolve a DSH preset to the Hermex mode the app should display.
 *
 * A preset Hermex cannot express (`read-only`, `custom`, or a future one)
 * reports `custom`: the app then shows no selected mode rather than claiming
 * a behaviour the host is not running.
 * @param {string|undefined} preset DSH permission preset.
 * @returns {string} manual|smart|off|custom.
 */
export function modeForPreset(preset) {
  if (preset === undefined || preset === null || preset === '') return 'manual'
  return MODE_BY_PRESET[preset] ?? 'custom'
}

/**
 * The `session.info` fields Hermex restores its Approvals screen from.
 * @param {string|undefined} preset DSH permission preset.
 * @returns {{yolo: boolean, approval_mode: string}} approval state.
 */
export function approvalInfoOf(preset) {
  return {
    yolo: preset === 'danger-full-access',
    approval_mode: modeForPreset(preset),
  }
}
