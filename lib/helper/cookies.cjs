'use strict'

const fs = require('node:fs')
const path = require('node:path')

const AUTH_COOKIE_KEEP = 3
const PRUNE_RETRY_MS = 500
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Conservative loopback Cookie header estimate; encrypted storage is never decrypted. */
function authCookieSample(db) {
  const row = db.prepare("SELECT count(*) AS count, coalesce(sum(length(CAST(name AS BLOB)) + 1 + max(length(CAST(value AS BLOB)), length(encrypted_value))),0) AS bytes, coalesce(sum(CASE WHEN name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-' THEN 1 ELSE 0 END),0) AS authCount FROM cookies WHERE host_key='127.0.0.1'").get()
  const estimatedBytes = Number(row.bytes) + Math.max(0, Number(row.count) - 1) * 2 + 350
  return { cookieCount: Number(row.count), authCount: Number(row.authCount), estimatedBytes,
    status: estimatedBytes > 16384 ? 'exceeded' : estimatedBytes >= 16384 * 0.8 ? 'near' : 'normal' }
}

/**
 * 删掉 127.0.0.1 上除最新若干条之外的 dsh-auth-* Cookie。
 *
 * 只碰「本机回环 + 名字以 dsh-auth- 开头」的行：别的站点、别的 Cookie、
 * 大小写不合规的同名行（DSH-auth-*）一律不动。rowid 越大越新 —— Chromium
 * 每次启动会追加一条新令牌，这正是累积的来源。
 * @param {object} db - 可写连接（由调用方在停机窗口内单独打开）。
 * @param {number} [keep] - 保留的最新条数。
 * @returns {{ removed: number, kept: number }} 删除条数与保留条数。
 */
function pruneStaleAuthCookies(db, keep = AUTH_COOKIE_KEEP) {
  const limit = Number.isInteger(keep) && keep > 0 ? keep : AUTH_COOKIE_KEEP
  // 选择与删除必须落在同一个写事务里：逐条自动提交时，中途失败会删掉一部分却
  // 报「0 条」（2026-11-10 审查 R02）。删除谓词与选择谓词保持一致，删不到就是 0，
  // 计数只看数据库回报的 changes，不按选集长度自说自话（R05）。
  db.exec('BEGIN IMMEDIATE')
  try {
    // 2026-11-10 审查 R05：真实 Chromium Cookies 库有 creation_utc（微秒整数）。
    // 排序交给 SQLite 的 INTEGER 比较（64 位精确，只有取回 JS 才会丢精度），
    // rowid 只作并列裁决。没有该列的 schema（老版本）时退回 rowid，保证兼容。
    const hasCreated = db.prepare("SELECT count(*) AS n FROM pragma_table_info('cookies') WHERE name='creation_utc'").get().n > 0
    const orderBy = hasCreated
      ? 'ORDER BY creation_utc DESC, rowid DESC'
      : 'ORDER BY rowid DESC'
    const rows = db.prepare("SELECT rowid AS rid FROM cookies WHERE host_key='127.0.0.1' AND name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-' " + orderBy).all()
    const stale = rows.slice(limit).map((row) => Number(row.rid))
    let removed = 0
    if (stale.length > 0) {
      const drop = db.prepare("DELETE FROM cookies WHERE rowid = ? AND host_key='127.0.0.1' AND name LIKE 'dsh-auth-%' AND substr(name,1,9)='dsh-auth-'")
      for (const rid of stale) { const info = drop.run(rid); removed += Number(info?.changes ?? 0) }
    }
    db.exec('COMMIT')
    return { removed, kept: Math.min(limit, rows.length), scanned: rows.length }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* 没有活跃事务就算了 */ }
    throw error
  }
}

