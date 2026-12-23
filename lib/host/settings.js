// 宿主侧插件设置读写与入口开关规范化（从 lib/index.js 抽出）。
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 每个入口的开关名。 */
export const ENTRY_KEYS = ['panel', 'footer', 'header', 'command', 'settingsRow', 'accountMenu', 'headerRefresh']

/** 从 config 与已保存覆盖中合并出每个入口的开关。 */
export function readEntries(config = {}, stored = {}) {
  const entries = {}
  const overrides = stored !== null && typeof stored === 'object' ? stored : {}
  for (const key of ENTRY_KEYS) {
    if (typeof overrides[key] === 'boolean') { entries[key] = overrides[key]; continue }
    entries[key] = (key === 'headerRefresh' || key === 'settingsRow') ? config[key] === true : config[key] !== false
  }
  return entries
}

/** settings.entries 规范化：非空普通对象才有效；缺失/null/{} 一律 null。 */
export function persistedEntriesOf({ entries }) {
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return null
  return Object.keys(entries).length > 0 ? entries : null
}

/** 读插件自己的设置文件。 */
export function readSettingsFromFile(file, strict = false) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('invalid settings document')
    return parsed
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error
    return {}
  }
}

/** 合并写插件设置（临时文件 + 改名）。 */
export function writeSettingsCheckedToFile(patch, file) {
  try {
    const current = readSettingsFromFile(file, true)
    const next = { ...current, ...(typeof patch === 'function' ? patch(current) : patch) }
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return { ok: true, value: next }
  } catch (error) {
    return { ok: false, value: readSettingsFromFile(file), error }
  }
}
