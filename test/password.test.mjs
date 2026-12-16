/**
 * The facade password: made on first start, replaced with set-password while
 * the facade runs, and kept only as a hash.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAuth, writePassword } from '../src/auth.mjs'

const SCRIPT = fileURLToPath(new URL('../scripts/set-password.mjs', import.meta.url))

/**
 * Move a file's mtime forward, so a rewrite in the same millisecond is seen.
 * @param {string} path file path.
 * @returns {void}
 */
function touchLater(path) {
  const later = new Date(statSync(path).mtimeMs + 5000)
  utimesSync(path, later, later)
}

test('the first start makes a password, keeps only its hash, and it signs in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-pw-'))
  const auth = createAuth({ dir, ttlSeconds: 60 })
  assert.match(auth.generatedPassword, /^[A-Za-z0-9_-]{12}$/)
  const stored = readFileSync(join(dir, 'password.json'), 'utf8')
  assert.equal(stored.includes(auth.generatedPassword), false)
  assert.equal(statSync(join(dir, 'password.json')).mode & 0o777, 0o600)
  assert.equal(auth.verifyPassword(auth.generatedPassword), true)
  assert.equal(createAuth({ dir, ttlSeconds: 60 }).generatedPassword, undefined)
})

test('a password set while the facade runs works at the next sign-in, and the old one stops', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-pw-'))
  const auth = createAuth({ dir, ttlSeconds: 60 })
  const old = auth.generatedPassword
  writePassword(dir, 'a-new-password')
  touchLater(join(dir, 'password.json'))
  assert.equal(auth.verifyPassword('a-new-password'), true)
  assert.equal(auth.verifyPassword(old), false)
})

test('a broken password file keeps the last good password instead of letting anyone in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-pw-'))
  const auth = createAuth({ dir, ttlSeconds: 60 })
  writeFileSync(join(dir, 'password.json'), '{"salt":"00","hash":""')
  touchLater(join(dir, 'password.json'))
  assert.equal(auth.verifyPassword(auth.generatedPassword), true)
  assert.equal(auth.verifyPassword(''), false)
  assert.equal(auth.verifyPassword('anything'), false)
})

test('set-password prints a new password once, or stores one from stdin without printing it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-pw-'))
  const auth = createAuth({ dir, ttlSeconds: 60 })
  const out = execFileSync(process.execPath, [SCRIPT, '--dir', dir], { encoding: 'utf8' })
  const printed = /new password = (\S+)/.exec(out)?.[1]
  assert.ok(printed)
  touchLater(join(dir, 'password.json'))
  assert.equal(auth.verifyPassword(printed), true)

  const quiet = execFileSync(process.execPath, [SCRIPT, '--dir', dir, '--stdin'], { encoding: 'utf8', input: 'chosen-password\n' })
  assert.equal(quiet.includes('chosen-password'), false)
  touchLater(join(dir, 'password.json'))
  assert.equal(auth.verifyPassword('chosen-password'), true)
  assert.throws(() => execFileSync(process.execPath, [SCRIPT, '--dir', dir, '--stdin'], { input: 'short\n', stdio: 'pipe' }))
})
