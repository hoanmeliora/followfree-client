// Cross-platform test runner: Windows cmd.exe does not expand `*` globs and
// Node 20 does not expand them either, so resolve test files explicitly.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const testDir = 'tests'
const files = readdirSync(testDir)
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => join(testDir, name))

if (files.length === 0) {
  console.error(`[run-tests] No *.test.mjs files found in ${testDir}/`)
  process.exit(1)
}

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
process.exit(result.status ?? 1)
