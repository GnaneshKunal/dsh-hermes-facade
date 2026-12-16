/**
 * Password verification and cookie sessions.
 *
 * The iOS client never reads a token: it keeps cookies in URLSession's shared
 * storage and replays them on /api/* and on the SSE stream. So the cookie is
 * the entire authentication boundary.
 *
 * A cookie is a random token. Only its SHA-256 and expiry are kept on disk
 * (`sessions.json`, 0600), so reading the state directory gives nothing to sign
 * in with. Cookies used to be HMAC-signed with a key in `secret`; an agent that
 * read that file could mint a login for itself. That file is deleted on start,
 * which signs out every cookie it signed.
 *
 * @module dsh-hermes-facade/src/auth
 */

import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readOptional } from './config.mjs'

/** Cookie name the app echoes back. */
export const COOKIE_NAME = 'hermes_session'

/** Most signed-in cookies kept; the oldest goes first. */
const MAX_SESSIONS = 200

/** scrypt cost parameters. */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 }

/**
 * Store a password as its scrypt hash in `<dir>/password.json` (0600),
 * replacing the file whole. The password itself is never written.
 * @param {string} dir state directory.
 * @param {string} password the new password.
 * @returns {{salt: string, hash: string}} the stored record.
 */
export function writePassword(dir, password) {
  if (typeof password !== 'string' || password.length === 0) throw new Error('the password is empty')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const salt = randomBytes(16).toString('hex')
  const record = { salt, hash: scryptSync(password, salt, SCRYPT.keylen, SCRYPT).toString('hex') }
  const path = join(dir, 'password.json')
  const temporary = path + '.tmp'
  writeFileSync(temporary, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
  renameSync(temporary, path)
  return record
}

/**
 * A new random password, as the first start makes one.
 * @returns {string} 12 URL-safe characters.
 */
export function generatePassword() {
  return randomBytes(9).toString('base64url')
}

/**
 * Read a stored password record.
 * @param {string} path password.json path.
 * @returns {{salt: string, hash: string}|undefined} the record, or undefined when missing or broken.
 */
function readRecord(path) {
  const stored = readOptional(path)
  if (typeof stored !== 'string' || stored.trim().length === 0) return undefined
  let record
  try { record = JSON.parse(stored) } catch { return undefined }
  return typeof record?.hash === 'string' && typeof record?.salt === 'string' ? record : undefined
}

/**
 * The file's change time, to see a password set while running.
 * @param {string} path file path.
 * @returns {number|undefined} mtime in ms, or undefined when missing.
 */
function mtimeOf(path) {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

/**
 * The stored form of a cookie.
 * @param {string} value cookie value.
 * @returns {string} SHA-256, hex.
 */
function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

/**
 * Read the signed-in cookies (hash -> expiry, epoch seconds).
 * @param {string} path sessions file.
 * @returns {Map<string, number>} sessions.
 */
function loadSessions(path) {
  const sessions = new Map()
  try {
    const parsed = JSON.parse(readOptional(path) ?? '{}')
    for (const row of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
      if (typeof row?.hash === 'string' && /^[0-9a-f]{64}$/.test(row.hash) && Number.isSafeInteger(row.exp)) sessions.set(row.hash, row.exp)
    }
  } catch { /* an unreadable file signs everyone out, nothing worse */ }
  return sessions
}

/**
 * Constant-time string compare.
 * @param {string} a left.
 * @param {string} b right.
 * @returns {boolean} equal.
 */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a))
  const right = Buffer.from(String(b))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * Manage the facade password, cookie secret and session cookies.
 * @param {object} options options.
 * @param {string} options.dir state directory.
 * @param {number} options.ttlSeconds cookie lifetime.
 * @returns {object} auth surface.
 */
