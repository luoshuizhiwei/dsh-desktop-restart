'use strict'

const { execFile, execFileSync, spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const WINDOWS = process.platform === 'win32'
const PROCESS_QUERY_TIMEOUT_MS = 8000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 等新实例的窗口出现，**只起一个 powershell**，在它内部轮询（2026-11-30）。
 *
 * 第一版每 300ms 起一个 powershell（每次要一两秒），把时间轴拉长了；现在一次进程内部
 * `Stopwatch` 循环，误差几十毫秒。
 *
 * 超时给到 **60 秒**：真机实测（2026-11-30 20:33）这台机器上宿主就要 17 秒才就绪，
 * 而主窗口是**在宿主就绪之后**才创建的 —— 20 秒的窗口根本没等到它，于是那条记录
 * 什么都没写上。宁可等久一点，也不能把「窗口出现」漏成一个空字段。
 * @param {number} pid - 新实例 pid。
 * @param {number} [timeoutMs] - 最长等多久。
 * @returns {Promise<{elapsedMs: number, handle: number, startedAt: number} | null>} 句柄出现时给出耗时；等不到或问不出来给 null。
 */
function waitForWindowShown(pid, timeoutMs = 60000) {
  const safePid = Number(pid)
  if (!Number.isInteger(safePid) || safePid <= 1) return Promise.resolve(null)
  if (!WINDOWS) return waitForWindowShownPosix(safePid, timeoutMs)
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$sw=[Diagnostics.Stopwatch]::StartNew()",
    "$h=0",
    `while ($sw.ElapsedMilliseconds -lt ${String(Math.max(1000, Math.round(timeoutMs)))}) {`,
    `  $p = Get-Process -Id ${String(safePid)} -ErrorAction SilentlyContinue`,
    "  if ($p -ne $null) { $h = [int64]$p.MainWindowHandle }",
    "  if ($h -ne 0) { break }",
    "  Start-Sleep -Milliseconds 100",
    "}",
    "[Console]::Out.Write('{\"elapsedMs\":' + [int64]$sw.ElapsedMilliseconds + ',\"handle\":' + $h + '}')",
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const startedAt = Date.now()
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: Math.max(5000, Math.round(timeoutMs) + 8000),
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) { resolve(null); return }
      try {
        const parsed = JSON.parse(String(stdout ?? '').trim())
        const elapsedMs = Number(parsed?.elapsedMs)
        const handle = Number(parsed?.handle)
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isFinite(handle) || handle <= 0) { resolve(null); return }
        resolve({ elapsedMs, handle, startedAt })
      } catch { resolve(null) }
    })
  })
}

/**
 * macOS：等新实例的窗口出现（无辅助功能权限的替代判据）。
 *
 * Windows 用 `MainWindowHandle` 判断窗口；macOS 上等价信息要「辅助功能」权限，
 * 后台 helper 没有、也不该去申请。这里退一步用 Electron 的可观测事实：
 * **主窗口渲染进程**（`DeepSeek Harness Helper (Renderer)`，parent 为主进程）一旦
 * 出现，就说明窗口正在被创建。判据取自 ps，无需任何授权，且「问不出来」时返回
 * null（不编数字），与 Windows 侧同一纪律。开销远小于每 300ms 起 PowerShell：
 * 单次 ps 约十几毫秒。
 * @param {number} pid - 新实例主进程 pid。
 * @param {number} [timeoutMs] - 最长等多久。
 * @returns {Promise<{elapsedMs: number, handle: number, startedAt: number} | null>}
 */
