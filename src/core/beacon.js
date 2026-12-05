/**
 * 客户端自证信标（boot beacon）的落盘 —— 「我到底装上了没有」写进磁盘。
 * remote-debugging、屏幕还锁着），客户端装载失败时现场一点痕迹都没有，只能靠猜。
 *   1. **只收白名单形状**：phase 必给且只认四值，其余字段有就带、没有就不带；
 *   2. **写失败不抛**：目录建不出来、盘写不进，都返回 `{ ok:false, code, message }`，
 *   3. **按大小滚动，按年龄不删**：文件超过 `BEACON_FILE_MAX_BYTES` 才改名成
 *   4. **不派生字段**：除 `serverTime`（写入时刻，ISO）之外一个字段都不加；
 */

import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 诊断目录名（与 workOrderRoot 同级）。 */
export const DIAG_DIR_NAME = 'diag'

/** 信标文件名与滚动后的文件名（滚动只留一份）。 */
export const BEACON_FILE_NAME = 'beacon.jsonl'
export const BEACON_ROLLED_FILE_NAME = 'beacon.1.jsonl'

/** 客户端认得的四个阶段。 */
export const BEACON_PHASES = Object.freeze(['loaded', 'applied', 'apply-error', 'slot-error'])

/** 单个字符串字段的上限（字符数）。 */
export const BEACON_FIELD_MAX = 2000

/** 一整行的上限（字节）：超了就把 extra 摘掉，只记它原本多大。 */
export const BEACON_LINE_MAX = 16 * 1024

/** 文件上限：超过才滚动。1MB 足够装几千条信标，也不会占掉用户半兆磁盘。 */
export const BEACON_FILE_MAX_BYTES = 1024 * 1024

/** 信标里允许出现的顶层键（白名单，顺序即写入顺序）。 */
export const BEACON_KEYS = Object.freeze([
  'phase',
  'pluginVersion',
  'bootId',
  'hasBootRow',
  'error',
  'stack',
  'extra',
  'slots',
])

/** 逐字保留的字符串字段（空串当没给）。 */
const BEACON_TEXT_KEYS = Object.freeze(['pluginVersion', 'bootId', 'error', 'stack'])

/**
 * 诊断目录：与 workOrderRoot 同级；root 为空（纯内存）时返回空串。
 * 口径与 `core/audit.js` 的 `auditRoot` 完全一致：都从落盘根派生，谁都不另拼字面量。
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function diagRoot(workOrderRoot) {
  const root = String(workOrderRoot ?? '').trim()
  if (root === '') return ''
  return join(dirname(root), DIAG_DIR_NAME)
}

/**
 * 信标文件的绝对路径；派生不出根时返回空串（调用方据此回 `ok:false`，别偷偷写别处）。
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function beaconFile(workOrderRoot) {
  const dir = diagRoot(workOrderRoot)
  return dir === '' ? '' : join(dir, BEACON_FILE_NAME)
}

/**
 * 滚动后的文件路径（只有一份）。
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function rolledBeaconFile(workOrderRoot) {
  const dir = diagRoot(workOrderRoot)
  return dir === '' ? '' : join(dir, BEACON_ROLLED_FILE_NAME)
}

/**
 * 截断一个字符串字段。
 * @param {unknown} value
 * @returns {string | undefined} 非字符串或空串 → undefined（等于没给）
 */
function clipText(value) {
  if (typeof value !== 'string' || value === '') return undefined
  return value.length > BEACON_FIELD_MAX ? value.slice(0, BEACON_FIELD_MAX) : value
}

/**
 * 归一化插槽挂载结果（`slots`）。
 * @param {unknown} value
 * @returns {object | string[] | undefined}
 */
function normalizeSlots(value) {
  if (value === null || value === undefined) return undefined

  if (Array.isArray(value)) {
    const kept = []
    for (const item of value) {
      const clipped = clipText(item)
      if (clipped !== undefined) kept.push(clipped)
    }
    return kept
  }

  if (typeof value !== 'object') return undefined

  const kept = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') {
      const clipped = clipText(item)
      if (clipped !== undefined) kept[key] = clipped
      continue
    }
    if (typeof item === 'number' || typeof item === 'boolean' || item === null) kept[key] = item
  }
  return kept
}

/**
 * 归一化客户端递上来的信标。
 * @param {unknown} body
 * @returns {{ ok: true, entry: object, dropped: string[] } | { ok: false, message: string }}
 */
