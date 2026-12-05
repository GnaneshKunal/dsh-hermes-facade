import assert from 'node:assert/strict'
import test from 'node:test'

import { approvalInfoOf, modeForPreset, presetForMode } from '../src/hermes/approvals.mjs'

test('presetForMode maps the three Hermex modes onto DSH presets', () => {
  assert.equal(presetForMode('manual'), 'workspace-write')
  assert.equal(presetForMode('smart'), 'auto')
  assert.equal(presetForMode('off'), 'danger-full-access')
  // Reserved and unknown names have no mapping; the caller refuses them rather
  // than guessing a weaker or stronger policy.
  assert.equal(presetForMode('custom'), undefined)
  assert.equal(presetForMode(''), undefined)
  assert.equal(presetForMode(undefined), undefined)
})

test('modeForPreset reports the app mode and keeps unmappable presets honest', () => {
  assert.equal(modeForPreset('workspace-write'), 'manual')
  assert.equal(modeForPreset('auto'), 'smart')
  assert.equal(modeForPreset('danger-full-access'), 'off')
  // A preset Hermex cannot express is displayed as custom, never as manual.
  assert.equal(modeForPreset('read-only'), 'custom')
  // An absent projection is the host's `manual` default.
  assert.equal(modeForPreset(undefined), 'manual')
  assert.equal(modeForPreset(''), 'manual')
})

test('approvalInfoOf turns a preset into the session.info approval fields', () => {
  assert.deepEqual(approvalInfoOf('workspace-write'), { yolo: false, approval_mode: 'manual' })
  assert.deepEqual(approvalInfoOf('auto'), { yolo: false, approval_mode: 'smart' })
  assert.deepEqual(approvalInfoOf('danger-full-access'), { yolo: true, approval_mode: 'off' })
  assert.deepEqual(approvalInfoOf('custom'), { yolo: false, approval_mode: 'custom' })
  assert.deepEqual(approvalInfoOf(undefined), { yolo: false, approval_mode: 'manual' })
})
