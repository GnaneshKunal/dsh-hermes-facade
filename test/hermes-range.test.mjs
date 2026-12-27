import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createPathFence } from '../src/hermes/fence.mjs'
import { createFileRoutes, parseByteRange } from '../src/hermes/files.mjs'
import { createDshHost } from '../src/host.mjs'
import { createGatewayServer } from '../src/hermes/server.mjs'
import { createFacadeServer } from '../src/server.mjs'
import { createMockHost } from '../scripts/standalone.mjs'

const MIB = 1024 * 1024

/**
 * Boot both listeners around one chat folder, signed in.
 * @param {(ctx: {folder: string, outside: string, get: Function, base: string, cookie: string}) => Promise<void>} body test body.
 * @returns {Promise<void>} resolves after cleanup.
 */
async function withFolder(body) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hermes-range-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'hermes-range-outside-')))
  const dir = mkdtempSync(join(tmpdir(), 'hermes-range-state-'))
  const host = createMockHost({ cwd: folder })
  const config = {
    enabled: true, port: 0, bindHost: '127.0.0.1', dir, tokenTtlSeconds: 3600, logRequests: false,
    gatewayEnabled: true, gatewayPort: 0, gatewayBindHost: '127.0.0.1',
    internalToken: 'test-internal-token-0123456789abcdef', historyWindow: 800, historyPage: 200,
  }
  const facade = createFacadeServer({ config, host })
  const address = await facade.listen()
  const gateway = createGatewayServer({
    config, facadeUrl: 'http://127.0.0.1:' + address.port, facadeAuth: facade.auth, host,
    memoryHome: dir, uploadsDir: join(dir, 'uploads'), botsDir: join(dir, 'bots'),
  })
  const base = 'http://127.0.0.1:' + (await gateway.listen()).port
  try {
    const login = await fetch(base + '/auth/password-login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'basic', username: 'dsh', password: facade.auth.generatedPassword }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ')
    const get = (path, headers = {}, route = '/api/fs/download') =>
      fetch(base + route + '?path=' + encodeURIComponent(path), { headers: { cookie, ...headers } })
    await body({ folder, outside, get, base, cookie })
  } finally {
    await gateway.close()
    await facade.close()
    for (const path of [folder, outside, dir]) rmSync(path, { recursive: true, force: true })
  }
}

/**
 * Create a sparse file with a marker at its end.
 * @param {string} path file.
 * @param {number} size byte size.
 * @returns {void}
 */
function sparse(path, size) {
  const descriptor = openSync(path, 'w')
  ftruncateSync(descriptor, size)
  writeSync(descriptor, 'END!', size - 4)
  closeSync(descriptor)
}

test('a Range header names one byte range or is ignored', () => {
  assert.deepEqual(parseByteRange('bytes=0-1'), { first: 0, last: 1 })
  assert.deepEqual(parseByteRange('Bytes=5-'), { first: 5 })
  assert.deepEqual(parseByteRange('bytes=-3'), { last: 3 })
  for (const header of [undefined, '', 'bytes=', 'bytes=-', 'bytes=5-2', 'bytes=a-b', 'bytes=0-1,3-4', 'items=0-1', 'bytes=--1', '0-1']) {
    assert.equal(parseByteRange(header), undefined, String(header))
  }
})

test('/api/fs/download serves single byte ranges and leaves other requests alone', async () => {
  await withFolder(async ({ folder, get }) => {
    const clip = join(folder, 'clip.mp4')
    writeFileSync(clip, '0123456789')
    writeFileSync(join(folder, 'empty.mp4'), '')

    const plain = await get(clip)
    assert.equal(plain.status, 200)
    assert.equal(await plain.text(), '0123456789')
    assert.equal(plain.headers.get('accept-ranges'), null)
    assert.equal(plain.headers.get('content-range'), null)

    for (const [range, span, text] of [
      ['bytes=0-1', '0-1', '01'],
      ['bytes=4-', '4-9', '456789'],
      ['bytes=8-99', '8-9', '89'],
      ['bytes=-3', '7-9', '789'],
      ['bytes=-99', '0-9', '0123456789'],
    ]) {
      const reply = await get(clip, { range })
      assert.equal(reply.status, 206, range)
      assert.equal(reply.headers.get('content-range'), 'bytes ' + span + '/10')
      assert.equal(reply.headers.get('content-length'), String(text.length))
      assert.equal(reply.headers.get('accept-ranges'), 'bytes')
      assert.equal(reply.headers.get('content-type'), 'video/mp4')
      assert.equal(await reply.text(), text)
    }

    for (const [path, range, size] of [[clip, 'bytes=10-', 10], [clip, 'bytes=-0', 10], [join(folder, 'empty.mp4'), 'bytes=0-1', 0]]) {
      const reply = await get(path, { range })
      assert.equal(reply.status, 416, range)
      assert.equal(reply.headers.get('content-range'), 'bytes */' + size)
      await reply.arrayBuffer()
    }

    // Malformed, multiple, or conditional on a validator we never sent.
    for (const headers of [{ range: 'bytes=5-2' }, { range: 'bytes=0-1,3-4' }, { range: 'bytes=0-1', 'if-range': '"other"' }]) {
      const reply = await get(clip, headers)
      assert.equal(reply.status, 200, JSON.stringify(headers))
      assert.equal(await reply.text(), '0123456789')
    }
  })
})

