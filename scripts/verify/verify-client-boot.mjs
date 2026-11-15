#!/usr/bin/env node
/**
 * verify-client-boot.mjs —— 一条命令回答「这个插件这一次到底跑起来没有」。
 *
 * 为什么要有它：inject 收敛之前，客户端能整段不加载而界面上一点痕迹都没有，
 * 现场只能靠猜（看 console 要开 devtools，真机拿不到）。现在客户端 apply 成功
 * 会 POST 一条 `phase: 'applied'` 信标，桥写进 `<DSH_HOME>/butler/diag/beacon.jsonl`；
 * 这个脚本读那份文件，把「没跑 / 跑了 / 跑挂了」判成一个退出码，一条命令给结论。
 *
 * 跑法：
 *   node scripts/verify/verify-client-boot.mjs
 *   DSH_HOME=/some/where node scripts/verify/verify-client-boot.mjs
 *
 * 落点口径（不另拼字面量）：默认 `~/.dsh`，有 `$DSH_HOME` 就用它；文件路径一律经
 * `core/beacon.js` 的 `beaconFile(workOrderRoot)` 派生 —— 与插件写的那一侧同一个函数，
 * 两边各拼一次字面量迟早会分叉。脚本里不出现写死的用户名（用 `homedir()`）。
 *
 * 退出码：
 *   0   最近 15 分钟内有过 applied —— 客户端这次真的跑起来了
 *   1   最近 15 分钟内的最后一条是 apply-error —— 跑到了但挂了（打印 error / stack 前 500 字）
 *   2   只有更早的历史信标 —— 本次启动没有上报（插件可能没被挂载）
 *   77  跳过：插件包导不进来，或信标文件根本不存在（客户端从未上报）
 *
 * 判定口径的一条补充：窗口内「最后一条说话」优先。先 applied 后 apply-error（用户
 * 重试过）按失败算 —— 报错比成功更该被看见；反过来先 apply-error 后 applied 按
 * 成功算，因为那条失败已经被后来的成功覆盖了。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..', '..')

/** 判定窗口：最近这么多毫秒内的信标才算「本次启动」。 */
const WINDOW_MS = 15 * 60 * 1000

/** 末尾打印几条明细。 */
const TAIL_ROWS = 5

/** error / stack 打印多少字。 */
const ERROR_CLIP = 500

/**
 * 把插件包导进来；导不进来返回 null（调用方 SKIP 77）。
 *
 * 只借 `beaconFile` / `BEACON_FILE_NAME` / `rolledBeaconFile` 三个导出 ——
 * 路径推导只有一份实现，这里不复制。
 */
async function loadBeacon() {
  const entry = join(PKG, 'src', 'core', 'beacon.js')
  if (!existsSync(entry)) return null
  try {
    const mod = await import(entry)
    if (typeof mod.beaconFile !== 'function') return null
    return mod
  } catch {
    return null
  }
}

/**
 * 信标文件路径：`$DSH_HOME/butler/diag/beacon.jsonl`，没配 `$DSH_HOME` 就用 `~/.dsh`。
 *
 * @param {{ beaconFile: (root: string) => string }} beacon
 * @returns {{ home: string, file: string }}
 */
function resolveTarget(beacon) {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = configured === '' ? join(homedir(), '.dsh') : configured
  const workOrderRoot = join(home, 'butler', 'work_orders')
  return { home, file: beacon.beaconFile(workOrderRoot) }
}

/**
 * 读信标文件，逐行 `JSON.parse`；坏行跳过并计数（一行坏不该毁掉整份证据）。
 *
 * @param {string} file
 * @returns {{ entries: object[], badLines: number, totalLines: number }}
 */
function readBeacon(file) {
  const text = readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const entries = []
  let badLines = 0
  let totalLines = 0
  for (const raw of lines) {
    const line = raw.trim()
    if (line === '') continue
    totalLines += 1
    let parsed = null
    try {
      parsed = JSON.parse(line)
    } catch {
      parsed = null
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      badLines += 1
      continue
    }
    entries.push(parsed)
  }
  return { entries, badLines, totalLines }
}

/**
 * 一条信标的时间；认不出来返回 NaN（`serverTime` 由桥在写盘那一刻补，正常不会缺）。
 *
 * @param {object} entry
 * @returns {number}
 */
function timeOf(entry) {
  const raw = entry && entry.serverTime
  if (typeof raw !== 'string' || raw === '') return Number.NaN
  return Date.parse(raw)
}

/**
 * 单行明细：phase / pluginVersion / serverTime。
 *
 * @param {object} entry
 * @returns {string}
 */
function describe(entry) {
  const phase = typeof entry.phase === 'string' ? entry.phase : '(缺 phase)'
  const version = typeof entry.pluginVersion === 'string' && entry.pluginVersion !== '' ? entry.pluginVersion : '-'
  const serverTime = typeof entry.serverTime === 'string' && entry.serverTime !== '' ? entry.serverTime : '(无时间)'
  return 'phase=' + phase + '  pluginVersion=' + version + '  serverTime=' + serverTime
}

