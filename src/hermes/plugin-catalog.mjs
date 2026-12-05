/**
 * The Hermex Discover catalog and its install targets, read from DSH's own
 * custom plugin indexes.
 *
 * Hermex asks for `GET /api/dashboard/plugins/catalog`, a Hermes-dashboard
 * shape. DSH has no such dashboard; it has the optional `pluginMarket`
 * service, which reads the index sources the user configured in the Web
 * Plugins page. This module is the whole translation: index rows become the
 * Hermes catalog shape, and a catalog install resolves back to the exact
 * `pnpm add` spec the index publishes.
 *
 * No index is configured by default. An empty catalog is a real answer, not a
 * failure: the app shows its empty state and the + sheet still installs from
 * a repository.
 *
 * @module dsh-hermes-facade/src/hermes/plugin-catalog
 */

/** Largest number of entries one catalog read returns. */
const CATALOG_LIMIT = 500

/** One English string from a DSH LocalizedText. */
function textOf(value) {
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object' && typeof value.en === 'string') return value.en
  return ''
}

/**
 * The version a catalog entry installs by default, or the one `ref` names.
 *
 * A ref is either an exact version, a full Git commit, or a short commit; the
 * app sends the catalog row's `sha`, which is a commit for Git entries and the
 * version for registry entries.
 * @param {object} entry MarketListingEntry.
 * @param {string} [ref] version or commit.
 * @returns {object|undefined} version.
 */
function versionOf(entry, ref) {
  const versions = Array.isArray(entry?.versions) ? entry.versions : []
  if (typeof ref === 'string' && ref.length > 0) {
    const exact = versions.find(version => version?.version === ref)
    if (exact !== undefined) return exact
    const commit = versions.find(version => version?.source?.type === 'git' && version.source.commit === ref)
    if (commit !== undefined) return commit
    const short = versions.find(version => version?.source?.type === 'git'
      && typeof version.source.commit === 'string' && version.source.commit.startsWith(ref))
    if (short !== undefined) return short
    return undefined
  }
  const preferred = versions.find(version => version?.version === entry?.defaultVersion)
  return preferred ?? versions[0]
}

/** A catalog image URL the app accepts (https on a GitHub host). */
function imageOf(icon) {
  if (typeof icon !== 'string' || !icon.startsWith('https://')) return undefined
  try {
    const host = new URL(icon).host.toLowerCase()
    if (host === 'github.com' || host === 'githubusercontent.com' || host.endsWith('.githubusercontent.com')) {
      return icon
    }
  } catch { /* an invalid icon is omitted, not fatal */ }
  return undefined
}

/**
 * One MarketListingEntry as a Hermex catalog row.
 * @param {object} entry MarketListingEntry.
 * @returns {object} Hermex catalog entry.
 */
export function catalogEntryOf(entry) {
  const version = versionOf(entry)
  const git = version?.source?.type === 'git' ? version.source : undefined
  const sha = git?.commit ?? (typeof version?.version === 'string' ? version.version : '')
  const repository = typeof entry?.repository?.url === 'string' ? entry.repository.url : ''
  const image = imageOf(entry?.icon)
  const requires = typeof version?.engines?.dsh === 'string' ? version.engines.dsh : ''
  return {
    name: String(entry?.name ?? ''),
    title: textOf(entry?.title) || String(entry?.name ?? ''),
    repo: repository,
    sha,
    sha_short: sha.slice(0, 7),
    // DSH's own packages are the only ones this facade can call official; a
    // third-party index entry stays community until a trusted index says more.
    tier: String(entry?.name ?? '').startsWith('@deepseek-ai/') ? 'official' : 'community',
    category: typeof entry?.metadata?.category === 'string' ? entry.metadata.category : 'general',
    maintainer: typeof entry?.author === 'string' ? entry.author : '',
    version: typeof version?.version === 'string' ? version.version : '',
    description: textOf(entry?.description),
    requires_hermes: requires,
    ...(image === undefined ? {} : { image }),
    screenshots: [],
    platforms: [],
    capabilities: { requires_env: [] },
    known_issues: [],
  }
}