export function createAuth({ dir, ttlSeconds }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const secretPath = join(dir, 'secret')
  const passwordPath = join(dir, 'password.json')

  const sessionsPath = join(dir, 'sessions.json')
  // The old signing key: anyone who read it could mint a cookie. Removing it
  // signs out every cookie it signed; nothing reads it any more.
  try { rmSync(secretPath, { force: true }) } catch { /* best effort */ }
  const sessions = loadSessions(sessionsPath)

  /**
   * Write the signed-in cookies through, atomically, dropping expired ones.
   * @param {number} now epoch milliseconds.
   * @returns {void}
   */
  function saveSessions(now = Date.now()) {
    const nowSeconds = Math.floor(now / 1000)
    for (const [hash, exp] of sessions) if (exp <= nowSeconds) sessions.delete(hash)
    while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value)
    const rows = [...sessions].map(([hash, exp]) => ({ hash, exp }))
    const temporary = sessionsPath + '.tmp'
    writeFileSync(temporary, JSON.stringify({ version: 1, sessions: rows }) + '\n', { mode: 0o600 })
    renameSync(temporary, sessionsPath)
  }

  let generatedPassword
  let record = readRecord(passwordPath)
  if (record === undefined) {
    generatedPassword = generatePassword()
    record = writePassword(dir, generatedPassword)
  }
  let recordMtime = mtimeOf(passwordPath)

  /**
   * The current record. A password set while the facade runs (`npm run
   * set-password`) is read on the next sign-in; a file that goes missing or
   * breaks keeps the last good one, so nobody is locked out or let in by it.
   * @returns {{salt: string, hash: string}} the record to check against.
   */
  function currentRecord() {
    const mtime = mtimeOf(passwordPath)
    if (mtime !== undefined && mtime !== recordMtime) {
      const fresh = readRecord(passwordPath)
      if (fresh !== undefined) {
        record = fresh
        recordMtime = mtime
      }
    }
    return record
  }

  /**
   * Verify a submitted password.
   * @param {unknown} candidate submitted password.
   * @returns {boolean} accepted.
   */
  function verifyPassword(candidate) {
    if (typeof candidate !== 'string' || candidate.length === 0) return false
    const { salt, hash } = currentRecord()
    const derived = scryptSync(candidate, salt, SCRYPT.keylen, SCRYPT)
    const expected = Buffer.from(hash, 'hex')
    return derived.length === expected.length && timingSafeEqual(derived, expected)
  }

  /**
   * Start a signed-in session: a random cookie whose hash is remembered.
   * @param {number} now epoch milliseconds.
   * @returns {string} cookie value.
   */
  function issueCookie(now = Date.now()) {
    const value = randomBytes(32).toString('base64url')
    sessions.set(digest(value), Math.floor((now + ttlSeconds * 1000) / 1000))
    saveSessions(now)
    return value
  }

  /**
   * Whether a cookie is a signed-in, unexpired session.
   * @param {string|undefined} value cookie value.
   * @param {number} now epoch milliseconds.
   * @returns {boolean} valid and unexpired.
   */
  function verifyCookie(value, now = Date.now()) {
    if (typeof value !== 'string' || value.length === 0) return false
    const exp = sessions.get(digest(value))
    return exp !== undefined && exp * 1000 > now
  }

  /**
   * Sign one cookie out (logout).
   * @param {string|undefined} value cookie value.
   * @returns {void}
   */
  function revokeCookie(value) {
    if (typeof value !== 'string' || value.length === 0) return
    if (sessions.delete(digest(value))) saveSessions()
  }

  /**
   * Read the session cookie from a request.
   * @param {import('node:http').IncomingMessage} req request.
   * @returns {string|undefined} cookie value.
   */
  function cookieFrom(req) {
    const header = req.headers.cookie
    if (typeof header !== 'string' || header.length === 0) return undefined
    for (const part of header.split(';')) {
      const eq = part.indexOf('=')
      if (eq < 0) continue
      if (part.slice(0, eq).trim() !== COOKIE_NAME) continue
      return decodeURIComponent(part.slice(eq + 1).trim())
    }
    return undefined
  }

  return {
    verifyPassword,
    issueCookie,
    verifyCookie,
    revokeCookie,
    cookieFrom,
    generatedPassword,
    sessionsPath,
    passwordPath,
  }
}
