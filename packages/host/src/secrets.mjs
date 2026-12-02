/**
 * Small state-file helpers shared by every facade: optional reads and 0600
 * random secrets in the facade's own state directory.
 *
 * @module dsh-facade-host/src/secrets
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Read a file if it exists.
 * @param {string} path path.
 * @returns {string|undefined} contents.
 */
export function readOptional(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/**
 * Ensure a 0600 random hex secret exists.
 * @param {string} path secret path.
 * @returns {string} secret.
 */
export function ensureSecret(path) {
  const existing = readOptional(path)
  if (typeof existing === 'string' && existing.trim().length >= 32) return existing.trim()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const secret = randomBytes(32).toString('hex')
  writeFileSync(path, secret + '\n', { mode: 0o600 })
  try { chmodSync(path, 0o600) } catch { /* best effort */ }
  return secret
}