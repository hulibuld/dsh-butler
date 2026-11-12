/**
 * 最小任务记忆 —— 任务书 §二.3 与 §五（not_doing / must_hold）。
 *
 * 只记两样：同类任务的 `must_hold`（必须守住什么）与 `not_doing`（这单明确不做的事）。
 * **不记人、不记偏好、不记原话**：命中画像特征即拒，拒因逐条写清。
 *
 * 三条硬上限（交接文档「要做什么」第 4 条）：
 *   单条 ≤ 80 字、单类 ≤ 20 条、整份 ≤ 8KB。
 *
 * 落盘只落一份 `memory.json`（键 = taskKind），不建第二套存储：
 * 任务书正文在 <id>/<rev>.json，记忆是跨单的、按任务类型聚合的薄内容。
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { CODES, fail } from '../lib/errors.js'

/** 记忆条目里允许出现的键，多一个都算往记忆里塞画像。 */
export const MEMORY_ALLOWED_KEYS = Object.freeze(['must_hold', 'not_doing'])

/** 单条上限（字）。 */
export const MEMORY_MAX_ITEM_CHARS = 80

/** 单类上限（条）。 */
export const MEMORY_MAX_ITEMS = 20

/** 整份上限（字节）。 */
export const MEMORY_MAX_BYTES = 8 * 1024

/**
 * 禁止写入记忆的内容特征（命中即拒，且不落盘）。
 * 这些不是建议：出现即说明有人在往记忆里塞画像。
 */
export const MEMORY_FORBIDDEN = Object.freeze({
  identity: Object.freeze(['姓名', '身份', '联系方式', '邮箱', '手机', '身份证']),
  preference: Object.freeze(['喜欢', '习惯', '风格', '偏好']),
  rawText: Object.freeze(['原始 utterance', '原话全文']),
})

/**
 * 校验一条记忆。只允许 must_hold / not_doing 两键，且逐条查三条上限与画像特征。
 *
 * @param {unknown} tasks
 * @param {unknown} taskKind
 * @returns {{ ok: true, taskKind: string, entry: { must_hold: string[], not_doing: string[] } }
 *   | { ok: false, code: string, message: string, fields?: Array<{ path: string, problem: string }> }}
 */
export function validateMemoryEntry(tasks, taskKind) {
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) {
    return fail(CODES.TASK_CONTRACT_INVALID, '记忆条目必须是对象。', {
      fields: [{ path: 'tasks', problem: '不是对象' }],
    })
  }
  if (typeof taskKind !== 'string' || taskKind.trim() === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, '记忆需要一个 taskKind 作键。', {
      fields: [{ path: 'taskKind', problem: '必须是非空字符串' }],
    })
  }

  const extra = Object.keys(tasks).filter((key) => !MEMORY_ALLOWED_KEYS.includes(key))
  if (extra.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, `记忆只存 must_hold / not_doing，收到多余字段：${extra.join('、')}`, {
      fields: extra.map((key) => ({ path: key, problem: '不在允许的记忆字段里' })),
    })
  }

  const entry = {
    must_hold: Array.isArray(tasks.must_hold) ? [...tasks.must_hold] : [],
    not_doing: Array.isArray(tasks.not_doing) ? [...tasks.not_doing] : [],
  }
  const items = [...entry.must_hold, ...entry.not_doing]

  const problems = []
  if (items.length > MEMORY_MAX_ITEMS) {
    problems.push({ path: 'items', problem: `最多 ${MEMORY_MAX_ITEMS} 条，收到 ${items.length} 条` })
  }
  const overlong = items.filter((item) => typeof item !== 'string' || item.length > MEMORY_MAX_ITEM_CHARS)
  if (overlong.length > 0) {
    problems.push({
      path: 'items',
      problem: `${overlong.length} 条不是字符串或超过 ${MEMORY_MAX_ITEM_CHARS} 字`,
    })
  }
  const forbiddenHits = []
  for (const group of Object.keys(MEMORY_FORBIDDEN)) {
    for (const item of items) {
      if (typeof item !== 'string') continue
      const hit = MEMORY_FORBIDDEN[group].find((keyword) => item.includes(keyword))
      if (hit) forbiddenHits.push(`${group}:${hit}`)
    }
  }
  if (forbiddenHits.length > 0) {
    problems.push({
      path: 'items',
      problem: `命中禁止项（${forbiddenHits.join('、')}）——记忆只记 must_hold / not_doing 摘要，不记人、不记偏好`,
    })
  }
  const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
  if (bytes > MEMORY_MAX_BYTES) {
    problems.push({ path: 'entry', problem: `体积 ${bytes} 字节超过 ${MEMORY_MAX_BYTES}` })
  }
  if (problems.length > 0) {
    return fail(CODES.MEMORY_LIMIT_EXCEEDED, `记忆写入被拒（${problems.length} 条原因）。`, {
      taskKind,
      fields: problems,
    })
  }

  return { ok: true, taskKind, entry }
}

