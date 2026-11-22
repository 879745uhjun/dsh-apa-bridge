// Syntax gate: linked plugins are production, so a broken entry must fail here.
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const files = ['index.js']
for (const dir of ['lib', 'test', 'scripts']) {
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.js') || name.endsWith('.mjs')) files.push(join(dir, name))
    }
  } catch {
    /* the directory is optional */
  }
}

let failed = 0
for (const file of files) {
  try {
    statSync(file)
  } catch {
    continue
  }
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (error) {
    failed += 1
    console.error(`syntax error in ${file}`)
    console.error(error.stderr?.toString() ?? error.message)
  }
}
if (failed > 0) process.exit(1)
console.log(`syntax check passed: ${files.length} files`)