/** Only called in the verified downtime window; failures are optional-feature results. */
async function checkAuthCookies(options, note = () => {}, loadSqlite = () => require('node:sqlite')) {
  const checkedAt = new Date().toISOString()
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(options.statePath, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') note(`auth-cookie: previous record unreadable (${error.code ?? error.name})`) }
  const result = { schema: 1, checkedAt, status: 'unavailable', reason: null, errorCode: null,
    limitBytes: 16384, sample: previous?.sample ?? null, backup: { enabled: options.backup === true, performed: false }, cleanup: { enabled: options.pruneStale === true, performed: false, removed: 0 } }
  let db
  let stage = 'sqlite-unavailable'
  try {
    if (options.blocked) { stage = 'old-instance-running'; throw new Error(stage) }
    if (!options.databasePath || !fs.existsSync(options.databasePath)) { stage = 'database-missing'; throw new Error(stage) }
    const { DatabaseSync, backup } = loadSqlite()
    stage = 'database-unavailable'
    db = new DatabaseSync(options.databasePath, { readOnly: true })
    result.sample = { ...authCookieSample(db), checkedAt }
    result.status = result.sample.status
    // 清理不可逆（2026-11-10 审查 R01）：只要本轮要删，就先强制备份；
    // 备份失败会落到 unavailable，后面的清理分支自然跳过。
    if (options.backup === true || options.pruneStale === true) {
      stage = 'backup-failed'
      fs.mkdirSync(options.backupDir, { recursive: true })
      const backupFile = `auth-cookie-${Date.now()}-${process.pid}.sqlite`
      const pendingBackup = path.join(options.backupDir, backupFile + '.partial')
      await backup(db, pendingBackup)
      fs.renameSync(pendingBackup, path.join(options.backupDir, backupFile))
      result.backup.backupFile = backupFile
      stage = 'backup-retention-failed'
      const backups = fs.readdirSync(options.backupDir).filter(name => /^auth-cookie-\d+-\d+\.sqlite$/u.test(name))
        .sort((a,b) => Number(b.split('-')[2]) - Number(a.split('-')[2]) || b.localeCompare(a))
      for (const file of backups.slice(3)) fs.unlinkSync(path.join(options.backupDir, file))
      result.backup.performed = true
      result.backup.forcedByPrune = options.backup !== true
    }
  } catch (error) {
    result.status = 'unavailable'; result.reason = stage; result.errorCode = String(error.code ?? error.name)
    note(`auth-cookie: ${stage} (${result.errorCode}); restart continues`)
  } finally {
    if (db) {
      try { db.close() }
      catch (error) {
        result.closeErrorCode = String(error.code ?? error.name)
        if (result.status !== 'unavailable') { result.status = 'unavailable'; result.reason = 'database-close-failed'; result.errorCode = result.closeErrorCode }
        note(`auth-cookie: close failed (${result.closeErrorCode})`)
      }
    }
  }
  // 2026-11-10：可选的「重启时清理旧登录令牌」。默认关闭；必须同时满足：
  //   1) 本轮检查没失败；2) 本轮备份已完成（备份失败或用不上备份就不删，R01）。
  if (result.cleanup.enabled === true && result.status !== 'unavailable' && result.backup.performed !== true) {
    result.cleanup = { ...result.cleanup, performed: false, reason: 'backup-required' }
    note('auth-cookie: prune skipped — no completed backup this run')
  } else if (result.cleanup.enabled === true && result.status !== 'unavailable') {
    // 旧宿主可能还没把数据库句柄放掉：忙时退避重试几次再放弃。
    let lastError = null
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      let writer = null
      try {
        const { DatabaseSync: WritableDatabase } = loadSqlite()
        writer = new WritableDatabase(options.databasePath)
        // 让 SQLite 自己等一会儿，而不是立刻报忙（与下面的退避互补）。
        try { writer.exec('PRAGMA busy_timeout = 800') } catch { /* 老连接不支持就算了 */ }
        const before = authCookieSample(writer)
        const pruned = pruneStaleAuthCookies(writer, AUTH_COOKIE_KEEP)
        const after = authCookieSample(writer)
        result.cleanup = { enabled: true, performed: true, removed: pruned.removed, kept: pruned.kept,
          beforeAuthCount: before.authCount, afterAuthCount: after.authCount, attempts: attempt }
        result.sample = { ...after, checkedAt }
        result.status = after.status
        note(`auth-cookie: pruned ${String(pruned.removed)} stale auth cookie(s); kept ${String(pruned.kept)} (attempt ${String(attempt)})`)
        lastError = null
        if (writer) { try { writer.close() } catch { /* 关闭失败不影响重启本身 */ } writer = null }
        break
      } catch (error) {
        lastError = error
        // 2026-11-10 审查 R04：Node 的原生 SQLite 抛 ERR_SQLITE_ERROR + errcode 5/6
        //（message 为 database is locked），旧正则只看 code/message 会漏判。
        const code = String(error.code ?? error.name ?? '')
        const errcode = Number(error.errcode)
        const busy = errcode === 5 || errcode === 6
          || /SQLITE_BUSY|SQLITE_LOCKED|EBUSY|database (?:table )?is locked/iu.test(code + ' ' + String(error.message ?? ''))
        // 先把连接关掉再睡，别攥着句柄退避。
        if (writer) { try { writer.close() } catch { /* 关闭失败不影响重启本身 */ } writer = null }
        if (attempt < 4 && busy) {
          note(`auth-cookie: prune busy (${code}${Number.isFinite(errcode) ? '/' + String(errcode) : ''}); retrying in ${String(PRUNE_RETRY_MS)}ms`)
          await sleep(PRUNE_RETRY_MS)
          continue
        }
        break
      }
    }
    if (lastError) {
      result.cleanup = { ...result.cleanup, performed: false, errorCode: String(lastError.code ?? lastError.name) }
      note(`auth-cookie: prune failed (${result.cleanup.errorCode}); restart continues`)
    }
  }
  writeAuthCookieResult(options, result, note)
  return result
}