/**
 * Read every configured index and shape it as the Hermex catalog.
 *
 * A failed index is skipped; the app has no per-index error row, and one
 * unreachable source must not hide the entries another source answered.
 * @param {object} host host adapter.
 * @returns {Promise<{entries: object[], removed: object[]}>} catalog.
 */
export async function catalogOf(host) {
  const entries = []
  const seen = new Set()
  let indexes
  try {
    indexes = await host.plugins.marketIndexes()
  } catch {
    return { entries: [], removed: [] }
  }
  for (const index of Array.isArray(indexes) ? indexes : []) {
    if (typeof index?.url !== 'string' || index.url.length === 0 || index.error !== undefined) continue
    let offset = 0
    while (entries.length < CATALOG_LIMIT) {
      let page
      try {
        page = await host.plugins.marketSearch(index.url, '', offset, 100)
      } catch {
        break
      }
      for (const entry of Array.isArray(page?.entries) ? page.entries : []) {
        const row = catalogEntryOf(entry)
        if (row.name.length === 0 || seen.has(row.name)) continue
        seen.add(row.name)
        entries.push(row)
        if (entries.length >= CATALOG_LIMIT) break
      }
      const next = page?.nextOffset
      if (!Number.isSafeInteger(next) || next <= offset) break
      offset = next
    }
  }
  return { entries, removed: [] }
}

/**
 * Resolve a catalog name and ref to the install spec the index publishes.
 * @param {object} host host adapter.
 * @param {string} name package name.
 * @param {string} [ref] version or commit.
 * @returns {Promise<{spec: string, registry?: string, version: string, name: string}>} install target.
 */
export async function installTargetOf(host, name, ref) {
  const indexes = await host.plugins.marketIndexes()
  for (const index of Array.isArray(indexes) ? indexes : []) {
    if (typeof index?.url !== 'string' || index.url.length === 0 || index.error !== undefined) continue
    let offset = 0
    while (true) {
      const page = await host.plugins.marketSearch(index.url, name, offset, 100)
      const entry = (Array.isArray(page?.entries) ? page.entries : []).find(row => row?.name === name)
      if (entry !== undefined) {
        const version = versionOf(entry, ref)
        if (version === undefined) {
          throw new Error('Plugin "' + name + '" has no version or commit matching "' + String(ref) + '" in its index')
        }
        const target = version?.install
        if (target === null || typeof target !== 'object' || typeof target.spec !== 'string' || target.spec.length === 0) {
          throw new Error('Plugin "' + name + '" has no install target in its index')
        }
        return {
          spec: target.spec,
          ...(typeof target.registry === 'string' && target.registry.length > 0 ? { registry: target.registry } : {}),
          version: String(version.version ?? ''),
          name,
        }
      }
      const next = page?.nextOffset
      if (!Number.isSafeInteger(next) || next <= offset) break
      offset = next
    }
  }
  throw new Error('Plugin "' + name + '" is not in any configured plugin index')
}

/**
 * Normalize the app's repository identifier into a pnpm install spec.
 *
 * The app treats any text with `/` as a repository. A bare `owner/repo` is the
 * one form pnpm's spec parser refuses, so it becomes GitHub's shorthand; a
 * scoped package name (`@scope/name`) is a registry install and stays as is.
 * @param {string} identifier app identifier.
 * @returns {string} install spec.
 */
export function installSpecOf(identifier) {
  const text = String(identifier ?? '').trim()
  if (text.length === 0) throw new Error('plugins.manage install needs an identifier')
  if (text.startsWith('@')) return text
  if (/^[^/\s]+\/[^/\s]+$/.test(text)) return 'github:' + text
  return text
}
