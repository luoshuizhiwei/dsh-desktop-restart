/**
 * Zero-dependency deterministic client bundle assembler.
 *
 * Concatenates ordered source slices in `src/client/*.js` verbatim into
 * `lib/client.js` (preserving exact bytes/CRLF). No external bundler needed.
 *
 * Usage:
 *   node scripts/build-client.mjs          # Assemble src/client/* -> lib/client.js
 *   node scripts/build-client.mjs --check  # Verify lib/client.js matches src/client/* byte-for-byte
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
const srcDir = join(repoRoot, 'src', 'client')
const outFile = join(repoRoot, 'lib', 'client.js')

export const CLIENT_PARTS = Object.freeze([
  '01-shell.js',
  '02-constants.js',
  '03-i18n.js',
  '04-helpers.js',
  '05-prefs.js',
  '06-theme-claude.js',
  '07-styles.js',
  '08-host-api.js',
  '09-state-core.js',
  '10-store.js',
  '11-widgets.js',
  '12-apply-core.js',
  '13-views-actions.js',
  '14-views-entries.js',
  '15-views-panel.js',
  '16-views-behavior.js',
  '16b-calendar-plans.js',
  '17-views-maintenance.js',
  '18-views-sweep.js',
  '19-views-settings.js',
  '20-account-menu.js',
  '21-entry-registry.js',
])

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function assembleClient() {
  if (!existsSync(srcDir)) {
    throw new Error(`src/client directory missing: ${srcDir}`)
  }
  const actualFiles = readdirSync(srcDir).filter((name) => name.endsWith('.js')).sort()
  const expectedFiles = [...CLIENT_PARTS].sort()
  const missing = expectedFiles.filter((name) => !actualFiles.includes(name))
  const extra = actualFiles.filter((name) => !expectedFiles.includes(name))
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `src/client/*.js mismatch — missing: [${missing.join(', ')}], extra: [${extra.join(', ')}]`,
    )
  }
  const buffers = CLIENT_PARTS.map((name) => readFileSync(join(srcDir, name)))
  const combined = Buffer.concat(buffers)
  return { buffer: combined, parts: CLIENT_PARTS.length, hash: sha256(combined) }
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
if (isMain) {
  const checkOnly = process.argv.includes('--check')
  const { buffer, parts, hash } = assembleClient()
  if (checkOnly) {
    if (!existsSync(outFile)) {
      console.error(`client build check FAILED: missing ${outFile}`)
      process.exit(1)
    }
    const existing = readFileSync(outFile)
    if (Buffer.compare(existing, buffer) !== 0) {
      console.error(
        `client build check FAILED: lib/client.js (${sha256(existing).slice(0, 12)}) != assembled src/client/* (${hash.slice(0, 12)}). Run: npm run build:client`,
      )
      process.exit(1)
    }
    console.log(`client build check passed: ${parts} parts, ${buffer.length} bytes, sha256=${hash.slice(0, 12)}`)
  } else {
    writeFileSync(outFile, buffer)
    console.log(`built lib/client.js: ${parts} parts, ${buffer.length} bytes, sha256=${hash.slice(0, 12)}`)
  }
}