/** 空的记忆结构（读不到时的返回值，不报错）。 */
export function emptyMemoryEntry() {
  return { must_hold: [], not_doing: [] }
}

/**
 * 文件支撑的最小任务记忆。root 为空时退化为纯内存（由调用方决定要不要接受）。
 *
 * @param {{ root?: string, fileName?: string, logger?: object }} [options]
 * @returns {{ load: () => object, remember: (tasks: unknown, taskKind: unknown) => object,
 *   recall: (taskKind: unknown) => object, save: () => object, size: () => number, dispose: () => void }}
 */
export function createTaskMemory(options = {}) {
  const root = typeof options.root === 'string' ? options.root.trim() : ''
  const fileName = typeof options.fileName === 'string' && options.fileName !== '' ? options.fileName : 'memory.json'
  const logger = options.logger
  /** @type {Map<string, { must_hold: string[], not_doing: string[] }>} */
  const entries = new Map()

  const filePath = root === '' ? '' : join(root, fileName)

  const load = () => {
    if (filePath === '') return { ok: true, mode: 'memory', loaded: 0 }
    let raw
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, mode: 'disk', loaded: 0 }
      return fail(CODES.TEAM_EXECUTION_FAILED, `最小任务记忆读不出来：${error instanceof Error ? error.message : String(error)}`, {
        path: filePath,
      })
    }
    try {
      const parsed = JSON.parse(raw)
      const source = parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : parsed
      let loaded = 0
      for (const [taskKind, entry] of Object.entries(source ?? {})) {
        const validated = validateMemoryEntry(entry, taskKind)
        if (!validated.ok) {
          // 旧盘上的坏条目跳过并记下来：不因为一条脏数据让整个记忆读不出来。
          logger?.warn(`记忆条目 ${taskKind} 不合约，已跳过：${validated.message}`)
          continue
        }
        entries.set(taskKind, validated.entry)
        loaded += 1
      }
      return { ok: true, mode: 'disk', loaded }
    } catch (error) {
      return fail(CODES.TEAM_EXECUTION_FAILED, `最小任务记忆不是合法 JSON：${error instanceof Error ? error.message : String(error)}`, {
        path: filePath,
      })
    }
  }

  const save = () => {
    if (filePath === '') return { ok: true, written: false, degraded: 'memory-only' }
    const body = {
      schema_version: 1,
      updated_at: new Date().toISOString(),
      entries: Object.fromEntries(entries),
    }
    const temporary = `${filePath}.${process.pid}.tmp`
    try {
      mkdirSync(root, { recursive: true })
      writeFileSync(temporary, JSON.stringify(body, null, 2), 'utf8')
      renameSync(temporary, filePath)
      return { ok: true, written: true, path: filePath }
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // 临时文件本来就可能没建起来
      }
      return fail(CODES.TEAM_EXECUTION_FAILED, `最小任务记忆写不下去：${error instanceof Error ? error.message : String(error)}`, {
        path: filePath,
      })
    }
  }

  return {
    load,

    remember(tasks, taskKind) {
      const validated = validateMemoryEntry(tasks, taskKind)
      if (!validated.ok) return validated
      entries.set(validated.taskKind, validated.entry)
      const written = save()
      if (!written.ok) return written
      return {
        ok: true,
        taskKind: validated.taskKind,
        entry: { must_hold: [...validated.entry.must_hold], not_doing: [...validated.entry.not_doing] },
        persist: written.written === true ? { written: true, path: written.path } : { written: false, degraded: written.degraded },
      }
    },

    recall(taskKind) {
      if (typeof taskKind !== 'string' || taskKind.trim() === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'recall 需要一个 taskKind 作键。', {
          fields: [{ path: 'taskKind', problem: '必须是非空字符串' }],
        })
      }
      const entry = entries.get(taskKind)
      if (!entry) return { ok: true, taskKind, entry: emptyMemoryEntry(), empty: true }
      return { ok: true, taskKind, entry: { must_hold: [...entry.must_hold], not_doing: [...entry.not_doing] } }
    },

    save,
    size: () => entries.size,
    dispose: () => entries.clear(),
  }
}