const beacon = await loadBeacon()
if (beacon === null) {
  console.log('SKIP  插件包导不进来（或 src/core/beacon.js 没有 beaconFile 导出），本机跑不了这一组。')
  process.exit(77)
}

const target = resolveTarget(beacon)
const file = target.file

console.log('=== 信标文件 ===')
console.log('  DSH_HOME = ' + target.home)
console.log('  路径     = ' + (file === '' ? '(派生不出路径)' : file))

if (file === '' || !existsSync(file)) {
  console.log('')
  console.log('信标文件不存在：客户端从未上报')
  const rolled = typeof beacon.rolledBeaconFile === 'function' ? beacon.rolledBeaconFile(join(target.home, 'butler', 'work_orders')) : ''
  if (rolled !== '' && existsSync(rolled)) {
    console.log('（注意：另有已滚动的 ' + rolled + '，旧证据在里面；本次启动仍然没上报）')
  }
  process.exit(77)
}

const { entries, badLines, totalLines } = readBeacon(file)

console.log('')
console.log('=== 末 ' + TAIL_ROWS + ' 条 ===')
if (entries.length === 0) {
  console.log('  （一条有效信标都没有）')
} else {
  for (const entry of entries.slice(-TAIL_ROWS)) {
    console.log('  ' + describe(entry))
  }
}
console.log('')
console.log('  有效 ' + entries.length + ' 条 / 共 ' + totalLines + ' 行，坏行跳过 ' + badLines + ' 条')

// 「本次启动」= 最近 15 分钟内；没有 serverTime 的行判不了时间，单独计数，不当成近期证据。
const now = Date.now()
const undated = entries.filter((entry) => Number.isNaN(timeOf(entry))).length
const recent = entries.filter((entry) => {
  const at = timeOf(entry)
  return !Number.isNaN(at) && at <= now + 60 * 1000 && now - at <= WINDOW_MS
})

console.log('  最近 15 分钟内的信标 ' + recent.length + ' 条' + (undated > 0 ? '（另有 ' + undated + ' 条没有 serverTime，无法定时）' : ''))

const recentApplied = recent.filter((entry) => entry.phase === 'applied')
const recentFailed = recent.filter((entry) => entry.phase === 'apply-error')
const recentSlotError = recent.filter((entry) => entry.phase === 'slot-error')

console.log('')
console.log('=== 判定 ===')

if (recent.length === 0) {
  console.log('只有历史信标，本次启动没有上报')
  console.log('（文件里一共 ' + entries.length + ' 条，最近一条 ' + (entries.length > 0 ? describe(entries[entries.length - 1]) : '无') + '）')
  process.exit(2)
}

// 窗口内「最后一条说话」优先：后出现的 apply-error 盖掉先前的 applied，反之亦然。
const last = recent[recent.length - 1]

if (last.phase === 'apply-error') {
  console.log('客户端 apply 失败')
  const error = typeof last.error === 'string' ? last.error : ''
  const stack = typeof last.stack === 'string' ? last.stack : ''
  console.log('')
  console.log('error:')
  console.log('  ' + (error === '' ? '(信标没带 error)' : error.slice(0, ERROR_CLIP)))
  console.log('stack（前 ' + ERROR_CLIP + ' 字）:')
  console.log('  ' + (stack === '' ? '(信标没带 stack)' : stack.slice(0, ERROR_CLIP)))
  if (recentApplied.length > 0) {
    console.log('')
    console.log('（此前有 ' + recentApplied.length + ' 条 applied，但之后又失败了 —— 按最后一条判）')
  }
  process.exit(1)
}

if (last.phase === 'applied') {
  console.log('客户端已跑起来（apply 成功）')
  console.log('（' + describe(last) + '；最近 15 分钟内 applied ' + recentApplied.length + ' 条' + (recentFailed.length > 0 ? '，其中更早的 apply-error ' + recentFailed.length + ' 条已被后续成功覆盖' : '') + '）')
  if (last.slots !== undefined) {
    const slots = typeof last.slots === 'object' ? JSON.stringify(last.slots) : String(last.slots)
    console.log('  插槽：' + slots.slice(0, 300))
  }
  if (recentSlotError.length > 0) {
    console.log('  注意：另有 ' + recentSlotError.length + ' 条 slot-error —— apply 成了，但有插槽没挂上（见上面明细）')
  }
  process.exit(0)
}

// 窗口内只有 loaded / slot-error 这类「跑了但没结论」的信标：没到 applied 就不算跑起来。
console.log('客户端有上报，但没有一条 applied —— apply 没有跑完')
console.log('（最后一条：' + describe(last) + '）')
if (recentSlotError.length > 0) {
  const failed = recentSlotError[recentSlotError.length - 1]
  const error = typeof failed.error === 'string' ? failed.error : ''
  if (error !== '') console.log('  最后一条 slot-error：' + error.slice(0, ERROR_CLIP))
}
process.exit(1)
