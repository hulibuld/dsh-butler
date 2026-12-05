/**
 * 工单落盘与锁 —— work-order-store 的 IO 层。
 *   - 契约表（TRANSITIONS / PROMOTERS / TIME_THRESHOLDS / 16 字段）一份都不许出现在本文件。
 */

import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import { CODES, fail } from '../lib/errors.js'
import { STORE_FILES } from '../core/paths.js'

/**
 * 等锁上限。同步等锁会占住事件循环，所以这里给的是「可接受的小数字」而不是 2000ms：
 * 单次写盘的重叠窗口只有一次 rename 那么长，120ms 足够让同进程内的并发写排队，
 * 又不会让一次用户可见的操作卡住两秒。
 */
export const LOCK_WAIT_MS = 120
/** 每轮重试的间隔。 */
export const LOCK_RETRY_MS = 5
/** 超过这个岁数的锁视为残留（持有进程已经被杀），直接抢。 */
export const LOCK_STALE_MS = 30_000

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function sleepSync(ms) {
  if (!(ms > 0)) return
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/** 读一眼锁里记的持有者，报错时能说清「谁在写」，而不是只说「被占着」。 */
function lockHolder(lockPath) {
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8'))
    const pid = raw && raw.pid !== undefined ? String(raw.pid) : '?'
    const at = raw && typeof raw.at === 'string' ? raw.at : '?'
    return { pid, at }
  } catch {
    return null
  }
}

/**
 * 在锁内执行一段同步写操作。
 * @param {string} directory 单张工单的目录
 * @param {() => unknown} run
 * @param {{ waitMs?: number, retryMs?: number, staleMs?: number }} [options]
 * @returns {unknown} `run()` 的返回值
 * @throws {Error & { code: 'E_STORE_LOCKED', holder?: object }} 等锁超时
 */
export function withLock(directory, run, options = {}) {
  const waitMs = Number.isFinite(options.waitMs) ? options.waitMs : LOCK_WAIT_MS
  const retryMs = Number.isFinite(options.retryMs) ? options.retryMs : LOCK_RETRY_MS
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : LOCK_STALE_MS

  const lockPath = join(directory, STORE_FILES.lock)
  const deadline = Date.now() + Math.max(0, waitMs)
  let fd

  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error

      // 残留锁不能把整包卡死：够老就抢。
      //
      // F-17(a)（t17）：抢占必须是原子的。上一版是「双 stat + unlink」，那不是原子操作：
      // A 判定陈旧 → B 放掉旧锁并建了新锁 → A 的 unlink 删掉 B 的新锁。
      // 现在改成 rename 到唯一临时名：同一文件系统上 rename 是原子的，只有一方能把这一份旧锁
      // 搬走；搬输的一方看到 ENOENT，退回下一轮重试。搬到手之后再校验 mtime 与判定值一致——
      // 一致才删（真删掉的是那份残留锁），不一致说明搬走的不是我们判定的那一份，原样搬回去，
      // 绝不把别人的锁带走。
      try {
        const observed = statSync(lockPath).mtimeMs
        if (Date.now() - observed > staleMs) {
          const parking = `${lockPath}.stale-${process.pid}-${Date.now()}`
          let parked = false
          try {
            renameSync(lockPath, parking)
            parked = true
          } catch {
            parked = false
          }
          if (parked) {
            let parkedMtime = null
            try {
              parkedMtime = statSync(parking).mtimeMs
            } catch {
              parkedMtime = null
            }
            if (parkedMtime !== null && parkedMtime === observed) {
              try {
                unlinkSync(parking)
              } catch {
                // 临时文件清不掉不致命：它已经不是锁了，不会挡住任何人。
              }
              continue
            }
            // 搬走的不是我们判定的那一份（期间有人换过锁）：原样搬回去，别删别人的锁。
            try {
              renameSync(parking, lockPath)
            } catch {
              // 搬不回去就留着临时文件；下一轮按「锁已不存在」重试，不会误删。
            }
          }
          continue
        }
      } catch {
        // 锁刚被持有者放掉（或刚被别的进程抢走）：下一轮直接重试，不睡。
        continue
      }

      if (waitMs <= 0 || Date.now() >= deadline) {
        const blocked = new Error(`拿不到锁：${lockPath}`)
        blocked.code = 'E_STORE_LOCKED'
        // F-17：显式标可重试，调用方不必靠猜错误码语义。
        blocked.retryable = true
        blocked.holder = lockHolder(lockPath)
        throw blocked
      }
      sleepSync(Math.min(retryMs, Math.max(0, deadline - Date.now())))
    }
  }

  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
  } catch {
    // 写不进锁内容不影响互斥：锁文件本身已经存在
  } finally {
    closeSync(fd)
  }

  try {
    return run()
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {
      // 已经被人清掉了
    }
  }
}

/** 原子写一个 JSON 文件：临时文件 → rename。 */
export function atomicWriteJson(path, value) {
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8')
    renameSync(temporary, path)
    return { ok: true }
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // 临时文件可能根本没建起来
    }
    return fail(CODES.TEAM_EXECUTION_FAILED, `写不进去：${path}（${errorText(error)}）`, { path })
  }
}

/**
 * 造一个 IO 门面。`root === ''` 时全部方法都退化成内存态（写返回 written:false），
 * 但**不在这里决定要不要内存态**——那是 store 的装配策略（见 createWorkOrderStore）。
 * @param {{ root?: string, logger?: object, lockWaitMs?: number, lockRetryMs?: number, lockStaleMs?: number }} [options]
 */