export function normalizeBeacon(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: 'beacon 的 body 必须是一个 JSON 对象。' }
  }

  const phase = typeof body.phase === 'string' ? body.phase.trim() : ''
  if (phase === '') {
    return { ok: false, message: 'beacon 必须带 phase，只认 ' + BEACON_PHASES.join(' / ') + '。' }
  }
  if (!BEACON_PHASES.includes(phase)) {
    return {
      ok: false,
      message: 'beacon 的 phase 只认 ' + BEACON_PHASES.join(' / ') + '，收到的是「' + phase + '」。',
    }
  }

  const entry = { phase }
  for (const key of BEACON_TEXT_KEYS) {
    const clipped = clipText(body[key])
    if (clipped !== undefined) entry[key] = clipped
  }
  if (typeof body.hasBootRow === 'boolean') entry.hasBootRow = body.hasBootRow

  const dropped = []
  const extra = body.extra
  if (extra !== undefined) {
    if (extra !== null && typeof extra === 'object' && !Array.isArray(extra)) {
      const kept = {}
      for (const [key, value] of Object.entries(extra)) {
        if (typeof value === 'string') {
          const clipped = clipText(value)
          if (clipped !== undefined) kept[key] = clipped
          continue
        }
        if (typeof value === 'number' || typeof value === 'boolean' || value === null) kept[key] = value
      }
      entry.extra = kept
    } else {
      dropped.push('extra')
    }
  }

  const slots = normalizeSlots(body.slots)
  if (slots !== undefined) entry.slots = slots
  else if (body.slots !== undefined) dropped.push('slots')

  // 整行还超长（比如 extra 塞了几百个键）就把 extra 整个摘掉，只留它原本多大。
  if (entry.extra !== undefined && Buffer.byteLength(JSON.stringify(entry), 'utf8') > BEACON_LINE_MAX) {
    entry.extraDropped = Buffer.byteLength(JSON.stringify(entry.extra), 'utf8')
    delete entry.extra
  }

  for (const key of Object.keys(body)) {
    if (!BEACON_KEYS.includes(key) && !dropped.includes(key)) dropped.push(key)
  }

  return { ok: true, entry, dropped }
}

/**
 * 追加一行信标。
 * @param {{ workOrderRoot?: string, entry: object, now?: Date | string }} input
 * @returns {{ ok: true, file: string, entry: object }
 *          | { ok: false, code: string, message: string, file?: string }}
 */
export function appendBeacon(input = {}) {
  const file = beaconFile(input.workOrderRoot)
  if (file === '') {
    return {
      ok: false,
      code: 'beacon-no-root',
      message: '没有落盘根（workOrderRoot 为空），这条信标写不进磁盘；其余功能不受影响。',
    }
  }

  const entry = input.entry && typeof input.entry === 'object' ? input.entry : {}
  const now = input.now === undefined ? new Date() : input.now
  const serverTime = now instanceof Date ? now.toISOString() : String(now)
  const record = { ...entry, serverTime }

  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
    return { ok: true, file, entry: record }
  } catch (error) {
    return {
      ok: false,
      code: 'beacon-write-failed',
      file,
      message: '信标写不进 ' + file + '：' + (error instanceof Error ? error.message : String(error)) + '。其余功能不受影响。',
    }
  }
}

/**
 * 按大小滚动信标文件：超过 `maxBytes` 才把 beacon.jsonl 改名成 beacon.1.jsonl。
 * @param {{ workOrderRoot?: string, maxBytes?: number }} [input]
 * @returns {{ action: 'rotated', file: string, rolled: string, size: number }
 *          | { action: 'skipped', reason: string, file: string, size?: number }
 *          | { action: 'failed', reason: string, file: string, message: string }}
 */
export function rotateBeaconIfNeeded(input = {}) {
  const file = beaconFile(input.workOrderRoot)
  if (file === '') return { action: 'skipped', reason: 'no-root', file: '' }

  const maxBytes = Number.isFinite(input.maxBytes) ? input.maxBytes : BEACON_FILE_MAX_BYTES
  let size = 0
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return { action: 'skipped', reason: 'not-a-file', file }
    size = stat.size
  } catch (error) {
    // 还没有信标文件 = 客户端从没到过，这是正常状态，不是失败。
    if (error && error.code === 'ENOENT') return { action: 'skipped', reason: 'absent', file }
    return {
      action: 'failed',
      reason: 'stat-failed',
      file,
      message: error instanceof Error ? error.message : String(error),
    }
  }

  if (size <= maxBytes) return { action: 'skipped', reason: 'small-enough', file, size }

  const rolled = rolledBeaconFile(input.workOrderRoot)
  try {
    renameSync(file, rolled)
    return { action: 'rotated', file, rolled, size }
  } catch (error) {
    return {
      action: 'failed',
      reason: 'rename-failed',
      file,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
