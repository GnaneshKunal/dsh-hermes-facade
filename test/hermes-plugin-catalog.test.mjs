/**
 * Discover on the Hermes listener: the catalog read from DSH's plugin indexes,
 * and installing and removing plugins from it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createMethods } from '../src/hermes/methods.mjs'
import { catalogOf, catalogRowOf, FEATURED, installSpecOf } from '../src/hermes/plugin-catalog.mjs'

/** Rows the catalog carries even when no index lists them. */
const FEATURED_NAMES = FEATURED.map(featured => featured.name)

/** One index entry, newest version first; `broken` versions do not run on this DSH. */
function entry(name, versions, { broken = [], ...rest } = {}) {
  return {
    name,
    metadata: { keywords: [], labels: [] },
    versions: versions.map(version => ({
      version,
      source: { type: 'npm' },
      install: { spec: name + '@' + version, registry: 'https://registry.example/' },
      compatibility: { compatible: !broken.includes(version) },
    })),
    defaultVersion: versions.find(version => !broken.includes(version)),
    ...rest,
  }
}

const installedBundle = (name, version, rest = {}) => ({
  name, version, availability: 'profile', installed: true, enabled: true, removable: true, update: 'registry', ...rest,
})

/**
 * A host whose indexes answer two entries a page.
 * @param {Record<string, object[]|Error>} indexes entries by index URL.
 * @param {object[]} [bundles] installed bundles.
 */
function hostOf(indexes, bundles = []) {
  const calls = []
  const result = { changed: true, application: 'applied' }
  const host = {
    calls,
    bundles,
    plugins: {
      available: async () => true,
      listBundles: async () => structuredClone(host.bundles),
      marketIndexes: async () => Object.keys(indexes).map(url => ({ url })),
      async marketSearch(url, { text = '', offset }) {
        if (indexes[url] instanceof Error) throw indexes[url]
        const found = indexes[url].filter(row => row.name.includes(text))
        return { entries: found.slice(offset, offset + 2), fetchedAt: 1, nextOffset: offset + 2 < found.length ? offset + 2 : null }
      },
      async installBundle(spec, options) {
        calls.push(['install', spec, options])
        if (host.change !== undefined) return host.change
        const name = options.expected?.name ?? 'dsh-from-repo'
        host.bundles.push(installedBundle(name, options.expected?.version ?? '0.1.0', { enabled: options.enabled }))
        return { ...result, bundle: name, enabled: options.enabled }
      },
      async updateBundle(name, version, options) {
        calls.push(['update', name, version, options])
        host.bundles.find(bundle => bundle.name === name).version = version
        return { result }
      },
      async removeBundle(name) {
        calls.push(['remove', name])
        host.bundles = host.bundles.filter(bundle => bundle.name !== name)
        return result
      },
    },
  }
  const { dispatch } = createMethods({ host, sessions: {}, runner: {}, hub: {}, requests: {}, backend: {} })
  host.manage = params => dispatch('plugins.manage', { profile: 'default', ...params })
  return host
}

test('the catalog carries every page of every index, once per name', async () => {
  const host = hostOf({
    a: [entry('one', ['1.0.0']), entry('two', ['1.0.0']), entry('three', ['1.0.0'])],
    down: new Error('unreachable'),
    b: [entry('three', ['9.0.0']), entry('four', ['1.0.0'])],
  })
  const { entries, removed } = await catalogOf(host.plugins)
  assert.deepEqual(entries.map(row => row.name + '@' + row.version),
    ['one@1.0.0', 'two@1.0.0', 'three@1.0.0', 'four@1.0.0', ...FEATURED_NAMES.map(name => name + '@')])
  assert.deepEqual(removed, [])
})

test('the catalog holds only the featured rows without indexes and fails when none can be read', async () => {
  assert.deepEqual((await catalogOf(hostOf({}).plugins)).entries.map(row => row.name), FEATURED_NAMES)
  await assert.rejects(catalogOf(hostOf({ down: new Error('unreachable') }).plugins), /unreachable/)
})

