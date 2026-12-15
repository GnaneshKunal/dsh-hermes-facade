import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  commitContext,
  commitRepo,
  createPullRequest,
  ghAuthStatus,
  pushRepo,
  redactGhText,
  remoteHostOf,
  repoStatus,
  reviewList,
  revertFile,
  shipInfo,
  stageFile,
  switchBranch,
  unstageFile,
} from '../src/hermes/git.mjs'

import { installFakeGh } from './fake-gh.mjs'

const IDENTITY = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false']

/**
 * Run one git command in a test repository.
 * @param {string} cwd repository.
 * @param {string[]} args arguments.
 * @returns {string} stdout.
 */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * A repository with one commit and a clean tree.
 * @returns {string} root.
 */
function repository() {
  const root = mkdtempSync(join(tmpdir(), 'hermes-git-write-'))
  git(root, ['init', '-q', '-b', 'main'])
  git(root, ['config', 'user.email', 'test@example.invalid'])
  git(root, ['config', 'user.name', 'Test'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  writeFileSync(join(root, 'a.txt'), 'one\n')
  git(root, ['add', '.'])
  git(root, [...IDENTITY, 'commit', '-qm', 'initial'])
  return root
}

test('stage and unstage one file, including the client literal prefix', async () => {
  const root = repository()
  try {
    writeFileSync(join(root, 'a.txt'), 'two\n')
    await stageFile(root, ':(literal)a.txt')
    let status = await repoStatus(root)
    assert.equal(status.staged, 1)
    assert.equal(status.files[0].path, 'a.txt')
    await unstageFile(root, 'a.txt')
    status = await repoStatus(root)
    assert.equal(status.staged, 0)
    assert.equal(status.unstaged, 1)

    writeFileSync(join(root, 'b.txt'), 'new\n')
    await stageFile(root, 'b.txt')
    await unstageFile(root, undefined)
    status = await repoStatus(root)
    assert.equal(status.staged, 0)
    assert.equal(status.untracked, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('commit writes a short sha and clears the index', async () => {
  const root = repository()
  try {
    writeFileSync(join(root, 'a.txt'), 'two\n')
    await stageFile(root, 'a.txt')
    const result = await commitRepo(root, { message: 'change a' })
    assert.equal(result.ok, true)
    assert.match(result.commit, /^[0-9a-f]{7}$/)
    assert.equal(result.status.staged, 0)
    assert.equal(git(root, ['log', '-1', '--format=%s']).trim(), 'change a')
    await assert.rejects(() => commitRepo(root, { message: 'nothing' }), error => error.status === 409)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('revert restores a tracked file and removes a new one', async () => {
  const root = repository()
  try {
    writeFileSync(join(root, 'a.txt'), 'changed\n')
    await revertFile(root, 'a.txt')
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'one\n')

    writeFileSync(join(root, 'new.txt'), 'new\n')
    await revertFile(root, 'new.txt')
    assert.equal(existsSync(join(root, 'new.txt')), false)

    writeFileSync(join(root, 'staged.txt'), 'staged\n')
    await stageFile(root, 'staged.txt')
    await revertFile(root, 'staged.txt')
    assert.equal(existsSync(join(root, 'staged.txt')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('write paths refuse directories, .git and ignored files', async () => {
  const root = repository()
  try {
    mkdirSync(join(root, 'secretdir'))
    writeFileSync(join(root, 'secretdir', '.env'), 'SECRET=1\n')
    writeFileSync(join(root, 'secretdir', 'note.txt'), 'note\n')
    await assert.rejects(() => stageFile(root, 'secretdir'), error => error.status === 400)
    assert.equal((await repoStatus(root)).staged, 0)
    await assert.rejects(() => revertFile(root, '.git/HEAD'), error => error.status === 403)

    writeFileSync(join(root, '.gitignore'), 'ignored.txt\n')
    await stageFile(root, '.gitignore')
    await commitRepo(root, { message: 'ignore' })
    writeFileSync(join(root, 'ignored.txt'), 'keep me\n')
    await assert.rejects(() => revertFile(root, 'ignored.txt'), error => error.status === 409)
    assert.equal(existsSync(join(root, 'ignored.txt')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an unresolved conflict refuses commit with 409', async () => {
  const root = repository()
  try {
    git(root, ['branch', 'other'])
    writeFileSync(join(root, 'a.txt'), 'main\n')
    await stageFile(root, 'a.txt')
    await commitRepo(root, { message: 'main side' })
    git(root, ['switch', '-q', 'other'])
    writeFileSync(join(root, 'a.txt'), 'other\n')
    git(root, ['add', 'a.txt'])
    git(root, [...IDENTITY, 'commit', '-qm', 'other side'])
    git(root, ['switch', '-q', 'main'])
    assert.throws(() => git(root, ['merge', 'other']))
    await assert.rejects(() => commitRepo(root, { message: 'merge' }), error => error.status === 409)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('push sets origin as the upstream and sends the new commit', async () => {
  const root = repository()
  const remote = mkdtempSync(join(tmpdir(), 'hermes-git-remote-'))
  try {
    git(remote, ['init', '-q', '--bare'])
    git(root, ['remote', 'add', 'origin', remote])
    git(root, ['config', 'push.default', 'matching'])
    git(root, ['branch', 'feature'])
    const first = await pushRepo(root)
    assert.equal(first.ok, true)
    assert.equal(git(remote, ['rev-parse', 'main']).trim(), git(root, ['rev-parse', 'main']).trim())

    writeFileSync(join(root, 'b.txt'), 'two\n')
    await stageFile(root, 'b.txt')
    await commitRepo(root, { message: 'add b' })
    await pushRepo(root)
    assert.equal(git(remote, ['rev-parse', 'main']).trim(), git(root, ['rev-parse', 'main']).trim())
    // Explicit main:main means push.default=matching never sends the other local branch.
    assert.throws(() => git(remote, ['rev-parse', 'feature']))
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

test('switchBranch moves the working tree and commitContext reports the staged diff', async () => {
  const root = repository()
  try {
    git(root, ['branch', 'feature'])
    const switched = await switchBranch(root, 'feature')
    assert.equal(switched.ok, true)
    assert.equal(switched.status.branch, 'feature')
    assert.ok(switched.branches.some(row => row.name === 'feature'))

    writeFileSync(join(root, 'a.txt'), 'staged\n')
    await stageFile(root, 'a.txt')
    const context = await commitContext(root)
    assert.match(context.diff, /staged/)
    assert.equal(context.branch, 'feature')

    // A staged credential is never sent to the message helper.
    writeFileSync(join(root, '.env'), 'SECRET=1\n')
    git(root, ['add', '-f', '.env'])
    const fenced = await commitContext(root)
    assert.equal(fenced.diff.includes('SECRET=1'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('push honours an upstream remote whose name contains a slash', async () => {
  const root = repository()
  const remote = mkdtempSync(join(tmpdir(), 'hermes-git-slash-remote-'))
  try {
    git(remote, ['init', '-q', '--bare'])
    git(root, ['remote', 'add', 'team/origin', remote])
    // Seed and fetch so `@{u}` reads `team/origin/main`; splitting that at the
    // first slash names the remote `team`, which does not exist.
    git(root, ['push', remote, 'main:refs/heads/main'])
    git(root, ['config', 'branch.main.remote', 'team/origin'])
    git(root, ['config', 'branch.main.merge', 'refs/heads/main'])
    git(root, ['fetch', '-q', 'team/origin'])
    assert.equal(git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim(), 'team/origin/main')

    const pushed = await pushRepo(root)
    assert.equal(pushed.ok, true)
    assert.equal(git(remote, ['rev-parse', 'main']).trim(), git(root, ['rev-parse', 'main']).trim())
    // The configured upstream is kept, not rewritten to a guessed remote.
    assert.equal(git(root, ['config', '--get', 'branch.main.remote']).trim(), 'team/origin')
    assert.equal(git(root, ['config', '--get', 'branch.main.merge']).trim(), 'refs/heads/main')

    // A later push sends the new commit to the same slash-named remote.
    writeFileSync(join(root, 'b.txt'), 'two\n')
    await stageFile(root, 'b.txt')
    await commitRepo(root, { message: 'add b' })
    await pushRepo(root)
    assert.equal(git(remote, ['rev-parse', 'main']).trim(), git(root, ['rev-parse', 'main']).trim())
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

test('pushRemote wins when the upstream remote is another remote', async () => {
  const root = repository()
  const upstream = mkdtempSync(join(tmpdir(), 'hermes-git-upstream-'))
  const fork = mkdtempSync(join(tmpdir(), 'hermes-git-fork-'))
  try {
    git(upstream, ['init', '-q', '--bare'])
    git(fork, ['init', '-q', '--bare'])
    git(root, ['remote', 'add', 'up', upstream])
    git(root, ['remote', 'add', 'fork', fork])
    // Seed `up` so `@{u}` is `up/main`, then make the push remote another one.
    const seed = git(root, ['rev-parse', 'main']).trim()
    git(root, ['push', upstream, 'main:refs/heads/main'])
    git(root, ['config', 'branch.main.remote', 'up'])
    git(root, ['config', 'branch.main.merge', 'refs/heads/main'])
    git(root, ['config', 'branch.main.pushRemote', 'fork'])
    // A site-wide default must not outrank the branch's pushRemote either.
    git(root, ['config', 'remote.pushDefault', 'up'])
    git(root, ['fetch', '-q', 'up'])
    assert.equal(git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim(), 'up/main')

    writeFileSync(join(root, 'b.txt'), 'two\n')
    await stageFile(root, 'b.txt')
    await commitRepo(root, { message: 'add b' })
    const head = git(root, ['rev-parse', 'main']).trim()
    assert.notEqual(head, seed)

    const pushed = await pushRepo(root)
    assert.equal(pushed.ok, true)
    // pushRemote wins over the upstream remote, and the upstream pair stays put.
    assert.equal(git(fork, ['rev-parse', 'main']).trim(), head)
    assert.equal(git(upstream, ['rev-parse', 'main']).trim(), seed)
    assert.equal(git(root, ['config', '--get', 'branch.main.remote']).trim(), 'up')
    assert.equal(git(root, ['config', '--get', 'branch.main.merge']).trim(), 'refs/heads/main')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(upstream, { recursive: true, force: true })
    rmSync(fork, { recursive: true, force: true })
  }
})

test('remote.pushDefault is used when the branch sets no pushRemote', async () => {
  const root = repository()
  const upstream = mkdtempSync(join(tmpdir(), 'hermes-git-default-up-'))
  const shared = mkdtempSync(join(tmpdir(), 'hermes-git-default-push-'))
  try {
    git(upstream, ['init', '-q', '--bare'])
    git(shared, ['init', '-q', '--bare'])
    git(root, ['remote', 'add', 'origin', upstream])
    git(root, ['remote', 'add', 'shared', shared])
    const seed = git(root, ['rev-parse', 'main']).trim()
    git(root, ['push', upstream, 'main:refs/heads/main'])
    git(root, ['config', 'branch.main.remote', 'origin'])
    git(root, ['config', 'branch.main.merge', 'refs/heads/main'])
    git(root, ['config', 'remote.pushDefault', 'shared'])
    git(root, ['fetch', '-q', 'origin'])
    assert.equal(git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).trim(), 'origin/main')

    writeFileSync(join(root, 'b.txt'), 'two\n')
    await stageFile(root, 'b.txt')
    await commitRepo(root, { message: 'add b' })
    const head = git(root, ['rev-parse', 'main']).trim()

    const pushed = await pushRepo(root)
    assert.equal(pushed.ok, true)
    // remote.pushDefault takes the push; the upstream remote only keeps the seed.
    assert.equal(git(shared, ['rev-parse', 'main']).trim(), head)
    assert.equal(git(upstream, ['rev-parse', 'main']).trim(), seed)
    assert.equal(git(root, ['config', '--get', 'branch.main.remote']).trim(), 'origin')
    assert.equal(git(root, ['config', '--get', 'remote.pushDefault']).trim(), 'shared')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(upstream, { recursive: true, force: true })
    rmSync(shared, { recursive: true, force: true })
  }
})

test('a configured push remote cannot smuggle a git option', async () => {
  const root = repository()
  try {
    git(root, ['config', 'branch.main.pushRemote', '--force'])
    await assert.rejects(() => pushRepo(root), error => error.status === 400 && /invalid push remote/.test(error.detail))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an untracked directory lists its files, and one of them stages', async () => {
  const root = repository()
  try {
    mkdirSync(join(root, 'notes'))
    writeFileSync(join(root, 'notes', 'one.txt'), 'one\n')
    writeFileSync(join(root, 'notes', 'two.txt'), 'two\n')
    writeFileSync(join(root, 'notes', '.env'), 'SECRET=1\n')

    const status = await repoStatus(root)
    const paths = status.files.map(file => file.path).sort()
    // Per-file rows, not the single collapsed `notes/` directory row...
    assert.deepEqual(paths, ['notes/one.txt', 'notes/two.txt'])
    assert.equal(status.untracked, 2)
    // ...and the credential filter still hides a file inside the new directory.
    assert.equal(paths.some(path => path.includes('.env')), false)

    const changes = await reviewList(root, 'uncommitted')
    assert.deepEqual(changes.files.map(row => row.path).sort(), ['notes/one.txt', 'notes/two.txt'])
    assert.equal(changes.files.every(row => row.status === '?'), true)

    // The one-file write guard accepts a row from that list.
    await stageFile(root, 'notes/one.txt')
    assert.equal(git(root, ['diff', '--cached', '--name-only']).trim(), 'notes/one.txt')
    const staged = await repoStatus(root)
    assert.equal(staged.staged, 1)
    assert.equal(staged.untracked, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * A repository on a feature branch whose origin names github.com but pushes to
 * a local bare repository, so a push is real and gh sees a GitHub host.
 * @returns {{root: string, bare: string, cleanup: () => void}} fixture.
 */
function githubRepository() {
  const root = repository()
  const bare = mkdtempSync(join(tmpdir(), 'hermes-git-pr-bare-'))
  git(bare, ['init', '-q', '--bare'])
  git(root, ['remote', 'add', 'origin', 'https://github.com/o/r.git'])
  git(root, ['config', 'remote.origin.pushurl', bare])
  git(root, ['push', '-q', 'origin', 'main:main'])
  git(root, ['switch', '-q', '-c', 'feature'])
  writeFileSync(join(root, 'f.txt'), 'feature\n')
  git(root, ['add', '.'])
  git(root, [...IDENTITY, 'commit', '-qm', 'add feature'])
  return {
    root,
    bare,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true })
      rmSync(bare, { recursive: true, force: true })
    },
  }
}

test('remoteHostOf reads https, ssh and scp remotes, and nothing from a path', () => {
  assert.equal(remoteHostOf('https://github.com/o/r.git'), 'github.com')
  assert.equal(remoteHostOf('https://user:secret@GHE.example.com/o/r'), 'ghe.example.com')
  assert.equal(remoteHostOf('ssh://git@github.com:22/o/r.git'), 'github.com')
  assert.equal(remoteHostOf('git@github.com:o/r.git'), 'github.com')
  assert.equal(remoteHostOf('/srv/git/r.git'), null)
  assert.equal(remoteHostOf('file:///srv/git/r.git'), null)
  assert.equal(remoteHostOf('-oProxyCommand=x:o/r'), null)
  assert.equal(remoteHostOf(''), null)
})

test('redactGhText strips token values, token shapes, token lines, URL credentials and paths', () => {
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'plain-secret-value-123'
  try {
    const text = redactGhText([
      'failed with plain-secret-value-123',
      'token ghp_' + 'a'.repeat(36) + ' and github_pat_' + 'b'.repeat(40),
      'The value of the GH_TOKEN environment variable is being used for authentication.',
      'remote https://x-access-token:abc@github.com/o/r.git',
      'in /work/repo/sub',
    ].join('\n'), '/work/repo')
    assert.doesNotMatch(text, /plain-secret-value-123|ghp_a|github_pat_b|GH_TOKEN|abc@/)
    assert.match(text, /\[redacted\]/)
    assert.match(text, /https:\/\/github\.com\/o\/r\.git/)
    assert.match(text, /in \.\/sub/)
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
  }
})

test('ship-info reports gh readiness and the branch pull request from gh', async () => {
  const fixture = githubRepository()
  const gh = installFakeGh()
  try {
    // Signed in, no pull request yet: the app may offer Create Pull Request.
    assert.deepEqual(await shipInfo(fixture.root), { ghReady: true, pr: null })
    assert.ok(gh.calls().some(call => call.startsWith('auth status --hostname github.com|')))
    assert.ok(gh.calls().some(call => call.startsWith('pr view --json number,url,state')))

    writeFileSync(join(gh.dir, 'pr.json'), JSON.stringify({
      number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', title: 'Add feature',
      isDraft: false, baseRefName: 'main', headRefName: 'feature',
    }))
    const info = await shipInfo(fixture.root)
    assert.equal(info.ghReady, true)
    assert.deepEqual(
      { number: info.pr.number, url: info.pr.url, state: info.pr.state },
      { number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN' },
    )

    // A link the app would not open is no pull request.
    writeFileSync(join(gh.dir, 'pr.json'), JSON.stringify({ number: 7, url: 'javascript:alert(1)', state: 'OPEN' }))
    assert.equal((await shipInfo(fixture.root)).pr, null)

    // Not signed in: not ready, and no pull request is looked up.
    writeFileSync(join(gh.dir, 'auth-fail'), '')
    const views = gh.calls().filter(call => call.startsWith('pr view')).length
    assert.deepEqual(await shipInfo(fixture.root), { ghReady: false, pr: null })
    assert.equal(gh.calls().filter(call => call.startsWith('pr view')).length, views)
    assert.deepEqual(await ghAuthStatus(fixture.root, 'feature'), { available: true, authenticated: false, host: 'github.com' })
  } finally {
    gh.restore()
    fixture.cleanup()
  }
})

test('ship-info says gh is not ready when gh is missing or the remote has no host', async () => {
  const fixture = githubRepository()
  const missing = installFakeGh({ missing: true })
  try {
    assert.deepEqual(await shipInfo(fixture.root), { ghReady: false, pr: null })
    assert.deepEqual(await ghAuthStatus(fixture.root, 'feature'), { available: false, authenticated: false, host: 'github.com' })
  } finally {
    missing.restore()
  }
  const gh = installFakeGh()
  try {
    git(fixture.root, ['config', 'remote.origin.url', fixture.bare])
    assert.deepEqual(await shipInfo(fixture.root), { ghReady: false, pr: null })
  } finally {
    gh.restore()
    fixture.cleanup()
  }
})

test('create-pr pushes the branch, then runs gh pr create --fill in the repository', async () => {
  const fixture = githubRepository()
  const gh = installFakeGh()
  const before = process.env.GH_REPO
  process.env.GH_REPO = 'someone/else'
  try {
    const result = await createPullRequest(fixture.root)
    assert.deepEqual(result, { ok: true, url: 'https://github.com/o/r/pull/12' })
    // The branch reached the remote, and -u recorded the upstream.
    assert.equal(git(fixture.bare, ['rev-parse', 'feature']).trim(), git(fixture.root, ['rev-parse', 'HEAD']).trim())
    assert.equal(git(fixture.root, ['config', '--get', 'branch.feature.remote']).trim(), 'origin')
    const create = gh.calls().find(call => call.startsWith('pr create'))
    assert.ok(create)
    const [args, repo, host, prompt, cwd] = create.split('|')
    assert.equal(args, 'pr create --fill --head feature')
    assert.equal(repo, 'GH_REPO=')
    assert.equal(host, 'GH_HOST=')
    assert.equal(prompt, 'PROMPT=1')
    assert.equal(cwd, 'CWD=' + realpathSync(fixture.root))
  } finally {
    if (before === undefined) delete process.env.GH_REPO
    else process.env.GH_REPO = before
    gh.restore()
    fixture.cleanup()
  }
})

test('create-pr never pushes onto the default branch a topic branch tracks', async () => {
  // `git switch -c feature origin/main` leaves feature tracking main; pushing
  // to the upstream would land the topic's commits on main.
  const fixture = githubRepository()
  const gh = installFakeGh()
  try {
    const mainBefore = git(fixture.bare, ['rev-parse', 'main']).trim()
    git(fixture.root, ['config', 'branch.feature.remote', 'origin'])
    git(fixture.root, ['config', 'branch.feature.merge', 'refs/heads/main'])
    const result = await createPullRequest(fixture.root)
    assert.equal(result.ok, true)
    assert.equal(git(fixture.bare, ['rev-parse', 'main']).trim(), mainBefore, 'main on the remote is untouched')
    assert.equal(git(fixture.bare, ['rev-parse', 'feature']).trim(), git(fixture.root, ['rev-parse', 'HEAD']).trim())
    // -u re-pointed the upstream at the pull request's branch.
    assert.equal(git(fixture.root, ['config', '--get', 'branch.feature.merge']).trim(), 'refs/heads/feature')
    assert.ok(gh.calls().some(call => call.startsWith('pr create --fill --head feature|')))
  } finally {
    gh.restore()
    fixture.cleanup()
  }
})

test('create-pr refuses the default branch, a detached HEAD and a signed-out gh', async () => {
  const fixture = githubRepository()
  const gh = installFakeGh()
  try {
    git(fixture.root, ['switch', '-q', 'main'])
    await assert.rejects(() => createPullRequest(fixture.root), error => error.status === 409 && /default branch/.test(error.detail))
    git(fixture.root, ['switch', '-q', '--detach', 'feature'])
    await assert.rejects(() => createPullRequest(fixture.root), error => error.status === 409 && /detached/.test(error.detail))
    git(fixture.root, ['switch', '-q', 'feature'])
    writeFileSync(join(gh.dir, 'auth-fail'), '')
    await assert.rejects(
      () => createPullRequest(fixture.root),
      error => error.status === 400 && error.detail === 'gh pr create failed: gh is not signed in to github.com on this host',
    )
    assert.equal(gh.calls().filter(call => call.startsWith('pr create')).length, 0)
    // Nothing was pushed by a refused request.
    assert.throws(() => git(fixture.bare, ['rev-parse', '--verify', '--quiet', 'feature']))
  } finally {
    gh.restore()
    fixture.cleanup()
  }
})

test('a gh pr create failure is a 400 detail that keeps "already exists" and drops the token and paths', async () => {
  const fixture = githubRepository()
  const gh = installFakeGh()
  const before = process.env.GH_TOKEN
  process.env.GH_TOKEN = 'ghp_' + 'z'.repeat(36)
  try {
    writeFileSync(join(gh.dir, 'create-fail'),
      'a pull request for branch "feature" into branch "main" already exists:\nhttps://github.com/o/r/pull/9')
    await assert.rejects(() => createPullRequest(fixture.root), error => {
      assert.equal(error.status, 400)
      assert.match(error.detail, /^gh pr create failed: a pull request for branch "feature" into branch "main" already exists:/)
      assert.match(error.detail, /https:\/\/github\.com\/o\/r\/pull\/9/)
      assert.doesNotMatch(error.detail, /ghp_z|zzzz/)
      assert.ok(!error.detail.includes(fixture.root) && !error.detail.includes(realpathSync(fixture.root)))
      return true
    })
  } finally {
    if (before === undefined) delete process.env.GH_TOKEN
    else process.env.GH_TOKEN = before
    gh.restore()
    fixture.cleanup()
  }
})

test('create-pr reports a missing gh before pushing', async () => {
  const fixture = githubRepository()
  const gh = installFakeGh({ missing: true })
  try {
    await assert.rejects(
      () => createPullRequest(fixture.root),
      error => error.status === 400 && error.detail === 'gh pr create failed: gh is not installed on this host',
    )
    assert.throws(() => git(fixture.bare, ['rev-parse', '--verify', '--quiet', 'feature']))
  } finally {
    gh.restore()
    fixture.cleanup()
  }
})