function writeAuthCookieResult(options, result, note) {
  try {
    fs.mkdirSync(path.dirname(options.statePath), { recursive: true })
    const temporary = options.statePath + '.tmp-' + String(process.pid)
    fs.writeFileSync(temporary, JSON.stringify(result), 'utf8'); fs.renameSync(temporary, options.statePath)
  } catch (error) { note(`auth-cookie: record write failed (${error.code ?? error.name}); restart continues`) }
}

/** Stop and join optional database work before relaunch, including a stuck backup. */
async function checkAuthCookiesInWindow(options, note = () => {}, { Worker: WorkerClass = require('node:worker_threads').Worker, timeoutMs = 8000 } = {}) {
  let failure = 'check-worker-failed'
  let errorCode = null
  const result = await new Promise((resolve, reject) => {
    let worker
    try { worker = new WorkerClass(path.join(path.dirname(__filename), '..', 'helper.cjs'), {workerData:{authCookieCheck:options},execArgv:[]}) }
    catch (error) { errorCode = String(error.code ?? error.name); resolve(null); return }
    let sample = null
    const deadline = setTimeout(() => {
      failure = 'check-timeout'
      errorCode = 'TIMEOUT'
      // Resolving a race alone would leave the database open while DSH starts.
      // The exit handler resolves only after the worker has actually stopped.
      worker.terminate().catch(reject)
    }, timeoutMs)
    worker.on('message', message => {
      if (message.note) note(message.note)
      if (message.result) sample = message.result
    })
    worker.on('error', error => { errorCode = String(error.code ?? error.name) })
    worker.once('exit', code => {
      clearTimeout(deadline)
      resolve(failure !== 'check-timeout' && code === 0 && sample ? sample : null)
    })
  })
  if (result) return result
  let previous = null
  try { previous = JSON.parse(fs.readFileSync(options.statePath, 'utf8')) }
  catch (error) { if (error.code !== 'ENOENT') note(`auth-cookie: previous record unreadable (${error.code ?? error.name})`) }
  const unavailable = {schema:1,checkedAt:new Date().toISOString(),status:'unavailable',reason:failure,errorCode,
    limitBytes:16384,sample:previous?.sample ?? null,backup:{enabled:options.backup === true,performed:false},
    cleanup:{enabled:false,performed:false,removed:0}}
  note(`auth-cookie: ${failure} (${errorCode ?? 'worker-exited'}); worker stopped, restart continues`)
  writeAuthCookieResult(options, unavailable, note)
  return unavailable
}

function pickCookieDatabasePath(root, platform = process.platform, exists = fs.existsSync) {
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join
  if (platform === 'win32') return joinPath(root, 'Network', 'Cookies')
  const candidates = [joinPath(root, 'Network', 'Cookies'), joinPath(root, 'Cookies')]
  for (const candidate of candidates) {
    try { if (exists(candidate) === true) return candidate } catch { /* 探测失败就当不存在 */ }
  }
  return candidates[candidates.length - 1]
}

module.exports = {
  AUTH_COOKIE_KEEP,
  PRUNE_RETRY_MS,
  authCookieSample,
  pruneStaleAuthCookies,
  checkAuthCookies,
  writeAuthCookieResult,
  checkAuthCookiesInWindow,
  pickCookieDatabasePath,
}