test('a row offers the version this DSH can run, and nothing when there is none', () => {
  const row = catalogRowOf(entry('x', ['2.0.0', '1.0.0'], {
    broken: ['2.0.0'], title: { en: 'Ex' }, description: { en: 'a\nb' }, author: 'me', repository: { url: 'https://github.com/me/x' },
  }))
  assert.equal(row.sha, '1.0.0')
  assert.equal(row.title, 'Ex')
  assert.equal(row.description, 'a b')
  assert.equal(row.repo, 'https://github.com/me/x')
  // Hermex reads this as a Hermes release; a DSH range there would block installs.
  assert.equal(row.requires_hermes, '')
  assert.equal(catalogRowOf(entry('x', ['2.0.0'], { broken: ['2.0.0'] })), null)
})

test('a catalog install pins the version and makes DSH check what arrives', async () => {
  const host = hostOf({ a: [entry('demo-more', ['1.0.0']), entry('demo-x', ['1.0.0']), entry('demo', ['2.0.0', '1.0.0'])] })
  const reply = await host.manage({ action: 'install', catalog_name: 'demo', ref: '1.0.0', enable: true })
  assert.deepEqual(host.calls, [['install', 'demo@1.0.0', {
    enabled: true, expected: { name: 'demo', version: '1.0.0' }, registry: 'https://registry.example/',
  }]])
  assert.equal(reply.ok, true)
  assert.equal(reply.plugin_name, 'demo')
  assert.equal(reply.enabled, true)
  assert.equal(reply.plugin.version, '1.0.0')
  assert.deepEqual(reply.missing_env, [])
})

test('an installed plugin is replaced only when asked', async () => {
  const host = hostOf({ a: [entry('demo', ['2.0.0', '1.0.0'])] }, [installedBundle('demo', '1.0.0')])
  // Hermex offers Replace on these words.
  await assert.rejects(host.manage({ action: 'install', catalog_name: 'demo' }), { rpcCode: 5026, message: /already exists/ })
  assert.equal((await host.manage({ action: 'install', catalog_name: 'demo', ref: '1.0.0', force: true })).unchanged, true)
  assert.deepEqual(host.calls, [])
  const reply = await host.manage({ action: 'install', catalog_name: 'demo', force: true })
  assert.deepEqual(host.calls, [['update', 'demo', '2.0.0', { registry: 'https://registry.example/' }]])
  assert.equal(reply.plugin.version, '2.0.0')

  const git = hostOf({ a: [entry('demo', ['2.0.0'])] }, [installedBundle('demo', '1.0.0', { update: 'git' })])
  await assert.rejects(git.manage({ action: 'install', catalog_name: 'demo', force: true }), { rpcCode: 5026, message: /Remove it first/ })
  assert.deepEqual(git.calls, [])
})

test('what is not in an index, or does not run here, is never installed', async () => {
  const host = hostOf({ a: [entry('demo', ['2.0.0', '1.0.0'], { broken: ['2.0.0'] })] })
  await assert.rejects(host.manage({ action: 'install', catalog_name: 'dem' }), { rpcCode: 4020 })
  await assert.rejects(host.manage({ action: 'install', catalog_name: 'demo', ref: '3.0.0' }), { rpcCode: 5026, message: /no longer/ })
  await assert.rejects(host.manage({ action: 'install', catalog_name: 'demo', ref: '2.0.0' }), { rpcCode: 5026, message: /does not run/ })
  assert.deepEqual(host.calls, [])
})

test('a failed install says why, and never approves install scripts', async () => {
  const host = hostOf({ a: [entry('demo', ['1.0.0'])] })
  const refusal = async change => {
    host.change = { changed: false, application: 'failed', ...change }
    return host.manage({ action: 'install', catalog_name: 'demo' }).then(() => assert.fail('installed'), error => error.message)
  }
  assert.match(await refusal({ packageResult: { kind: 'build-blocked' }, pendingBuilds: ['esbuild'] }), /esbuild wants to run install scripts/)
  // Left waiting by an earlier install, so not why this one failed.
  assert.equal(await refusal({ packageResult: { kind: 'network' }, pendingBuilds: ['esbuild'], error: { code: 'operation-error', diagnostic: 'offline' } }), 'offline')
  assert.match(await refusal({ error: { code: 'unexpected-package' } }), /undid the install/)
  assert.ok(host.calls.every(([, , options]) => !('approvedBuilds' in options)))
})

