// Cross-platform sequential test runner:
// 1) Windows cmd.exe and Node 20/22 do not expand `*` globs in package scripts.
// 2) Running each test file sequentially avoids intermittent parallel IPC/worker crashes
//    of `node --test` on Windows GitHub Actions runners and pinpoints any failing file.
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

for (const file of files) {
  console.log(`\n[run-tests] Running ${file} ...`)
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', file], {
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(`[run-tests] Failed to spawn test process for ${file}:`, result.error)
    process.exit(1)
  }
  if ((result.status ?? 1) !== 0) {
    console.error(`[run-tests] Test file failed: ${file} (exit code ${result.status ?? 1})`)
    process.exit(result.status ?? 1)
  }
}

console.log(`\n[run-tests] All ${files.length} test files passed.`)
