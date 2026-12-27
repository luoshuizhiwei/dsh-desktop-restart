'use strict'

/**
 * helper 基础纯工具层（零子模块依赖）：
 * 路径归一化与 Windows / POSIX 命令行分词。
 */

const WINDOWS = process.platform === 'win32'

/** 比较路径时统一分隔符、大小写与尾部分隔符。 */
function normalizePath(value) {
  const text = String(value ?? '')
  // POSIX 用 '/' 作分隔符；Windows 归一成反斜杠。两者都去掉尾部同类分隔符并忽略大小写
  // （macOS 默认 HFS+/APFS 大小写不敏感，与 Windows 的语义一致）。
  if (WINDOWS) return text.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
  return text.replace(/\/+$/u, '').toLowerCase()
}

/**
 * 按 Windows 的规则把命令行拆成参数。
 *
 * 只需要处理常见的两种写法：引号包裹、以及引号里的 `\"`。刻意不实现完整的
 * 反斜杠连写规则 —— 遇到 `\"` 时调用方会直接放弃复用原始参数（见
 * `relaunchArgsFrom`），所以这里不需要为罕见形态承担有损解析的风险。
 * @param {string} text - 命令行原文。
 * @returns {string[]} 参数列表（含第 0 个可执行文件）。
 */
function tokenizeCommandLine(text) {
  const tokens = []
  let current = ''
  let started = false
  let inQuotes = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\' && text[index + 1] === '"') {
      current += '"'
      started = true
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = !inQuotes
      started = true
      continue
    }
    if (!inQuotes && (char === ' ' || char === '\t')) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * 按 POSIX 常见规则把一段参数串拆开：空白分隔，单/双引号内的空白保留并去掉引号。
 * 只覆盖重启需要复原的常见形态（`--user-data-dir=/x`、带引号的单个参数）。
 * @param {string} text - 参数串（不含 argv[0]）。
 * @returns {string[]} 参数列表。
 */
function tokenizePosix(text) {
  const out = []
  let current = ''
  let quote = null
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === ' ' || char === '\t') {
      if (current !== '') { out.push(current); current = '' }
      continue
    }
    current += char
  }
  if (current !== '') out.push(current)
  return out
}

module.exports = {
  normalizePath,
  tokenizeCommandLine,
  tokenizePosix,
}
