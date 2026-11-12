/**
 * 工单存储 —— 任务书 §五（16 字段）与 §六（状态机 + 落盘三件套）的唯一实现。
 *
 * 包内只此一份：状态机本体在 `src/core/state-machine.js`，记忆在 `src/core/memory.js`，
 * 落盘根推导在 `src/core/paths.js`；本文件只负责「编排 + 落盘 + 对外方法」，并原样
 * re-export 那些契约数据（`TRANSITIONS` / `PROMOTERS` / `TIME_THRESHOLDS` / `lazyStatusOf` 等），
 * **不许在这里再写一份表**——两份表迟早会走岔。
 *
 * 职责分层（t7 review「单文件职责混杂」的收口）：
 *
 *   落盘与锁 …… `src/services/store-io.js`（本类型唯一的 fs 调用点 + 锁的唯一实现）
 *   状态编排 …… 本文件（create / advance / scan / recordDispatch / remember）
 *
 * 落盘形状（index.json 指针 + `<rev>.json` 每版一份 + `.lock`）与两段语义写在
 * store-io.js 的头注释里，本文件不再复述一遍、也不碰 node:fs 的写面。
 *
 * 失败不再静默：写盘失败 → 内存里的改动回滚 → 返回结构化 failed（G-3）。
 */

import { CODES, fail } from '../lib/errors.js'
import { runStartupScan } from '../core/state-machine.js'
import {
  MAX_READABLE_SCHEMA_VERSION,
  SCHEMA_VERSION,
  WORK_ORDER_FIELDS,
  describeSchema,
  normalizeContextRef,
  validateCancelPath,
  validateDoneWhen,
  validateWorkOrder,
} from '../schema/index.js'

import {
  PROMOTERS,
  PROMOTER_IDENTITIES,
  STATE_MACHINE_VERSION,
  STATUSES,
  STATUS_LABELS,
  TERMINAL_STATUSES,
  TIME_THRESHOLDS,
  TRANSITIONS,
  allowedNext,
  describeIllegalTransition,
  describeWrongPromoter,
  isLegalTransition,
  lazyStatusOf,
  promotersOf,
} from '../core/state-machine.js'
import {
  MEMORY_ALLOWED_KEYS,
  MEMORY_FORBIDDEN,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_ITEM_CHARS,
  MEMORY_MAX_ITEMS,
  createTaskMemory,
  emptyMemoryEntry,
  validateMemoryEntry,
} from '../core/memory.js'
import { STORE_FILES, WORK_ORDER_ROOT_SEGMENTS, describeRoot, resolveWorkOrderRoot } from '../core/paths.js'
import { hintMemberScopes, hintWriteScope } from '../core/write-scope.js'
import { LOCK_RETRY_MS, LOCK_STALE_MS, LOCK_WAIT_MS, atomicWriteJson, createWorkOrderIo, withLock } from './store-io.js'

// ── 契约数据原样透出（引用面：tests/suite-team.mjs、tests/suite-t41.mjs、examples/minimal.mjs）──
export {
  MEMORY_ALLOWED_KEYS,
  MEMORY_FORBIDDEN,
  MEMORY_MAX_BYTES,
  MEMORY_MAX_ITEM_CHARS,
  MEMORY_MAX_ITEMS,
  PROMOTERS,
  PROMOTER_IDENTITIES,
  STATE_MACHINE_VERSION,
  STATUSES,
  STATUS_LABELS,
  STORE_FILES,
  TERMINAL_STATUSES,
  TIME_THRESHOLDS,
  TRANSITIONS,
  WORK_ORDER_ROOT_SEGMENTS,
  allowedNext,
  createTaskMemory,
  describeIllegalTransition,
  describeRoot,
  describeWrongPromoter,
  emptyMemoryEntry,
  hintMemberScopes,
  hintWriteScope,
  isLegalTransition,
  lazyStatusOf,
  promotersOf,
  resolveWorkOrderRoot,
  validateMemoryEntry,
}

/**
 * 任务书 §五 展开后的 16 个字段：直接从 schema 层取，不在本文件再推一遍
 * （字段清单只有一份，见 src/schema/index.js）。
 */
export { WORK_ORDER_FIELDS }