export function createWorkOrderIo(options = {}) {
  const root = typeof options.root === 'string' ? options.root : ''
  const logger = options.logger
  const lockOptions = {
    waitMs: options.lockWaitMs,
    retryMs: options.lockRetryMs,
    staleMs: options.lockStaleMs,
  }

  const directoryOf = (id) => join(root, id)

  /** 等锁失败 → 结构化失败；文案里带上持有者，人能直接判断是「重试」还是「去杀进程」。 */
  const lockedFailure = (id, error) => {
    const holder = error && error.holder ? error.holder : null
    const who = holder ? `持有者 pid=${holder.pid}，从 ${holder.at} 开始` : '锁文件里没留下持有者信息'
    return fail(CODES.TEAM_EXECUTION_FAILED, `这单正在被别的进程写（${who}），本次改动没落盘，请重试。`, {
      workOrderId: id,
      retryable: true,
      holder,
    })
  }

  /** 落一版快照 + 换 index 指针。永不抛异常，一律返回结构化结果。 */
  const persist = (record) => {
    if (root === '') return { ok: true, written: false, degraded: 'memory-only' }
    const id = record?.meta?.id
    const directory = directoryOf(id)
    try {
      mkdirSync(directory, { recursive: true })
    } catch (error) {
      return fail(CODES.TEAM_EXECUTION_FAILED, `建不了工单目录 ${directory}：${errorText(error)}`, {
        workOrderId: id,
        path: directory,
      })
    }
    try {
      return withLock(
        directory,
        () => {
          const snapshotPath = join(directory, `${record.meta.rev}.json`)
          const snapshot = atomicWriteJson(snapshotPath, record)
          if (!snapshot.ok) return snapshot
          const index = atomicWriteJson(join(directory, STORE_FILES.index), {
            id,
            rev: record.meta.rev,
            status: record.status,
            updated_at: record.meta.updated_at,
            schema_version: record.schema_version,
            snapshot: `${record.meta.rev}.json`,
          })
          if (!index.ok) return index
          return { ok: true, written: true, rev: record.meta.rev, snapshot: snapshotPath }
        },
        lockOptions,
      )
    } catch (error) {
      if (error && error.code === 'E_STORE_LOCKED') return lockedFailure(id, error)
      return fail(CODES.TEAM_EXECUTION_FAILED, `落盘失败：${errorText(error)}`, { workOrderId: id })
    }
  }

/**
 * 读一张单，并把「为什么读不出来」一起带回来（t17 / F-12）。
 * @param {string} id
 * @returns {{ ok: true, record: object } | { ok: false, code: string, message: string }}
 */
  const readFromDiskDetailed = (id) => {
    if (root === '') {
      return { ok: false, code: 'E_WORK_ORDER_MEMORY_ONLY', message: '这个 store 是纯内存模式，没有落盘根可读。' }
    }
    const directory = directoryOf(id)
    let index
    try {
      index = JSON.parse(readFileSync(join(directory, STORE_FILES.index), 'utf8'))
    } catch (error) {
      return {
        ok: false,
        code: 'E_WORK_ORDER_INDEX_UNREADABLE',
        message: `工单 ${id} 的 ${STORE_FILES.index} 读不出来：${errorText(error)}`,
      }
    }
    const snapshotName = typeof index.snapshot === 'string' && index.snapshot !== '' ? index.snapshot : `${index.rev}.json`
    try {
      const record = JSON.parse(readFileSync(join(directory, snapshotName), 'utf8'))
      if (!record || !record.meta || record.meta.id !== id) {
        return {
          ok: false,
          code: 'E_WORK_ORDER_SNAPSHOT_INVALID',
          message: `工单 ${id} 的 ${snapshotName} 内容不是这张单（缺 meta 或 id 对不上）。`,
        }
      }
      return { ok: true, record }
    } catch (error) {
      return {
        ok: false,
        code: 'E_WORK_ORDER_SNAPSHOT_UNREADABLE',
        message: `工单 ${id} 的 ${snapshotName} 读不出来：${errorText(error)}`,
      }
    }
  }

/** 只认 index.json 指的那版快照；读不出来返回 null（调用方决定是 404 还是跳过）。 需要分辨失败原因时用 readFromDiskDetailed。 */
  const readFromDisk = (id) => {
    const detailed = readFromDiskDetailed(id)
    if (detailed.ok === true) return detailed.record
    if (root !== '') logger?.warn(detailed.message)
    return null
  }

  /** 列出根下所有工单目录名。读不出来就抛（由调用方决定降级口径）。 */
  const listDirectories = () => {
    if (root === '') return []
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  }

/**
 * 装配时把盘上的工单读进给定 Map（磁盘是真源，内存是缓存）。
 * @param {Map<string, object>} records
 */
  const hydrate = (records) => {
    if (root === '') return { ok: true, loaded: 0, mode: 'memory' }
    let ids = []
    try {
      ids = listDirectories()
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, loaded: 0, mode: 'disk' }
      return fail(CODES.TEAM_EXECUTION_FAILED, `读不了落盘根 ${root}：${errorText(error)}`, { path: root })
    }
    let loaded = 0
    for (const id of ids) {
      const record = readFromDisk(id)
      if (!record) continue
      records.set(id, record)
      loaded += 1
    }
    return { ok: true, loaded, mode: 'disk' }
  }

  return { root, directoryOf, persist, readFromDisk, readFromDiskDetailed, listDirectories, hydrate, lockOptions }
}
