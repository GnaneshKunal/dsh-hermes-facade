#!/usr/bin/env node
/**
 * Set the facade password: the one Hermex, Redde and the Hermes app sign in
 * with. Only its scrypt hash is stored; the running facade reads it on the
 * next sign-in, so no restart is needed. Signed-in phones stay signed in.
 *
 *   npm run set-password                 make a new random password and print it once
 *   npm run set-password -- --stdin      read the password from stdin
 *   npm run set-password -- --dir PATH   another state directory
 *
 * @module dsh-hermes-facade/scripts/set-password
 */

import { readFileSync } from 'node:fs'
import { generatePassword, writePassword } from '../src/auth.mjs'
import { stateDir } from '../src/config.mjs'

const args = process.argv.slice(2)
const dirAt = args.indexOf('--dir')
const dir = stateDir(dirAt >= 0 ? args[dirAt + 1] : undefined)
const fromStdin = args.includes('--stdin')

let password
if (fromStdin) {
  password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  if (password.length < 8) {
    process.stderr.write('set-password: the password needs at least 8 characters\n')
    process.exit(1)
  }
} else {
  password = generatePassword()
}

writePassword(dir, password)
process.stdout.write('hermes-facade: password stored hashed at ' + dir + '/password.json\n')
if (!fromStdin) process.stdout.write('hermes-facade: new password = ' + password + '\n')
