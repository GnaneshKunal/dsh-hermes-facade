/**
 * A stand-in for the GitHub CLI, for the pull-request tests.
 *
 * The facade runs `gh` from PATH, so a test puts this script's directory first
 * on `process.env.PATH`. The script never reaches the network: it records each
 * call (arguments, and the environment variables the facade must set or strip)
 * and answers from files the test writes in its directory:
 *
 * - `auth-fail`   present → `gh auth status` exits 1 (not signed in);
 * - `pr.json`     present → `gh pr view --json …` prints it, else "no pull requests found";
 * - `create-fail` present → `gh pr create` prints it on stderr, plus the
 *   `GH_TOKEN` value and its working directory (to prove both are redacted),
 *   and exits 1; else it prints a new pull request URL.
 *
 * @module dsh-hermes-facade/test/fake-gh
 */

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The shell script, with its own directory baked in.
 * @param {string} dir fake gh directory.
 * @returns {string} script.
 */
function script(dir) {
  return `#!/bin/sh
D='${dir}'
printf '%s|GH_REPO=%s|GH_HOST=%s|PROMPT=%s|CWD=%s\\n' "$*" "$GH_REPO" "$GH_HOST" "$GH_PROMPT_DISABLED" "$PWD" >> "$D/calls.log"
case "$1 $2" in
  "auth status")
    if [ -f "$D/auth-fail" ]; then echo "You are not logged into any GitHub hosts. To log in, run: gh auth login" >&2; exit 1; fi
    echo "$4"; echo "  Logged in to $4 account test (GH_TOKEN)"; exit 0 ;;
  "pr view")
    if [ -f "$D/pr.json" ]; then cat "$D/pr.json"; exit 0; fi
    echo 'no pull requests found for branch "feature"' >&2; exit 1 ;;
  "pr create")
    if [ -f "$D/create-fail" ]; then cat "$D/create-fail" >&2; printf '\\ntoken %s in %s\\n' "$GH_TOKEN" "$PWD" >&2; exit 1; fi
    echo "Creating pull request for feature into main in o/r"; echo; echo "https://github.com/o/r/pull/12"; exit 0 ;;
esac
echo "fake gh: unexpected $*" >&2
exit 2
`
}

/**
 * Install a fake gh first on PATH. Call `restore()` when the test ends.
 * @param {{missing?: boolean}} [options] `missing`: a PATH with git but no gh.
 * @returns {{dir: string, calls: () => string[], restore: () => void}} fake.
 */
export function installFakeGh({ missing = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-fake-gh-'))
  const before = process.env.PATH
  if (missing) {
    // Only git is reachable, so `gh` is ENOENT.
    const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    symlinkSync(git, join(dir, 'git'))
    process.env.PATH = dir
  } else {
    writeFileSync(join(dir, 'gh'), script(dir))
    chmodSync(join(dir, 'gh'), 0o755)
    process.env.PATH = dir + ':' + before
  }
  return {
    dir,
    calls: () => {
      const log = join(dir, 'calls.log')
      return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
    },
    restore: () => {
      process.env.PATH = before
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
