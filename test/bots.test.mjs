import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createBotStore, isBotName } from '../src/hermes/bots.mjs'
import { catalogMatch, soulOf } from '../src/hermes/profiles.mjs'
import { createSessionRegistry } from '../src/hermes/sessions.mjs'

test('bot names are Hermes profile names, never the main one', () => {
  assert.equal(isBotName('pelly'), true)
  assert.equal(isBotName('my_bot-2'), true)
  assert.equal(isBotName('default'), false)
  assert.equal(isBotName('Pelly'), false)
  assert.equal(isBotName('-x'), false)
  assert.equal(isBotName(''), false)
})

test('the bot store keeps bots, ui_meta revisions and avatars across a restart, 0600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bots-'))
  try {
    const store = createBotStore({ dir })
    assert.equal(store.create({ name: 'pelly', soul: 'You are Pelly.', model: 'm1', provider: 'p1' }).ok, true)
    assert.equal(store.create({ name: 'pelly' }).ok, false)
    assert.equal(store.create({ name: 'Bad Name' }).ok, false)

    // ui_meta: checked per key against the revision the client read.
    assert.deepEqual(store.setUiMeta('pelly', { 'hermes-bots': { title: 'Pelly' } }, { 'hermes-bots': 0 }), { applied: true })
    assert.deepEqual(store.setUiMeta('pelly', { 'hermes-bots': { title: 'Stale' } }, { 'hermes-bots': 0 }), { applied: false, conflicts: { 'hermes-bots': 1 } })
    assert.equal(store.uiMetaOf('pelly').ui_meta['hermes-bots'].title, 'Pelly')
    assert.deepEqual(store.setUiMeta('default', { redde: { face: 'owl' } }), { applied: true })
    assert.equal(store.setUiMeta('nobody', { x: 1 }), undefined)

    assert.equal(store.setAvatar('pelly', 'not a data url').ok, false)
    assert.equal(store.setAvatar('pelly', 'data:image/png;base64,AAAA').ok, true)

    const again = createBotStore({ dir })
    const bot = again.get('pelly')
    assert.equal(bot.soul, 'You are Pelly.')
    assert.equal(bot.avatar, 'data:image/png;base64,AAAA')
    assert.equal(again.uiMetaOf('pelly').ui_meta_revisions['hermes-bots'], 1)
    assert.equal(again.uiMetaOf('default').ui_meta.redde.face, 'owl')
    assert.equal(statSync(join(dir, 'bots.json')).mode & 0o777, 0o600)

    assert.equal(again.update('pelly', { model: 'm2' }).provider, undefined)
    assert.equal(again.remove('pelly'), true)
    assert.equal(createBotStore({ dir }).get('pelly'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('soulOf uses the soul, else the name and description, else nothing', () => {
  assert.equal(soulOf({ name: 'a', soul: ' Be Pelly. ', description: 'x', ui_meta: {} }), 'Be Pelly.')
  assert.equal(soulOf({ name: 'a', soul: '', description: 'Plans trips.', ui_meta: { 'hermes-bots': { title: 'Trip' } } }), 'You are Trip. Plans trips.')
  assert.equal(soulOf({ name: 'a', soul: '', description: '', ui_meta: {} }), '')
  assert.equal(soulOf(undefined), '')
})

test('catalogMatch finds a model with or without its provider', () => {
  const catalog = { groups: [{ id: 'p1', models: [{ id: 'm1' }] }, { id: 'p2', models: [{ id: 'm2' }] }] }
  assert.deepEqual(catalogMatch(catalog, 'm2'), { model: 'm2', provider: 'p2' })
  assert.deepEqual(catalogMatch(catalog, 'm1', 'p1'), { model: 'm1', provider: 'p1' })
  assert.equal(catalogMatch(catalog, 'm1', 'p2'), undefined)
  assert.equal(catalogMatch({}, 'm1'), undefined)
})

test('a promoted chat is still its bot\'s: by draft id and by DSH id', async () => {
  const backend = { async call(method, path) { return path === '/api/session/new' ? { status: 200, json: { session: { session_id: 'dsh-1' } } } : { status: 200, json: { ok: true } } } }
  const registry = createSessionRegistry({ backend })
  const chat = registry.createDraft({ profile: 'pelly', hidden: true })
  const plain = registry.createDraft({})
  assert.equal(registry.unpromotedOf('pelly').length, 1)
  await registry.promote(chat.id)
  assert.equal(registry.profileOf(chat.id), 'pelly')
  assert.equal(registry.profileOf('dsh-1'), 'pelly')
  assert.equal(registry.isHidden('dsh-1'), true)
  assert.equal(registry.profileOf(plain.id), 'default')
  assert.equal(registry.profileOf('someone-else'), 'default')
  assert.equal(registry.unpromotedOf('pelly').length, 0)
})
