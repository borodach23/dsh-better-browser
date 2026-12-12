#!/usr/bin/env node
/**
 * Runs test/*.test.mjs with the built-in test runner. Modules in test/support are helpers, and
 * Node 20 neither expands globs nor skips helpers inside test/, so the files are listed here.
 * Extra arguments go to `node --test`, e.g. `npm test -- --test-name-pattern=Chrome`.
 */
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const files = readdirSync(join(root, 'test'))
  .filter(name => name.endsWith('.test.mjs'))
  .sort()
  .map(name => join('test', name))

const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: root, stdio: 'inherit' })
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
