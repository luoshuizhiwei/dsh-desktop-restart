/**
 * 宿主环境路径、profile 身份与桌面目标探测（无横向子模块依赖）。
 */

import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

/**
 * Electron 的 `userData` 根目录（Cookie 数据库所在处），按平台不同：
 *   · Windows：`%APPDATA%\@deepseek-ai\dsh-desktop`，Cookie 在 `Network\Cookies`
 *   · macOS：`~/Library/Application Support/@deepseek-ai/dsh-desktop`，Cookie 在根下的 `Cookies`
 * 读不出来返回 null，调用方据此跳过 Cookie 体检（这是可选能力，不影响重启本身）。
 * @returns {string | null} 绝对路径，或 null。
 */
export function desktopUserDataDir() {
  if (process.platform === 'win32') {
    return process.env.APPDATA ? join(process.env.APPDATA, '@deepseek-ai', 'dsh-desktop') : null
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', '@deepseek-ai', 'dsh-desktop')
  }
  return null
}

/** 计算 profile 目录的稳定 sha256 身份键。 */
export function profileIdentity(profileDir) {
  const identity = typeof profileDir === 'string' ? profileDir.replaceAll('\\', '/').toLowerCase() : ''
  return createHash('sha256').update(identity).digest('hex')
}

/**
 * 一个目录是不是可用的 profile 目录。
 *
 * 只认同时具备 `package.json` 与 `node_modules` 的目录：桌面宿主把它当
 * argv 传进来，`dsh web` 下同样的位置是别的东西，猜错就会去读错文件。
 * @param {unknown} candidate - 待检查的路径。
 * @returns {string | null} 可用时返回该路径，否则 null。
 */
export function validProfileDir(candidate) {
  if (typeof candidate !== 'string' || candidate === '') return null
  try {
    if (!statSync(candidate).isDirectory()) return null
    if (!existsSync(join(candidate, 'package.json'))) return null
    if (!existsSync(join(candidate, 'node_modules'))) return null
    return candidate
  } catch {
    return null
  }
}

/**
 * 定位当前 profile 目录（用于查「有没有安装正在进行」与设置隔离）。
 * @param {string} dshHome - DSH_HOME 根目录。
 * @returns {string | null} 目录，或 null（定位不到时守卫静默跳过）。
 */
export function resolveProfileDir(dshHome) {
  return validProfileDir(process.env.DSH_PROFILE_DIR)
    ?? validProfileDir(process.argv[3])
    ?? validProfileDir(join(dshHome, 'profiles', 'desktop'))
}

/**
 * 判断当前 host 是否跑在 Electron 桌面壳下，并取出重启所需的目标。
 *
 * 判据全部来自进程本身，不依赖任何环境变量约定：
 * - `ELECTRON_RUN_AS_NODE=1`：说明这个「node」其实是一个 Electron 可执行文件；
 * - `process.execPath` 的 basename 不是 node：排除普通的 Node 宿主；
 * - `process.ppid` 是主进程：桌面壳 spawn host 时就是父子关系。
 *
 * 任何一条不成立都返回 null，插件于是只注册状态路由、拒绝重启，绝不误杀进程。
 * @returns {{ mainPid: number, exe: string, hostPid: number } | null} 重启目标，或 null。
 */
export function desktopTarget() {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') return null
  const exe = process.execPath
  if (typeof exe !== 'string' || exe === '') return null
  const name = basename(exe).toLowerCase()
  if (name === 'node' || name === 'node.exe') return null
  const mainPid = process.ppid
  if (!Number.isInteger(mainPid) || mainPid <= 1) return null
  return { mainPid, exe, hostPid: process.pid }
}