async function waitForWindowShownPosix(pid, timeoutMs = 60000) {
  const startedAt = Date.now()
  const budget = Math.max(1000, Math.round(timeoutMs))
  const hasRenderer = () => {
    try {
      const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
        encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
      })
      for (const line of out.split('\n')) {
        const m = /^\s*\d+\s+(\d+)\s+(.+)$/u.exec(line)
        if (m === null || Number(m[1]) !== pid) continue
        const comm = m[2]
        const base = comm.includes('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm
        if (/Helper \(Renderer\)/u.test(base)) return true
      }
      return false
    } catch {
      return null // 问不出来：与 Windows 的「null 表示没法确认」对齐
    }
  }
  while (Date.now() - startedAt < budget) {
    const shown = hasRenderer()
    if (shown === null) return null
    if (shown === true) return { elapsedMs: Date.now() - startedAt, handle: 1, startedAt }
    await sleep(250)
  }
  return null
}

/**
 * 2026-11-07 事故改进：unknown 收尾时核查新实例的窗口。
 *
 * 查主窗口句柄并尽力把窗口带回前台（SW_RESTORE + SetForegroundWindow）。
 * Windows 对后台进程抢前台有锁定限制，SetForegroundWindow 失败是常态；
 * ShowWindow(SW_RESTORE) 通常仍能把最小化/被遮挡的窗口还原到可见状态。
 * 任何失败都返回 null —— 「问不出来」不等于没有（与进程查询同一原则）。
 * @param {number} pid - 新实例主进程 PID。
 * @returns {{ handle: number, foreground: boolean } | null} 窗口探测结果，或 null。
 */
function probeRelaunchWindow(pid) {
  const safePid = Number(pid)
  if (!Number.isInteger(safePid) || safePid <= 1) return null
  if (!WINDOWS) return probeRelaunchWindowPosix(safePid)
  const script = [
    "$ErrorActionPreference='Stop'",
    `$p = Get-Process -Id ${String(safePid)} -ErrorAction Stop`,
    "$h = [int64]$p.MainWindowHandle",
    "if ($h -eq 0) { [Console]::Out.Write('{\"handle\":0,\"foreground\":false}'); exit }",
    "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public static class DshRestartForeground { [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int cmd); }'",
    "[DshRestartForeground]::ShowWindow([IntPtr]$h, 9) | Out-Null",
    "$raised = [DshRestartForeground]::SetForegroundWindow([IntPtr]$h)",
    "[Console]::Out.Write('{\"handle\":' + $h + ',\"foreground\":' + ($raised.ToString().ToLower()) + '}')",
  ].join('; ')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  for (const shell of ['powershell.exe', 'pwsh.exe']) {
    try {
      const out = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        encoding: 'utf8',
        timeout: PROCESS_QUERY_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      })
      const parsed = JSON.parse(out.trim())
      const handle = Number(parsed?.handle)
      if (!Number.isFinite(handle) || handle < 0) return null
      return { handle, foreground: parsed?.foreground === true }
    } catch {
      // 双 shell 都失败：按「问不出来」处理，调用方不写窗口结论。
    }
  }
  return null
}

/**
 * macOS：核查新实例的窗口是否存在（无辅助功能权限版本）。
 *
 * 与 {@link waitForWindowShownPosix} 同一判据：主窗口渲染进程在 → 视为「有窗口」。
 * 无法把窗口带回前台（Windows 的 SetForegroundWindow/ShowWindow 没有免授权的
 * 等价物，AppleScript 激活会触发自动化权限弹窗），因此 foreground 恒为 false；
 * 调用方据此提示用户「用 Dock/程序坞找回窗口」，而不是谎称已置前。
 * @param {number} pid - 新实例主进程 PID。
 * @returns {{ handle: number, foreground: boolean } | null}
 */
function probeRelaunchWindowPosix(pid) {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,comm='], {
      encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024,
    })
    let found = false
    for (const line of out.split('\n')) {
      const m = /^\s*\d+\s+(\d+)\s+(.+)$/u.exec(line)
      if (m === null || Number(m[1]) !== pid) continue
      const comm = m[2]
      const base = comm.includes('/') ? comm.slice(comm.lastIndexOf('/') + 1) : comm
      if (/Helper \(Renderer\)/u.test(base)) { found = true; break }
    }
    return { handle: found ? 1 : 0, foreground: false }
  } catch {
    return null // 问不出来
  }
}