test('a streamed range keeps the type the whole file would have', async () => {
  // The mock host has its own type list, so ask the real adapter.
  const host = createDshHost({ ctx: { on() {}, typertGateway: {}, connection: { createPeer: () => ({}) } } })
  await withFolder(async ({ folder, get }) => {
    for (const ext of ['jpg', 'JPEG', 'png', 'gif', 'webp', 'svg', 'pdf', 'txt', 'md', 'json', 'mp4', 'webm', 'mp3', 'wav', 'mov']) {
      const path = join(folder, 'file.' + ext)
      writeFileSync(path, 'bytes')
      const part = await get(path, { range: 'bytes=0-1' })
      assert.equal(part.headers.get('content-type'), (await host.readMedia('', path)).contentType, ext)
      await part.arrayBuffer()
    }
  })
})

test('a video over the 64 MiB cap is streamed, by range and whole', async () => {
  await withFolder(async ({ folder, get }) => {
    const size = 80 * MIB
    const big = join(folder, 'big.mp4')
    sparse(big, size)

    const probe = await get(big, { range: 'bytes=0-1' })
    assert.equal(probe.status, 206)
    assert.equal(probe.headers.get('content-range'), 'bytes 0-1/' + size)
    assert.equal((await probe.arrayBuffer()).byteLength, 2)

    const tail = await get(big, { range: 'bytes=-4' })
    assert.equal(await tail.text(), 'END!')

    const all = await get(big, { range: 'bytes=0-' })
    assert.equal(all.status, 206)
    let received = 0
    for await (const chunk of all.body) received += chunk.length
    assert.equal(received, size)

    for (const headers of [{}, { range: 'bytes=0-1,3-4' }]) {
      const reply = await get(big, headers)
      assert.equal(reply.status, 200)
      assert.equal(reply.headers.get('content-length'), String(size))
      assert.equal(reply.headers.get('content-type'), 'video/mp4')
      assert.equal(reply.headers.get('content-range'), null)
      let whole = 0
      for await (const chunk of reply.body) whole += chunk.length
      assert.equal(whole, size)
    }
  })
})

test('the transcript media routes serve ranges and large files too', async () => {
  await withFolder(async ({ folder, outside, get }) => {
    const size = 70 * MIB
    const big = join(folder, 'big.mp4')
    sparse(big, size)
    writeFileSync(join(outside, 'secret.mp4'), 'secret')
    for (const route of ['/api/media', '/api/file/raw']) {
      const whole = await get(big, {}, route)
      assert.equal(whole.status, 200, route)
      let received = 0
      for await (const chunk of whole.body) received += chunk.length
      assert.equal(received, size)
      const tail = await get(big, { range: 'bytes=-4' }, route)
      assert.equal(tail.status, 206)
      assert.equal(await tail.text(), 'END!')
      assert.equal((await get(join(outside, 'secret.mp4'), { range: 'bytes=0-1' }, route)).status, 403)
    }
  })
})

test('a Range header does not open a path the fence refuses', async () => {
  await withFolder(async ({ folder, outside, get, base }) => {
    const range = 'bytes=0-1'
    writeFileSync(join(outside, 'secret.mp4'), 'secret')
    symlinkSync(join(outside, 'secret.mp4'), join(folder, 'link.mp4'))
    writeFileSync(join(folder, '.env'), 'SECRET=1')
    mkdirSync(join(folder, 'sub'))
    for (const [path, status] of [
      [join(outside, 'secret.mp4'), 403],
      [join(folder, 'link.mp4'), 403],
      [join(folder, '.env'), 403],
      [join(folder, 'sub'), 400],
      [join(folder, 'missing.mp4'), 404],
      ['attachment:abc', 400],
    ]) {
      const reply = await get(path, { range })
      assert.equal(reply.status, status, path)
      assert.equal(reply.headers.get('content-range'), null)
      assert.equal(typeof (await reply.json()).detail, 'string')
    }
    writeFileSync(join(folder, 'clip.mp4'), 'clip')
    const signedOut = await fetch(base + '/api/fs/download?path=' + encodeURIComponent(join(folder, 'clip.mp4')), { headers: { range } })
    assert.equal(signedOut.status, 401)
  })
})