test('the repository field takes GitHub repositories and scoped packages only', async () => {
  for (const [typed, spec] of [
    ['acme/dsh-x', 'github:acme/dsh-x'],
    ['https://github.com/acme/dsh-x.git', 'github:acme/dsh-x'],
    ['https://github.com/acme/dsh.x/', 'github:acme/dsh.x'],
    ['acme/dsh-x#v1.2', 'github:acme/dsh-x#v1.2'],
    [' @acme/dsh-x@1.0.0 ', '@acme/dsh-x@1.0.0'],
  ]) assert.equal(installSpecOf(typed), spec)
  for (const typed of [
    '--config.x=1/y', '-g/x', 'file:/etc', '/etc/passwd', '../x', 'a/..', 'link:../x', 'https://evil.example/x.tgz',
    'git@github.com:a/b', 'a/b/c', '@acme/x@npm:other/y', 'a/b --global', 'https://u:p@github.com/a/b',
  ]) assert.throws(() => installSpecOf(typed), { rpcCode: 5026 }, typed)

  const host = hostOf({})
  const reply = await host.manage({ action: 'install', identifier: 'acme/dsh-x', enable: false })
  assert.deepEqual(host.calls, [['install', 'github:acme/dsh-x', { enabled: false }]])
  assert.equal(reply.plugin_name, 'dsh-from-repo')
  assert.equal(reply.enabled, false)
})

test('remove uninstalls the user\'s own plugins, never this one or what DSH ships', async () => {
  const host = hostOf({}, [
    installedBundle('demo', '1.0.0'), installedBundle('dsh-hermes-facade', '0.3.0'),
    installedBundle('shipped', '1.0.0', { availability: 'installation', removable: false }),
  ])
  await assert.rejects(host.manage({ action: 'remove', name: 'dsh-hermes-facade' }), { rpcCode: 5026, message: /connects the phone/ })
  await assert.rejects(host.manage({ action: 'remove', name: 'shipped' }), { rpcCode: 5026 })
  await assert.rejects(host.manage({ action: 'remove', name: 'gone' }), { rpcCode: 4020 })
  assert.deepEqual(host.calls, [])
  assert.equal((await host.manage({ action: 'remove', name: 'demo' })).ok, true)
  assert.deepEqual(host.calls, [['remove', 'demo']])
})

test('dsh-openrouter-plus is in Discover, and an index entry of that name wins', async () => {
  const featured = (await catalogOf(hostOf({ a: [entry('one', ['1.0.0'])] }).plugins)).entries
    .find(row => row.name === 'dsh-openrouter-plus')
  assert.equal(featured.repo, 'https://github.com/GnaneshKunal/dsh-openrouter-plus')
  assert.match(featured.description, /Fast/)
  const indexed = (await catalogOf(hostOf({ a: [entry('dsh-openrouter-plus', ['0.10.1'])] }).plugins)).entries
  assert.deepEqual(indexed.map(row => row.name + '@' + row.version), ['dsh-openrouter-plus@0.10.1'])
})

test('a featured plugin no index lists installs from its repository, once', async () => {
  const host = hostOf({ a: [entry('one', ['1.0.0'])] })
  await host.manage({ action: 'install', catalog_name: 'dsh-openrouter-plus', enable: true })
  assert.deepEqual(host.calls, [['install', 'github:GnaneshKunal/dsh-openrouter-plus', { enabled: true }]])
  host.bundles.push({ name: 'dsh-openrouter-plus', version: '0.10.1', availability: 'profile', enabled: true })
  await assert.rejects(host.manage({ action: 'install', catalog_name: 'dsh-openrouter-plus' }), /already exists/)
})