/**
 * 重启没成功时叫人手动打开应用。
 *
 * 只在「主进程已经结束、新实例又起不来」这条路上出现 —— 那时窗口再也不会
 * 回来，日志没人看，弹窗是唯一能把话说到用户眼前的办法。尽力而为：弹不出来
 * 就算了，绝不因此影响别的流程。
 * @param {string} text - 提示内容。
 * @returns {boolean} 是否已把请求发出去。
 */
/** Public notification content uses a fixed reason vocabulary, never raw logs. */
const NOTICE_REASONS = {
  'bad-handoff': '交接信息不完整，未执行重启',
  'identity-changed': '执行前进程身份已变化，已停止操作',
  'port-held': '旧实例端口尚未释放，已停止操作',
  'identity-unproven': '无法证明进程属于本实例，已停止操作',
  'args-uncertain': '无法可靠恢复启动参数，未继续重启',
  'stop-failed': '旧实例未能关闭，请手动核对',
  'host-kill-failed': '旧宿主未能结束，请手动核对',
  'port-foreign': '端口属于其他实例，已停止操作',
  'port-unowned': '无法证明端口归属，已停止操作',
  'relaunch-failed': '应用未能自动打开，请手动启动',
  'ready-port-missing': '新进程已启动，但未能确认界面服务就绪',
  'ready-unverifiable': '无法查询监听状态，重启结果尚未确认',
  'ready-unconfirmed': '宿主或重启客户端尚未确认恢复，请手动核对应用',
  'helper-exited': '辅助进程已退出，结果尚未确认',
  'record-missing': '操作记录缺失，结果尚未确认',
  'timeout': '交接超过预算，结果尚未确认',
  'helper-spawn-failed': '辅助进程未能启动',
  'helper-died': '辅助进程提前退出',
  'state-write-failed': '操作记录保存失败',
  'helper-error': '辅助进程出现异常，请查看诊断',
}
function toastScript(record, documentPath, deliveryPath) {
  const ps = value => "'" + String(value).replaceAll("'", "''") + "'"
  const xml = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
  const payload = '<toast duration="long"><visual><binding template="ToastGeneric"><text>DSH 重启诊断</text><text>' + xml(record.summary) + '</text><text>点击只查看诊断；不会重新启动应用或模型。</text></binding></visual></toast>'
  return `
$ErrorActionPreference = 'Stop'
function Delivery([string]$status, [string]$code) {
  $json = @{status=$status;code=$code} | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText(${ps(deliveryPath)}, $json)
}
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Threading;
public static class DshRestartDiagnosticClick {
  public static string Document;
  public static readonly ManualResetEvent Done = new ManualResetEvent(false);
  public static void Activated(object sender, object args) {
    try { Process.Start(new ProcessStartInfo { FileName = Document, UseShellExecute = true }); }
    finally { Done.Set(); }
  }
}
'@
  [DshRestartDiagnosticClick]::Document = ${ps(documentPath)}
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml(${ps(payload)})
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $type = [Windows.Foundation.TypedEventHandler[Windows.UI.Notifications.ToastNotification,Object]]
  $handler = [Delegate]::CreateDelegate($type, [DshRestartDiagnosticClick].GetMethod('Activated'))
  $toast.add_Activated($handler) | Out-Null
  $toast.ExpirationTime = [DateTimeOffset]::Now.AddMinutes(10)
  $app = Get-StartApps | Where-Object { $_.AppID -like '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}*WindowsPowerShell*powershell.exe' } | Select-Object -First 1
  if ($null -eq $app) { throw 'notification-identity-unavailable' }
  $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app.AppID)
  if ($null -ne $notifier.Setting -and [int]$notifier.Setting -ne 0) { Delivery 'failed' 'notifications-disabled'; exit }
  $notifier.Show($toast)
  Delivery 'submitted' 'visibility-unconfirmed'
  [DshRestartDiagnosticClick]::Done.WaitOne(600000) | Out-Null
} catch { Delivery 'failed' 'toast-unavailable' }
`
}
function sendWindowsNotice(record, paths) {
  const encoded = Buffer.from(toastScript(record, paths.document, paths.delivery), 'utf16le').toString('base64')
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => {
    try { fs.writeFileSync(paths.delivery, JSON.stringify({ status: 'failed', code: 'toast-process-failed' }), 'utf8') }
    catch { /* Unread record already exists; the host treats missing delivery status as unconfirmed. */ }
  })
  child.unref()
  return { status: 'pending', code: 'visibility-unconfirmed' }
}