test('a path swapped after the fence check is not served', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'hermes-range-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'hermes-range-outside-')))
  try {
    mkdirSync(join(folder, 'sub'))
    writeFileSync(join(folder, 'sub', 'clip.mp4'), 'mine')
    writeFileSync(join(folder, 'flat.mp4'), 'mine')
    writeFileSync(join(outside, 'clip.mp4'), 'theirs')
    const fence = createPathFence()
    // Swap the file, or a folder above it, for a link once the fence said yes.
    const swaps = {
      'flat.mp4': () => { rmSync(join(folder, 'flat.mp4')); symlinkSync(join(outside, 'clip.mp4'), join(folder, 'flat.mp4')) },
      'sub/clip.mp4': () => { renameSync(join(folder, 'sub'), join(folder, 'old')); symlinkSync(outside, join(folder, 'sub')) },
    }
    for (const [name, swap] of Object.entries(swaps)) {
      const files = createFileRoutes({
        backend: {},
        rootsOf: async () => [folder],
        cwdOf: async () => undefined,
        fence: { check: async (...args) => { const verdict = await fence.check(...args); swap(); return verdict } },
      })
      const reply = await files.download(new URL('http://x/?path=' + encodeURIComponent(join(folder, name))), { range: 'bytes=0-' })
      reply.stream?.destroy()
      assert.equal(reply.status, 404, name)
      assert.equal(reply.stream, undefined, name)
    }
  } finally {
    for (const path of [folder, outside]) rmSync(path, { recursive: true, force: true })
  }
})

test('a client that leaves mid-stream closes the file', { timeout: 10_000 }, async t => {
  await withFolder(async ({ folder, base, cookie, get }) => {
    const big = join(folder, 'big.mp4')
    sparse(big, 80 * MIB)
    // Watch the handles this file is opened with.
    const probe = await open(big)
    const prototype = Object.getPrototypeOf(probe)
    await probe.close()
    const createReadStream = prototype.createReadStream
    const streams = []
    t.mock.method(prototype, 'createReadStream', function (...args) {
      const stream = createReadStream.apply(this, args)
      const entry = { stream, handle: this }
      entry.closed = new Promise(resolve => stream.once('close', resolve))
      streams.push(entry)
      return stream
    })

    await new Promise((resolve, reject) => {
      const req = request(base + '/api/fs/download?path=' + encodeURIComponent(big), { headers: { cookie, range: 'bytes=0-' } }, res => {
        res.once('data', () => { res.destroy(); resolve() })
        res.on('error', () => {})
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(streams.length, 1)
    await streams[0].closed
    assert.equal(streams[0].handle.fd, -1)
    assert.ok(streams[0].stream.bytesRead < 80 * MIB, 'the rest of the file is not read')

    // A client already gone when the file is opened: the handle still closes.
    const stat = prototype.stat
    t.mock.method(prototype, 'stat', async function (...args) {
      gone.destroy()
      await new Promise(resolve => setTimeout(resolve, 50))
      return stat.apply(this, args)
    }, { times: 1 })
    const gone = request(base + '/api/fs/download?path=' + encodeURIComponent(big), { headers: { cookie, range: 'bytes=0-' } })
    gone.on('error', () => {})
    gone.end()
    while (streams.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
    await streams[1].closed
    assert.equal(streams[1].handle.fd, -1)

    // The listener keeps serving.
    const next = await get(big, { range: 'bytes=0-1' })
    assert.equal(next.status, 206)
    await next.arrayBuffer()
  })
})

test('a file that shrinks mid-stream drops the connection instead of hanging', { timeout: 10_000 }, async () => {
  await withFolder(async ({ folder, base, cookie }) => {
    const big = join(folder, 'big.mp4')
    sparse(big, 80 * MIB)
    const outcome = await new Promise((resolve, reject) => {
      const req = request(base + '/api/fs/download?path=' + encodeURIComponent(big), { headers: { cookie, range: 'bytes=0-' } }, res => {
        res.once('data', () => { truncateSync(big, MIB) })
        res.on('error', error => resolve(error.code))
        res.on('end', () => resolve('end'))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(outcome, 'ECONNRESET')
  })
})