/** 建单时若没给 origin_session，落这个值并在 completeness 里点出来（不假装知道）。 */
export const UNATTRIBUTED_SESSION = 'unattributed'

/** 锁参数与锁实现都在 store-io.js（唯一 fs 写面）；这里只原样透出，别处不必再 import 一遍。 */
export { LOCK_RETRY_MS, LOCK_STALE_MS, LOCK_WAIT_MS, atomicWriteJson, withLock }

/** 字段默认值：只补「允许为空」的字段，不替用户编 done_when / cancel_path。 */
function defaultFields() {
  return {
    done_when: [],
    not_doing: [],
    boundary: [],
    must_hold: [],
    may_vary: [],
    write_scope: [],
    assumptions: [],
    context_refs: [],
    external_side_effect: false,
    publish_target: null,
    reversibility: 'reversible',
    cancel_path: null,
    tools_allow: [],
    open_questions: [],
  }
}

function nowIso() {
  return new Date().toISOString()
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 校验一份「部分契约」：只校验给了的字段，缺的记进 missing。
 * 这是建单（draft）阶段的口径——§五 的字段齐备在确认（confirmed）前必须补齐，
 * 由 `store.validate(id)` 按整单口径再查一遍。
 *
 * @param {object} candidate
 * @param {{ commandExists?: (ref: string) => boolean, availableTools?: string[] }} [env]
 */
function validatePartialContract(candidate, env = {}) {
  const fields = []

  if (candidate.done_when !== undefined) {
    if (!Array.isArray(candidate.done_when)) {
      fields.push({ path: 'done_when', problem: '必须是数组' })
    } else {
      candidate.done_when.forEach((item, index) => {
        const single = validateDoneWhen([item])
        if (!single.ok) {
          for (const problem of single.problems) {
            fields.push({ path: problem.path.replace('done_when[0]', `done_when[${index}]`), problem: problem.problem })
          }
        }
      })
    }
  }

  for (const key of ['not_doing', 'boundary', 'must_hold', 'may_vary', 'assumptions', 'tools_allow', 'open_questions']) {
    if (candidate[key] === undefined) continue
    if (!Array.isArray(candidate[key]) || !candidate[key].every((item) => typeof item === 'string')) {
      fields.push({ path: key, problem: '必须是字符串数组' })
    }
  }

  if (candidate.write_scope !== undefined) {
    if (!Array.isArray(candidate.write_scope)) fields.push({ path: 'write_scope', problem: '必须是数组' })
    else {
      candidate.write_scope.forEach((scope, index) => {
        if (!scope || typeof scope !== 'object') {
          fields.push({ path: `write_scope[${index}]`, problem: '必须是 { repo, paths } 对象' })
          return
        }
        if (typeof scope.repo !== 'string' || scope.repo.trim() === '') {
          fields.push({ path: `write_scope[${index}].repo`, problem: '不能为空' })
        }
        if (!Array.isArray(scope.paths) || !scope.paths.every((item) => typeof item === 'string')) {
          fields.push({ path: `write_scope[${index}].paths`, problem: '必须是字符串数组' })
        }
      })
    }
  }

  if (candidate.context_refs !== undefined) {
    if (!Array.isArray(candidate.context_refs)) fields.push({ path: 'context_refs', problem: '必须是数组' })
    else {
      candidate.context_refs.forEach((ref, index) => {
        const normalized = normalizeContextRef(ref)
        if (!normalized.ok) fields.push({ path: `context_refs[${index}]`, problem: normalized.problem })
      })
    }
  }

  if (candidate.external_side_effect !== undefined && typeof candidate.external_side_effect !== 'boolean') {
    fields.push({ path: 'external_side_effect', problem: '必须是布尔' })
  }
  if (candidate.external_side_effect === true) {
    const target = candidate.publish_target
    if (!target || typeof target !== 'object') {
      fields.push({ path: 'publish_target', problem: 'external_side_effect=true 时必填 { action, target }' })
    } else {
      if (typeof target.action !== 'string' || target.action.trim() === '') fields.push({ path: 'publish_target.action', problem: '不能为空' })
      if (typeof target.target !== 'string' || target.target.trim() === '') fields.push({ path: 'publish_target.target', problem: '不能为空' })
    }
  } else if (candidate.publish_target !== undefined && candidate.publish_target !== null) {
    fields.push({ path: 'publish_target', problem: 'external_side_effect=false 时必须为 null' })
  }

  if (candidate.reversibility !== undefined && !['reversible', 'replayable', 'irreversible'].includes(candidate.reversibility)) {
    fields.push({ path: 'reversibility', problem: '必须是 reversible / replayable / irreversible' })
  }

  if (candidate.cancel_path !== undefined && candidate.cancel_path !== null) {
    const cancel = validateCancelPath(candidate.cancel_path, env)
    if (!cancel.ok) fields.push(...cancel.problems)
  }

  if (Array.isArray(candidate.tools_allow) && Array.isArray(env.availableTools)) {
    const unknown = candidate.tools_allow.filter((tool) => !env.availableTools.includes(tool))
    if (unknown.length > 0) fields.push({ path: 'tools_allow', problem: `不在宿主枚举里：${unknown.join('、')}` })
  }

  return fields.length > 0 ? { ok: false, fields } : { ok: true }
}

/**
 * 建一个工单存储。
 *
 * @param {{ root?: string, logger?: object, env?: Record<string, string | undefined>,
 *   commandExists?: (ref: string) => boolean, availableTools?: string[],
 *   deriveRoot?: boolean }} [options]
 * @returns {{ ok: true, store: object, root: string, mode: 'disk' | 'memory',
 *   degraded: null | { code: string, message: string }, dispose: () => void }}
 */
export function createWorkOrderStore(options = {}) {
  const logger = options.logger
  const env = options.env ?? process.env
  const contractEnv = { commandExists: options.commandExists, availableTools: options.availableTools }

  // 落盘根：显式给 root 就用；否则（deriveRoot !== false）按 $DSH_HOME 派生。
  // 派生不出来不静默退化：mode='memory' + degraded 说清为什么（架构文档 G-2）。
  let root = ''
  let rootSource = 'none'
  let degraded = null
  if (typeof options.root === 'string' && options.root.trim() !== '') {
    root = options.root.trim()
    rootSource = 'config'
  } else if (options.deriveRoot === true) {
    const resolved = resolveWorkOrderRoot({ configured: '', env })
    if (resolved.ok) {
      root = resolved.root
      rootSource = resolved.source
    } else {
      degraded = { code: resolved.code, message: resolved.message }
    }
  } else {
    degraded = {
      code: 'E_WORK_ORDER_ROOT_MISSING',
      message: '没给 workOrderRoot，也没要求按 $DSH_HOME 派生：本 store 是纯内存态，重启即失。生产装配请传 deriveRoot: true 或显式 root。',
    }
  }

  /** @type {Map<string, object>} */
  const records = new Map()
  const memory = createTaskMemory({ root, logger })
  let counter = 0

  if (root !== '') {
    const loaded = memory.load()
    if (!loaded.ok) {
      // 记忆坏了不该挡住工单；但要说出来。
      logger?.warn(`最小任务记忆读取失败：${loaded.message}`)
    }
  }

  /**
   * 落盘与锁全交给 store-io.js：本文件一次 fs 写调用都不做，也不再自己睡锁。
   * 三步（<rev>.json → index.json → 返回结果）与锁的实现都在那边，看一处就够。
   */
  const io = createWorkOrderIo({
    root,
    logger,
    lockWaitMs: options.lockWaitMs,
    lockRetryMs: options.lockRetryMs,
    lockStaleMs: options.lockStaleMs,
  })

  /** persist 已是结构化结果（io 内部不抛），这里只是把调用点名字留住，少改一行。 */
  const persistSafe = (record) => io.persist(record)

  /** 补齐 16 字段并算出「还缺什么」，缺的不伪造。 */
  const completeFields = (record) => {
    const missing = []
    for (const field of WORK_ORDER_FIELDS) {
      if (record[field] === undefined) {
        record[field] = defaultFields()[field] ?? null
      }
    }
    if (!Array.isArray(record.done_when) || record.done_when.length === 0) missing.push('done_when')
    if (record.cancel_path === null) missing.push('cancel_path')
    if (!Array.isArray(record.context_refs) || record.context_refs.length === 0) missing.push('context_refs')
    if (record.meta.origin_session === UNATTRIBUTED_SESSION) missing.push('meta.origin_session')
    record.completeness = { fields: WORK_ORDER_FIELDS.length, missing, complete: missing.length === 0 }
    return record
  }

  const hydrated = io.hydrate(records)

  /**
   * 装配扫描（任务书 §六 第 62 行：「status 与 updated_at 长期不一致 → 启动时标 interrupted」）。
   * 零定时器：只在这一处与 `store.scan()` 里判时间；幂等，失败只记日志不影响装配。
   */
  const startupScan = { scanned: 0, applied: [], failed: null }

  const store = {
    /**
     * 建单（draft）。16 字段一律写出；给了契约字段就按 §五 逐条校验，
     * 没给的记进 completeness.missing（确认前必须补齐），不替用户编。
     */
    create(input = {}) {
      const { goal, template = 'standard', members = [], meta = {}, env: callEnv } = input
      if (typeof goal !== 'string' || goal.trim() === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, '任务书必须有非空 goal。', {
          fields: [{ path: 'goal', problem: '必须是非空字符串' }],
        })
      }

      // schema_version 必填语义：不传就写当前版本；传了就必须是整数且不高于可读上限。
      const declared = input.schema_version ?? meta.schema_version ?? SCHEMA_VERSION
      if (!Number.isInteger(declared)) {
        return fail(CODES.TASK_CONTRACT_INVALID, 'schema_version 必须是整数（任务书 §五 第 1 条）。', {
          fields: [{ path: 'schema_version', problem: '必须是整数' }],
        })
      }
      if (declared > MAX_READABLE_SCHEMA_VERSION) {
        return fail(CODES.SCHEMA_TOO_NEW, `任务书 schema_version=${declared} 高于本实现可读的 ${MAX_READABLE_SCHEMA_VERSION}。`, {
          fields: [{ path: 'schema_version', problem: '版本过新，本实现只读不写' }],
        })
      }

      const contractInput = {}
      for (const field of WORK_ORDER_FIELDS) {
        if (field === 'meta' || field === 'goal') continue
        if (input[field] !== undefined) contractInput[field] = input[field]
      }
      const partial = validatePartialContract(contractInput, { ...contractEnv, ...(callEnv ?? {}) })
      if (!partial.ok) {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书有 ${partial.fields.length} 处不合约（任务书 §五）。`, { fields: partial.fields })
      }

      counter += 1
      const id = `${options.idPrefix ?? 'wo'}-${Date.now()}-${counter}`
      const timestamp = nowIso()
      const originSession = typeof meta.origin_session === 'string' && meta.origin_session.trim() !== ''
        ? meta.origin_session.trim()
        : (typeof input.origin_session === 'string' && input.origin_session.trim() !== '')
          ? input.origin_session.trim()
          : UNATTRIBUTED_SESSION

      const record = {
        schema_version: declared,
        meta: {
          id,
          rev: 1,
          created_at: timestamp,
          updated_at: timestamp,
          // origin_session 只在 rev 1 由调用方给一次（任务书 §五 第 1 条），之后不随 rev 改写。
          origin_session: originSession,
          schema_version: declared,
          ...(typeof meta === 'object' ? meta : {}),
        },
        status: 'draft',
        goal,
        ...defaultFields(),
        ...contractInput,
        // 编排辅助字段（不属于 §五 的 16 字段，但既有调用方与测试在用）
        template,
        members: Array.isArray(members) ? members.map((member) => ({ ...member })) : [],
        dispatchedTaskIds: [],
        history: [{ status: 'draft', at: timestamp, by: 'butler', rev: 1 }],
      }
      record.meta.origin_session = originSession
      record.meta.schema_version = declared
      completeFields(record)

      const written = persistSafe(record)
      if (!written.ok) return written
      records.set(id, record)
      // write_scope 只提示不拦截（任务书 §五 / §七）：重叠照样建单，只把撞车点摆出来。
      const scopeHints = hintWriteScope(record.write_scope)
      const memberHints = hintMemberScopes(record.members)
      return {
        ok: true,
        workOrder: clone(record),
        persist: written.written === true ? { written: true, rev: written.rev } : { written: false, degraded: written.degraded },
        hints: {
          writeScope: scopeHints.hints,
          memberScope: memberHints.hints,
          truncated: scopeHints.truncated || memberHints.truncated,
        },
      }
    },

    get(id) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })
      records.set(id, record)
      // 惰性判定只是「提示」：读不写盘、不装定时器，真要迁移得走 scan / advance。
      const lazy = lazyStatusOf(record)
      return { ok: true, workOrder: clone(record), lazy }
    },

    list() {
      const ids = new Set(records.keys())
      // 磁盘是真源：盘上有、内存没有的也要列。
      // 只有「根还不存在」（首次运行）才算空列表；其他读错一律标 degraded 并留一条 warn，
      // 否则调用方会把「读不出来」当成「一张单都没有」。
      let degradedListing = null
      if (root !== '') {
        try {
          for (const id of io.listDirectories()) ids.add(id)
        } catch (error) {
          if (!error || error.code !== 'ENOENT') {
            degradedListing = {
              code: 'E_WORK_ORDER_ROOT_UNREADABLE',
              message: `读不出落盘根 ${root}：${errorText(error)}。下面的列表只是内存里那几张，别当全量。`,
            }
            logger?.warn(degradedListing.message)
          }
        }
      }

      // F-12（t17）：盘上有目录、却读不出整单 —— 不能当成「这张单不存在」悄悄跳过。
      // 上一轮只改了 dashboard 采集侧，这一层没改（文件 md5 与冻结副本一致），所以删掉
      // 某张单的 <rev>.json 之后 degradedListing 仍是 null，读不到被呈现成「没有」。
      // 现在逐单用 readFromDiskDetailed 读，失败收集 { id, code, message }，非空就报降级。
      // t18（F-12 热缓存捷径）：磁盘是真源，缓存只做加速，不替代校验。
      //
      // 上一轮只修了「冷启动时逐单读盘失败」这条路径。同一实例内先创建或先读过某张单，
      // 它的 record 就进了内存 records；此时删掉那张单的 <rev>.json 再调 list()，旧写法
      // 直接返回缓存记录、根本不去读盘，degradedListing 仍是 null —— 读不到又一次被
      // 呈现成「没有」。所以这里对每个 id 都走一次 readFromDiskDetailed，冷启动与热路径
      // 合成同一条代码。
      //
      // 唯一例外是纯内存模式（root === ''）：那种模式盘上本来就没有真源，缓存就是全部，
      // 去读盘只会得到 E_WORK_ORDER_MEMORY_ONLY 的假降级。
      const unreadable = []
      const list = []
      for (const id of ids) {
        let record = null
        if (root === '') {
          record = records.get(id) ?? null
        } else {
          const read =
            typeof io.readFromDiskDetailed === 'function'
              ? io.readFromDiskDetailed(id)
              : { ok: false, code: 'E_WORK_ORDER_READ_UNSUPPORTED', message: `工单 ${id} 没有可用的读取实现。` }
          if (read.ok === true) record = read.record
          else unreadable.push({ id, code: read.code, message: read.message })
        }
        if (!record) continue
        records.set(id, record)
        // goal 一并带出：面板的 digest 要用它生成一句人话。这只是列表投影的加法，
        // 不改变 16 字段契约，也不改落盘快照的形状。
        list.push({
          ...clone(record.meta),
          status: record.status,
          completeness: clone(record.completeness ?? null),
          goal: typeof record.goal === 'string' ? record.goal : '',
        })
      }
      if (unreadable.length > 0) {
        const merged = {
          code: 'E_WORK_ORDER_INDEX_UNREADABLE',
          message:
            `${unreadable.length} 张单在盘上有目录但读不出整单，下面列表少了它们：` +
            unreadable.map((entry) => `${entry.id}（${entry.code}：${entry.message}）`).join('；'),
          unreadable,
        }
        degradedListing = degradedListing === null ? merged : { ...degradedListing, alsoUnreadable: merged }
        logger?.warn(merged.message)
      }
      list.sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)))
      return { ok: true, workOrders: list, degradedListing }
    },

    /** 按整单口径（16 字段全查）验收一张工单，不改状态。 */
    validate(id) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })
      return validateWorkOrder(record, contractEnv)
    },

    /** 落盘根诊断：根在哪、盘的还是内存的、下面有几张单。 */
    describe() {
      const schema = describeSchema()
      const rootState = describeRoot(root, (path) => io.listDirectories(), { source: rootSource, logger })
      return {
        ok: true,
        root,
        rootSource,
        mode: root === '' ? 'memory' : 'disk',
        degraded,
        userFacingRoot: root === '' ? '（未配置，纯内存）' : root,
        stateMachineVersion: STATE_MACHINE_VERSION,
        schemaVersion: SCHEMA_VERSION,
        fields: schema.count,
        memory: {
          maxItems: MEMORY_MAX_ITEMS,
          maxItemChars: MEMORY_MAX_ITEM_CHARS,
          maxBytes: MEMORY_MAX_BYTES,
          allowedKeys: [...MEMORY_ALLOWED_KEYS],
        },
        workOrders: rootState.workOrders.filter((entry) => typeof entry === 'string'),
        listable: rootState.listable,
        degradedListing: rootState.degraded,
      }
    },

    /**
     * 状态迁移。非法迁移 / 推进者不配都拒绝，并给人话。
     *
     * `by` 省略时的处理：这条边只归一个身份就采用它（并在 history 里标 `by_implicit`），
     * 有多个身份则不猜——直接拒，让调用方显式声明。
     *
     * @param {string} id
     * @param {string} next
     * @param {string} [by] user | butler | executor | butler:scan | auto-archive
     */
    advance(id, next, by) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })

      if (!STATUSES.includes(next)) {
        return fail(CODES.TASK_CONTRACT_INVALID, `状态机里没有「${next}」这个状态。`, {
          fields: [{ path: 'status', problem: `认得的只有：${STATUSES.join(' / ')}` }],
        })
      }
      if (!isLegalTransition(record.status, next)) {
        return fail(CODES.TASK_CONTRACT_INVALID, describeIllegalTransition(record.status, next), {
          workOrderId: id,
          from: record.status,
          to: next,
          allowedNext: allowedNext(record.status),
          fields: [{ path: 'status', problem: `允许的下一步：${allowedNext(record.status).join(' / ') || '无（终态）'}` }],
        })
      }

      const promoters = promotersOf(record.status, next)
      let identity = typeof by === 'string' ? by.trim() : ''
      let implicit = false
      if (identity === '') {
        if (promoters.length !== 1) {
          return fail(CODES.PROMOTER_NOT_ALLOWED, `「${STATUS_LABELS[record.status] ?? record.status} → ${STATUS_LABELS[next] ?? next}」可以由 ${promoters.join(' / ')} 推进，这里没声明身份，不猜。`, {
            workOrderId: id,
            from: record.status,
            to: next,
            allowedPromoters: [...promoters],
            hint: `调用时把 by 传成 ${promoters.join(' 或 ')}`,
          })
        }
        identity = promoters[0]
        implicit = true
      }
      if (!promoters.includes(identity)) {
        return fail(CODES.PROMOTER_NOT_ALLOWED, describeWrongPromoter(record.status, next, identity), {
          workOrderId: id,
          from: record.status,
          to: next,
          by: identity,
          allowedPromoters: [...promoters],
        })
      }

      // 先在副本上改，落盘成功才提交——磁盘是真源，写不下去就别让内存领先。
      const nextRecord = clone(record)
      nextRecord.status = next
      nextRecord.meta.rev += 1
      nextRecord.meta.updated_at = nowIso()
      nextRecord.history.push({
        status: next,
        at: nextRecord.meta.updated_at,
        by: identity,
        ...(implicit ? { by_implicit: true } : {}),
        rev: nextRecord.meta.rev,
      })
      completeFields(nextRecord)

      const written = persistSafe(nextRecord)
      if (!written.ok) return written
      records.set(id, nextRecord)
      return {
        ok: true,
        workOrder: clone(nextRecord),
        persist: written.written === true ? { written: true, rev: written.rev } : { written: false, degraded: written.degraded },
      }
    },

    /**
     * 钉住 / 取消钉住（管家面板的「长期固定」）。
     *
     * 只改编排元数据，不推进状态机：钉住不是工单状态，是「别把这张单收掉」的标记。
     * 幂等：已经是目标值就不写盘、不涨 rev。
     *
     * @param {string} id
     * @param {boolean} [pinned]
     */
    pin(id, pinned = true) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })

      const wanted = pinned !== false
      if ((record.meta.pinned === true) === wanted) {
        return { ok: true, workOrderId: id, pinned: wanted, rev: record.meta.rev, idempotent: true }
      }

      const nextRecord = clone(record)
      nextRecord.meta.pinned = wanted
      nextRecord.meta.rev += 1
      nextRecord.meta.updated_at = nowIso()
      nextRecord.history.push({
        status: nextRecord.status,
        action: wanted ? 'pin' : 'unpin',
        rev: nextRecord.meta.rev,
        at: nextRecord.meta.updated_at,
        by: 'butler',
      })
      completeFields(nextRecord)

      const written = persistSafe(nextRecord)
      if (!written.ok) return written
      records.set(id, nextRecord)
      return { ok: true, workOrderId: id, pinned: wanted, rev: nextRecord.meta.rev, idempotent: false }
    },

    /**
     * 归档一张工单（管家面板的「清理」）：只打标记，不物理删除。
     *
     * 归档后默认面板不再显示；`includeArchived` 可以看回来，文件仍在盘上。
     * 钉住的单不允许归档：钉住就是「别动它」。
     *
     * @param {string} id
     * @param {{ by?: string }} [options]
     */
    archive(id, options = {}) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })
      if (record.meta.pinned === true) {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 被钉住了，钉住的单不归档。`, {
          workOrderId: id,
          fields: [{ path: 'pinned', problem: '先 unpin 再归档' }],
        })
      }
      if (record.meta.archived === true) {
        return { ok: true, workOrderId: id, archived: true, rev: record.meta.rev, idempotent: true }
      }

      const nextRecord = clone(record)
      nextRecord.meta.archived = true
      nextRecord.meta.archived_at = nowIso()
      nextRecord.meta.rev += 1
      nextRecord.meta.updated_at = nextRecord.meta.archived_at
      nextRecord.history.push({
        status: nextRecord.status,
        action: 'archive',
        rev: nextRecord.meta.rev,
        at: nextRecord.meta.updated_at,
        by: typeof options.by === 'string' && options.by !== '' ? options.by : 'butler',
      })
      completeFields(nextRecord)

      const written = persistSafe(nextRecord)
      if (!written.ok) return written
      records.set(id, nextRecord)
      return { ok: true, workOrderId: id, archived: true, rev: nextRecord.meta.rev, idempotent: false }
    },

    /**
     * 批量清理：把超过时限的终态工单标记归档。钉住的跳过，幂等。
     *
     * @param {{ now?: number, olderThanMs?: number, statuses?: string[] }} [input]
     */
    archiveStale(input = {}) {
      const now = typeof input.now === 'number' ? input.now : Date.now()
      const olderThanMs = Number.isFinite(input.olderThanMs) ? input.olderThanMs : 7 * 24 * 60 * 60 * 1000
      const statuses = Array.isArray(input.statuses) ? input.statuses : ['closed', 'abandoned']
      const store_ = this
      const archived = []
      const skipped = []
      for (const id of [...records.keys()]) {
        const record = records.get(id)
        if (!record) continue
        if (record.meta.archived === true) continue
        if (record.meta.pinned === true) { skipped.push({ id, reason: 'pinned' }); continue }
        if (!statuses.includes(record.status)) continue
        const updated = Date.parse(record.meta.updated_at)
        if (!Number.isFinite(updated)) continue
        if (now - updated < olderThanMs) continue
        const moved = store_.archive(id, { by: 'auto-archive' })
        if (moved.ok) archived.push({ id, status: record.status })
        else logger?.warn(`工单 ${id} 归档失败：${moved.code} ${moved.message}`)
      }
      return { ok: true, archived, skipped, olderThanMs, statuses }
    },

    /**
     * 启动扫描（任务书 §六 第 58 / 62 行）：把「时间到了」的单推进到分支状态。
     * 幂等：同一批单重复扫不会重复推进；只认 butler:scan 这个身份。
     *
     * @param {{ now?: number, thresholds?: object }} [input]
     */
    scan(input = {}) {
      const now = typeof input.now === 'number' ? input.now : Date.now()
      const thresholds = input.thresholds ?? {}
      const applied = []
      const store_ = this
      for (const id of [...records.keys()]) {
        const record = records.get(id)
        const lazy = lazyStatusOf(record, now, thresholds)
        if (!lazy.suggested) continue
        const moved = store_.advance(id, lazy.suggested, 'butler:scan')
        if (moved.ok) applied.push({ id, from: record.status, to: lazy.suggested, elapsedMs: lazy.elapsedMs })
        else logger?.warn(`工单 ${id} 的惰性迁移没成功：${moved.code} ${moved.message}`)
      }
      return { ok: true, scanned: records.size, applied }
    },

    /**
     * 记录本次派出去的任务 id（QF-1 对账）：重复 dispatch 直接回报这批 id，
     * createTask 中途失败也能说清「已经建了哪几个」。幂等，不重复写 history。
     */
    recordDispatch(id, taskIds) {
      const record = records.get(id) ?? io.readFromDisk(id)
      if (!record) return fail(CODES.WORK_ORDER_NOT_FOUND, `找不到任务书：${id}`, { workOrderId: id })

      const merged = Array.isArray(taskIds) ? [...new Set(taskIds.filter((taskId) => typeof taskId === 'string' && taskId !== ''))] : []
      const previous = Array.isArray(record.dispatchedTaskIds) ? record.dispatchedTaskIds : []
      const added = merged.filter((taskId) => !previous.includes(taskId))
      if (added.length === 0) {
        return {
          ok: true,
          workOrderId: id,
          rev: record.meta.rev,
          added: [],
          dispatchedTaskIds: [...previous],
          idempotent: true,
        }
      }

      const nextRecord = clone(record)
      nextRecord.dispatchedTaskIds = [...previous, ...added]
      nextRecord.meta.rev += 1
      nextRecord.meta.updated_at = nowIso()
      nextRecord.history.push({
        status: nextRecord.status,
        action: 'record-dispatch',
        created: added,
        dispatchedTaskIds: [...nextRecord.dispatchedTaskIds],
        rev: nextRecord.meta.rev,
        at: nextRecord.meta.updated_at,
        by: 'butler',
      })
      completeFields(nextRecord)

      const written = persistSafe(nextRecord)
      if (!written.ok) return written
      records.set(id, nextRecord)
      return {
        ok: true,
        workOrderId: id,
        rev: nextRecord.meta.rev,
        added,
        dispatchedTaskIds: [...nextRecord.dispatchedTaskIds],
        idempotent: false,
      }
    },

    /** 最小任务记忆：只记 must_hold / not_doing（任务书 §二.3），按 taskKind 覆盖写。 */
    remember(tasks, taskKind) {
      return memory.remember(tasks, taskKind)
    },

    recall(taskKind) {
      return memory.recall(taskKind)
    },
  }

  // 装配扫描：实现拆到 `src/services/startup-scan.js`（t11 review：「单文件职责混杂」）。
  //
  // 为什么能拆、也必须拆：扫描的失败语义与建单/推进相反——后者要返回结构化错误让调用方处理，
  // 前者只该记日志、绝不能让装配失败。两种语义混在一个文件里，读代码的人迟早会把
  // 「扫描失败」当「存储坏了」处理。
  //
  // 这里只保留一次调用与结果挂载；判据（只有盘上装到过单才扫）留在调用点，因为那取决于
  // 本文件才知道的 `root` 与 `records`。
  if (root !== '' && records.size > 0) {
    const swept = runStartupScan({ store, logger })
    startupScan.scanned = swept.scanned
    startupScan.applied = swept.applied
    startupScan.failed = swept.failed
  }

  return {
    ok: true,
    store,
    root,
    mode: root === '' ? 'memory' : 'disk',
    degraded,
    startupScan,
    dispose: () => {
      records.clear()
      memory.dispose()
    },
  }
}