/**
 * macOS：失败诊断的「通知」。
 *
 * 后台 helper 想弹系统横幅，要么需要「自动化/通知」权限（会弹权限框、且归属可能显示
 * 为 Script Editor），要么得长期驻留等用户点击 —— 都不合适。这里做诚实降级：
 * 诊断记录（.json）与脱敏 HTML（.html）已在 createNoticeStore.ensure 里写好，插件面板
 * 会把它显示为未读；本函数只如实标记「系统横幅不可用」，绝不谎称已经弹出。
 * @param {object} record - 诊断记录。
 * @param {{ document: string, delivery: string }} paths - 相关文件路径。
 * @returns {{ status: string, code: string }} 交付状态。
 */
function sendMacNotice(record, paths) {
  try { fs.writeFileSync(paths.delivery, JSON.stringify({ status: 'failed', code: 'toast-unavailable' }), 'utf8') }
  catch { /* 面板仍能读到记录；投递状态缺失按「未确认」处理 */ }
  return { status: 'failed', code: 'toast-unavailable' }
}

/** 当前平台的失败通知发送器。 */
function platformNoticeSender() {
  return WINDOWS ? sendWindowsNotice : sendMacNotice
}

function createNoticeStore({ dir, profileId, io = fs, send = platformNoticeSender() }) {
  const prefix = 'notice-' + profileId + '-'
  const safeId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,100}$/u.test(value)
  const location = id => ({ record:path.join(dir,id+'.json'), document:path.join(dir,id+'.html'), delivery:path.join(dir,id+'.delivery'), read:path.join(dir,id+'.read') })
  const parse = file => JSON.parse(io.readFileSync(file,'utf8'))
  let index = null
  let indexAt = 0
  let directoryKey = null
  let entries = []
  const parsedRecords = new Map()
  const parsedDeliveries = new Map()
  function invalidate() { index = null }
  function metadata(file) {
    try {
      const info=io.statSync(file)
      return String(info.mtimeMs)+':'+String(info.ctimeMs)+':'+String(info.size)
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  function list() {
    const now=Date.now(), key=metadata(dir)
    let refreshed=false
    if (index === null || key !== directoryKey || now < indexAt || now-indexAt >= 2000) {
      try { index=new Set(io.readdirSync(dir)) }
      catch (error) { if (error.code === 'ENOENT') {index=new Set();return []}; throw error }
      indexAt=now
      directoryKey=key
      entries=[...index].filter(name=>name.startsWith(prefix) && name.endsWith('.json'))
        .map(name=>({id:name.slice(0,-5),paths:location(name.slice(0,-5))}))
      refreshed=true
    }
    const records = []
    for (const {id,paths} of entries) {
      let cached=parsedRecords.get(id)
      // Records are immutable after creation. Revalidate them with the directory index
      // or after its two-second TTL; delivery files remain live on every read.
      if (refreshed || !cached) {
        const recordKey=metadata(paths.record)
        if (recordKey === null) {parsedRecords.delete(id);parsedDeliveries.delete(id);continue}
        if (cached?.key !== recordKey) {
          let record
          try { record=parse(paths.record) } catch (error) { if (error.code === 'ENOENT') continue; throw error }
          cached={key:recordKey,value:record}
          parsedRecords.set(id,cached)
        }
      }
      const record=cached.value
      if (record.profileId !== profileId || record.id !== id) continue
      let delivery={status:'pending',code:'visibility-unconfirmed'}
      const deliveryKey=metadata(paths.delivery)
      if (deliveryKey !== null) {
        let saved=parsedDeliveries.get(id)
        if (saved?.key !== deliveryKey) {
          try {
            const raw=parse(paths.delivery)
            saved={key:deliveryKey,value:['pending','submitted','failed'].includes(raw.status)?{status:raw.status,code:['notifications-disabled','toast-unavailable','toast-process-failed','visibility-unconfirmed','diagnostic-write-failed'].includes(raw.code)?raw.code:'toast-unavailable'}:delivery}
          } catch (error) { saved={key:deliveryKey,value:error.code === 'ENOENT'?delivery:{status:'failed',code:'toast-unavailable'}} }
          parsedDeliveries.set(id,saved)
        }
        delivery=saved.value
      } else parsedDeliveries.delete(id)
      records.push({id,result:record.result,reason:record.reason,summary:record.summary,at:record.at,
        details:{...record.details,stages:{...record.details?.stages}},unread:!index.has(id+'.read'),delivery:{...delivery}})
    }
    return records.sort((a,b)=>b.at.localeCompare(a.at))
  }
  function pruneRead() {
    const retired=list().filter(record=>!record.unread).slice(50).reverse()
    for (const record of retired) {
      const paths=location(record.id)
      // Recheck the read marker at the deletion boundary; never retire unread records.
      if (!io.existsSync(paths.read)) continue
      for (const kind of ['document','delivery','record','read']) {
        try { io.unlinkSync(paths[kind]) }
        catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      parsedRecords.delete(record.id)
      parsedDeliveries.delete(record.id)
      invalidate()
    }
  }
  /**
   * 清空全部已读诊断（2026-11-20）。
   *
   * 只删已读；删除边界处再查一次 .read 标记，未读记录一条都不动 —— 未读是用户还没
   * 看见的告警，清掉等于把它们藏起来。返回实际删除的条数。
   */
  function clearRead() {
    const read = list().filter(record => !record.unread)
    let removed = 0
    for (const record of read) {
      const paths = location(record.id)
      if (!io.existsSync(paths.read)) continue
      for (const kind of ['document', 'delivery', 'record', 'read']) {
        try { io.unlinkSync(paths[kind]) } catch (error) { if (error.code !== 'ENOENT') throw error }
      }
      parsedRecords.delete(record.id)
      parsedDeliveries.delete(record.id)
      removed += 1
    }
    if (removed > 0) invalidate()
    return removed
  }
  function ensure(op) {
    if (!safeId(op?.id) || !['failed','unknown'].includes(op.result)) return null
    const id=prefix+op.id+'-'+op.result, paths=location(id)
    const reason=Object.hasOwn(NOTICE_REASONS,op.reason)?op.reason:'unknown-reason'
    // summaryOverride：helper 在 unknown 收尾核查后写的**固定话术**（见 concludeUnknown），
    // 比 reason 文案表更贴近实际下落（窗口在后台 / 已退出 / 无窗口）。它由本文件自己
    // 生成、不含路径/命令行/动态值，脱敏纪律不变；没有它就走原 reason 文案表。
    const summary=(typeof op.summaryOverride==='string' && op.summaryOverride!=='' ? op.summaryOverride : (NOTICE_REASONS[reason] || '重启结果异常，请手动查看诊断')+'（'+reason+'）')
    const stages={}
    for (const stage of ['verify','stop','portWait','launch','readyWait','ready']) if (Number.isFinite(op.stages?.[stage]) && op.stages[stage]>=0) stages[stage]=op.stages[stage]
    const record={schema:1,id,profileId,result:op.result,reason,summary,at:new Date().toISOString(),details:{result:op.result,reason,stages}}
    try {
      io.mkdirSync(dir,{recursive:true})
      io.writeFileSync(paths.record,JSON.stringify(record),{encoding:'utf8',flag:'wx'})
    } catch (error) {
      if (error.code === 'EEXIST') { if (!parsedRecords.has(id)) invalidate(); return null }
      return {code:'notice-write-failed'}
    }
    invalidate()
    let deliveryError = null
    try {
      const details=JSON.stringify(record.details,null,2).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
      io.writeFileSync(paths.document,'<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;"><title>DSH 重启诊断</title><body><h1>'+summary+'</h1><p>此页只展示脱敏诊断，不执行重启或模型动作。已读请在插件中明确标记。</p><details open><summary>诊断详情</summary><pre>'+details+'</pre></details></body></html>','utf8')
      const status=send(record,paths)
      // The asynchronous sender owns delivery updates; never overwrite them after spawn.
      if (status?.status === 'failed') io.writeFileSync(paths.delivery,JSON.stringify(status),'utf8')
    } catch {
      try { io.writeFileSync(paths.delivery,JSON.stringify({status:'failed',code:'diagnostic-write-failed'}),'utf8') } catch { deliveryError = {code:'notice-delivery-write-failed'} }
    }
    try { pruneRead() } catch { return {code:'notice-prune-failed'} }
    return deliveryError
  }
  function markRead(id) {
    const record=list().find(item=>item.id===id)
    if (!record) return false
    // 2026-11-10 审查 R08：已经是已读就直接返回。状态轮询会反复调用这里，
    // 每次重写会改时间戳、抹掉自动结案留下的 auto/supersededBy 归因，还白白失效缓存。
    if (record.unread === false) {
      // 已读：不重写标记，但保留策略仍要收尾（否则已读记录会无限累积）。
      pruneRead()
      return true
    }
    io.writeFileSync(location(id).read,JSON.stringify({at:new Date().toISOString()}),'utf8')
    invalidate()
    pruneRead()
    return true
  }
  /**
   * 结案：把 `beforeIso` 之前创建、仍**未读**的诊断标记为已读。
   *
   * 只在一次重启被新实例**确认恢复**之后调用。那次成功本身就是更早那次
   * 「结果未知」的答案，再让用户手动核对一遍只会造成误报 —— 2026-11-03 用户
   * 复现的正是这件事：重启成功了，面板上还挂着上一次的「请手动核对」。
   *
   * 只写已读标记，不删记录：标记里写明由哪次重启结案（auto / supersededBy），
   * 删掉该 `.read` 就恢复未读。更晚的（也就是真正还没被回答的）诊断不受影响。
   * @param {string | number} beforeIso - 结案界线：ISO 字符串或毫秒时间戳（成功那次的开始时刻）。
   * @param {string} byId - 结案的重启操作 id（写进标记，便于追溯）。
   * @returns {number} 本次结案的条数。
   */
  function supersede(beforeIso, byId) {
    const boundary=typeof beforeIso==='number'?beforeIso:(typeof beforeIso==='string'?Date.parse(beforeIso):NaN)
    if (!Number.isFinite(boundary) || !safeId(byId)) return 0
    let closed=0
    for (const record of list()) {
      if (!record.unread) continue
      const created=Date.parse(record.at)
      if (!Number.isFinite(created) || created>=boundary) continue
      try {
        io.writeFileSync(location(record.id).read,
          JSON.stringify({at:new Date().toISOString(),auto:true,supersededBy:byId,supersededAt:new Date(boundary).toISOString()}),'utf8')
      } catch { continue }
      closed+=1
    }
    if (closed>0) { invalidate(); pruneRead() }
    return closed
  }
  return {ensure,list,markRead,clearRead,supersede}
}

module.exports = {
  waitForWindowShown,
  waitForWindowShownPosix,
  probeRelaunchWindow,
  probeRelaunchWindowPosix,
  NOTICE_REASONS,
  toastScript,
  sendWindowsNotice,
  sendMacNotice,
  platformNoticeSender,
  createNoticeStore,
}
