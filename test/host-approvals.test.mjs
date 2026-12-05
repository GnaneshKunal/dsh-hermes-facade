import assert from 'node:assert/strict'
import test from 'node:test'

import { createDshHost } from '../src/host.mjs'

/**
 * A host wired to a fake gateway that records every Remote call.
 * @returns {object} host and the recorded calls.
 */
function fakeHost() {
  const calls = []
  const host = createDshHost({
    ctx: {
      typertGateway: {
        async invoke(request) {
          calls.push(request)
          if (request.method === 'projections') {
            return { values: { permissions: { currentValue: 'auto' } } }
          }
          return {}
        },
      },
      connection: { createPeer: () => ({}) },
      on() { return () => {} },
    },
    logger: { warn() {} },
  })
  host.executeCommand = async () => ({ result: { kind: 'completed', text: '' } })
  return { host, calls }
}

test('Auto review switches one chat and never writes a Profile default', async () => {
  const { host, calls } = fakeHost()
  await host.setProfilePermissionPreset('auto', 'session-1')
  assert.equal(calls.filter(call => call.namespace === 'settings').length, 0, 'auto must not reach settings/mutate')
  assert.ok(calls.some(call => call.namespace === 'session' && call.method === 'projections'))

  // Without an open chat there is nothing Auto can apply to; DSH cannot store
  // it as the default, so the refusal must come before any write.
  calls.length = 0
  await assert.rejects(host.setProfilePermissionPreset('auto', undefined), /Auto review applies to one open chat/)
  assert.deepEqual(calls, [])
})

test('a configured preset still writes the durable Profile default', async () => {
  const { host, calls } = fakeHost()
  await host.setProfilePermissionPreset('workspace-write', undefined)
  const write = calls.find(call => call.namespace === 'settings' && call.method === 'mutate')
  assert.ok(write !== undefined, 'the default must be written')
  assert.deepEqual(write.args, { ns: 'permission', ops: [{ op: 'set', path: ['defaultPreset'], value: 'workspace-write' }] })
})
