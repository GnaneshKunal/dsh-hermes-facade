/**
 * Hermex's Discover tab over DSH's plugin indexes.
 *
 * DSH's `pluginMarket` service reads the index URLs the user configured on the
 * host (Plugins -> Discover) and says for every entry which version this DSH
 * can run and how to install it. This module renames that to the catalog shape
 * Hermex decodes (`HermesPluginCatalog.swift`), and turns an install request
 * back into an exact package and version.
 *
 * The catalog is sent whole: Hermex has no paging here and searches what it
 * was sent, so an entry left out could never be found.
 *
 * @module dsh-hermes-facade/src/hermes/plugin-catalog
 */

import { OPENROUTER_PLUS, OPENROUTER_PLUS_REPO } from './fast.mjs'
import { PLUGIN_CODES, pluginError } from './plugins.mjs'

/**
 * Plugins the phone's own controls depend on, offered in Discover even when no
 * configured index lists them: the Fast switch only works with
 * dsh-openrouter-plus, so the place that says so must be able to install it.
 * An index entry of the same name wins, with its pinned version.
 */
export const FEATURED = Object.freeze([
  Object.freeze({
    name: OPENROUTER_PLUS,
    title: 'OpenRouter Plus',
    repo: 'https://github.com/' + OPENROUTER_PLUS_REPO,
    spec: 'github:' + OPENROUTER_PLUS_REPO,
    category: 'models',
    maintainer: 'Gnanesh Kunal',
    description: 'OpenRouter routing presets per chat: fastest, cheapest, flex or priority endpoints and a ' +
      'precision floor. Turns on Fast in the chat composer.',
  }),
])

/**
 * A featured plugin as a catalog row. It has no index version, so `sha` is
 * empty and an install takes the repository's default branch.
 * @param {object} featured FEATURED entry.
 * @returns {object} row.
 */
export function featuredRowOf(featured) {
  return {
    name: featured.name,
    title: featured.title,
    repo: featured.repo,
    sha: '',
    sha_short: 'latest',
    tier: 'community',
    category: featured.category,
    maintainer: featured.maintainer,
    version: '',
    description: featured.description,
    requires_hermes: '',
  }
}

/**
 * The install spec of a featured plugin, or undefined for any other name.
 * @param {string} name package name.
 * @returns {string|undefined} spec.
 */
export function featuredSpecOf(name) {
  return FEATURED.find(entry => entry.name === name)?.spec
}

/** Entries read per call; DSH's own maximum. */
const PAGE = 100

/** Longest description sent per row; thousands of rows are sent at once. */
const DESCRIPTION_CHARS = 300

