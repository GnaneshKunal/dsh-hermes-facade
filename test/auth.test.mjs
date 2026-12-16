import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAuth } from '../src/auth.mjs'
import { processToken } from '../src/config.mjs'

test('a cookie is a random token whose hash alone is kept, so the state directory cannot sign anyone in', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-auth-'))
  // An earlier version's signing key: deleted on start, so what it signed is out.
  writeFileSync(join(dir, 'secret'), 'a'.repeat(64) + '\n')
  const auth = createAuth({ dir, ttlSeconds: 60 })
  assert.equal(existsSync(join(dir, 'secret')), false)
  const b64url = value => Buffer.from(value).toString('base64url')
  const payload = b64url(JSON.stringify({ iat: 0, exp: Math.floor(Date.now() / 1000) + 300 }))
  const forged = payload + '.' + b64url(createHmac('sha256', 'a'.repeat(64)).update(payload).digest())
  assert.equal(auth.verifyCookie(forged), false)

  const cookie = auth.issueCookie()
  assert.equal(auth.verifyCookie(cookie), true)
  assert.equal(auth.verifyCookie(cookie + 'x'), false)
  assert.equal(auth.verifyCookie(''), false)
  const stored = readFileSync(auth.sessionsPath, 'utf8')
  assert.equal(stored.includes(cookie), false)
  assert.equal(statSync(auth.sessionsPath).mode & 0o777, 0o600)
  assert.equal(JSON.parse(stored).sessions.length, 1)

  // A restart keeps the session; a logout ends it, for this process and the next.
  const restarted = createAuth({ dir, ttlSeconds: 60 })
  assert.equal(restarted.verifyCookie(cookie), true)
  restarted.revokeCookie(cookie)
  assert.equal(restarted.verifyCookie(cookie), false)
  assert.equal(createAuth({ dir, ttlSeconds: 60 }).verifyCookie(cookie), false)

  // Expiry, and expired rows are dropped on the next write.
  const short = createAuth({ dir, ttlSeconds: 1 })
  const old = short.issueCookie(Date.now() - 5000)
  assert.equal(short.verifyCookie(old), false)
  short.issueCookie()
  assert.equal(JSON.parse(readFileSync(short.sessionsPath, 'utf8')).sessions.length, 1)

  // An unreadable store signs everyone out rather than failing to start.
  writeFileSync(auth.sessionsPath, '{nope')
  assert.equal(createAuth({ dir, ttlSeconds: 60 }).verifyCookie(cookie), false)
})

test('the listeners\' internal token lives in memory only, and an old file is removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facade-token-'))
  const path = join(dir, 'internal.token')
  writeFileSync(path, 'OLD\n')
  const first = processToken(path)
  assert.equal(existsSync(path), false)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.notEqual(processToken(path), first)
})