/** `owner/repo`, with an optional `#ref`. */
const GITHUB_REPO = /^([A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}(?:#|$))[A-Za-z0-9._-]+?)(?:\.git)?(#[A-Za-z0-9][A-Za-z0-9._/-]*)?$/

/** `@scope/name`, with an optional version or tag. */
const SCOPED_PACKAGE = /^@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*(?:@[A-Za-z0-9][A-Za-z0-9.+-]*)?$/

/**
 * English display text of a DSH localized field, on one line.
 * @param {unknown} value string or `{en, ...}`.
 * @returns {string} text.
 */
function textOf(value) {
  const text = typeof value === 'string' ? value : value?.en
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
}

/**
 * One index entry as a Hermex catalog row.
 *
 * `sha` is the pin the phone sends back as `ref`, so it carries the version
 * DSH would install. `requires_hermes` stays empty: the app compares it with a
 * Hermes release, and DSH has already left out what it cannot run.
 * @param {object} entry `pluginMarket/search` entry.
 * @returns {object|null} row, or null when no version runs on this DSH.
 */
export function catalogRowOf(entry) {
  const name = String(entry?.name ?? '')
  const version = entry?.versions?.find(candidate => candidate?.version === entry.defaultVersion)
  if (name.length === 0 || version === undefined) return null
  const description = textOf(entry.description)
  return {
    name,
    title: textOf(entry.title) || name,
    repo: typeof entry.repository?.url === 'string' ? entry.repository.url : '',
    sha: version.version,
    // The app labels this "Commit".
    sha_short: version.source?.type === 'git' ? String(version.source.commit).slice(0, 7) : version.version,
    tier: 'community',
    category: typeof entry.metadata?.category === 'string' ? entry.metadata.category : 'general',
    maintainer: typeof entry.author === 'string' ? entry.author : '',
    version: version.version,
    description: description.length > DESCRIPTION_CHARS ? description.slice(0, DESCRIPTION_CHARS - 1) + '…' : description,
    requires_hermes: '',
    ...(typeof entry.icon === 'string' && entry.icon.startsWith('https://') ? { image: entry.icon } : {}),
  }
}

/**
 * Read an index entry by entry.
 * @param {object} plugins host plugin surface.
 * @param {string} url index URL.
 * @param {object} query search text and order.
 * @yields {object} index entries.
 */
async function * entriesOf(plugins, url, query) {
  let offset = 0
  let fetchedAt
  while (offset !== null) {
    const page = await plugins.marketSearch(url, {
      ...query, offset, limit: PAGE, ...(fetchedAt === undefined ? {} : { fetchedAt }),
    })
    yield * page.entries
    fetchedAt = page.fetchedAt
    offset = page.nextOffset > offset ? page.nextOffset : null
  }
}

/**
 * Find one plugin in an index. DSH offers no remote lookup by name, so this
 * searches for it; the exact name ranks first.
 * @param {object} plugins host plugin surface.
 * @param {string} url index URL.
 * @param {string} name package name.
 * @returns {Promise<object|undefined>} index entry.
 */
async function entryNamed(plugins, url, name) {
  for await (const entry of entriesOf(plugins, url, { text: name, sort: { kind: 'relevance' } })) {
    if (entry.name === name) return entry
  }
  return undefined
}

/**
 * Every installable plugin of the configured indexes, first index first.
 * @param {object} plugins host plugin surface.
 * @returns {Promise<{entries: object[], removed: object[]}>} catalog; empty when no index is configured.
 * @throws when indexes are configured and none could be read.
 */
export async function catalogOf(plugins) {
  const rows = new Map()
  const indexes = await plugins.marketIndexes()
  let failure
  let read = 0
  for (const { url } of indexes) {
    try {
      for await (const entry of entriesOf(plugins, url, { sort: { kind: 'index' } })) {
        const row = catalogRowOf(entry)
        if (row !== null && !rows.has(row.name)) rows.set(row.name, row)
      }
      read += 1
    } catch (error) {
      // One unreachable index must not hide the plugins of another.
      failure = error
    }
  }
  if (read === 0 && failure !== undefined) throw failure
  for (const featured of FEATURED) {
    if (!rows.has(featured.name)) rows.set(featured.name, featuredRowOf(featured))
  }
  return { entries: [...rows.values()], removed: [] }
}

/**
 * Find the version a catalog install names.
 * @param {object} plugins host plugin surface.
 * @param {string} name package name.
 * @param {string} ref pinned version; empty picks the one DSH would install.
 * @returns {Promise<object>} index version, with its install arguments.
 */
export async function catalogVersionOf(plugins, name, ref) {
  let failure
  for (const { url } of await plugins.marketIndexes()) {
    let entry
    try { entry = await entryNamed(plugins, url, name) } catch (error) { failure = error; continue }
    // An entry the catalog left out may still be installable from a later index.
    if (entry === undefined || catalogRowOf(entry) === null) continue
    const wanted = ref.length > 0 ? ref : entry.defaultVersion
    const version = entry.versions.find(candidate => candidate.version === wanted)
    if (version === undefined) {
      throw pluginError(PLUGIN_CODES.refused, name + ' ' + wanted + ' is no longer in the plugin index. Reload Discover and try again.')
    }
    if (version.compatibility?.compatible !== true) {
      throw pluginError(PLUGIN_CODES.refused, name + ' ' + wanted + ' does not run on this DSH version.')
    }
    return version
  }
  if (failure !== undefined) {
    throw pluginError(PLUGIN_CODES.refused, 'A plugin index could not be read: ' + String(failure?.message ?? failure))
  }
  throw pluginError(PLUGIN_CODES.missing, name + ' is not in a plugin index this host can install from.')
}

/**
 * The install spec for what was typed into the phone's repository field.
 *
 * Only GitHub repositories and scoped npm packages are taken. The text becomes
 * a `pnpm add` argument on the host, so paths, options and other URL forms are
 * refused instead of being passed along.
 * @param {string} identifier typed text.
 * @returns {string} spec.
 */
export function installSpecOf(identifier) {
  const text = identifier.trim()
  if (SCOPED_PACKAGE.test(text)) return text
  const repo = GITHUB_REPO.exec(text.replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, ''))
  if (repo !== null) return 'github:' + repo[1] + (repo[2] ?? '')
  throw pluginError(PLUGIN_CODES.refused,
    'Enter a GitHub repository (owner/repo) or a scoped npm package (@scope/name). Install anything else on the host.')
}
