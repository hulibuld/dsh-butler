/**
 * 工单状态机 —— 任务书 §六（第 54–62 行）的唯一真源。
 *
 * 三件事写死在这里，别处不许再写一份：
 *   1. `TRANSITIONS`：谁能走到谁。新增迁移必须同步任务书与 docs/交接.md §12 的迁移表。
 *   2. `PROMOTERS`：每条边**只归谁推**（用户 / Butler / 执行体 / 启动扫描 / 自动归档）。
 *      身份由工具入口决定，不接受入参自报。
 *   3. `TIME_THRESHOLDS`：三个惰性阈值。本包零定时器——判定点只有两处：
      装配时的一次扫描 + 任一入口对涉及单的惰性判定，且幂等。
 *
 * 非法迁移一律拒绝，并给一句人话 + 真正能走的下一步（`describeIllegalTransition`）。
 *
 * 收在 src/core/ 里，src/services/work-order-store.js 只负责落盘与方法编排，并原样
 * re-export 本文件的契约数据（包内只有一套实现，不许出现第二份 TRANSITIONS）。
 */

/** 当前生效的状态机版本。改表就要加这个数，方便旧单对账。 */
export const STATE_MACHINE_VERSION = 1

/**
 * 合法迁移表（11 态）。
 *
 * 主链：draft → confirmed → dispatched → running → reported → closed
 * 分支：expired（派出去没人接）/ failed（失败报告）/ cancelled（用户说停）/
 *       abandoned（用户三天不回）/ interrupted（status 与 updated_at 长期不一致）
 */
export const TRANSITIONS = Object.freeze({
  draft: Object.freeze(['confirmed', 'cancelled', 'abandoned']),
  confirmed: Object.freeze(['dispatched', 'cancelled', 'abandoned']),
  dispatched: Object.freeze(['running', 'expired', 'cancelled']),
  running: Object.freeze(['reported', 'failed', 'cancelled', 'interrupted']),
  reported: Object.freeze(['closed', 'cancelled']),
  closed: Object.freeze([]),
  expired: Object.freeze(['closed', 'cancelled']),
  failed: Object.freeze(['closed', 'cancelled']),
  cancelled: Object.freeze([]),
  abandoned: Object.freeze(['closed', 'cancelled']),
  interrupted: Object.freeze(['running', 'cancelled']),
})

/** 全部状态名（用于校验与报错里列「本状态机认哪些状态」）。 */
export const STATUSES = Object.freeze(Object.keys(TRANSITIONS))

/** 终态：不再有出边。 */
export const TERMINAL_STATUSES = Object.freeze(['closed', 'cancelled'])

/** 状态的中文名。只用于人话报错，不参与判定。 */
export const STATUS_LABELS = Object.freeze({
  draft: '草稿',
  confirmed: '已确认',
  dispatched: '已派出',
  running: '执行中',
  reported: '已报回',
  closed: '已结单',
  expired: '无人接（超时）',
  failed: '失败',
  cancelled: '已撤销',
  abandoned: '已弃单',
  interrupted: '中断（状态与时间不一致）',
})

/**
 * 推进者矩阵（任务书 §六 第 60 行「推进者写死」）。
 *
 * key = "<from>-><to>"；value = 允许推进的身份列表。不在列表里的身份一律
 * E_PROMOTER_NOT_ALLOWED，而不是「只把 by 写进 history 就算了」。
 *
 * 身份取值固定五个：user / butler / executor / butler:scan / auto-archive。
 * 新增身份先改这里，并在 docs/交接.md §12 的迁移表补一行。
 */
export const PROMOTERS = Object.freeze({
  // 主链五条（任务书 §六 逐字）
  'draft->confirmed': Object.freeze(['user']),
  'confirmed->dispatched': Object.freeze(['butler']),
  'dispatched->running': Object.freeze(['executor']),
  'running->reported': Object.freeze(['executor']),
  'running->failed': Object.freeze(['executor']),
  'reported->closed': Object.freeze(['user', 'auto-archive']),

  // 用户说停
  'draft->cancelled': Object.freeze(['user']),
  'confirmed->cancelled': Object.freeze(['user']),
  'dispatched->cancelled': Object.freeze(['user']),
  'running->cancelled': Object.freeze(['user']),
  'reported->cancelled': Object.freeze(['user']),
  'expired->cancelled': Object.freeze(['user']),
  'failed->cancelled': Object.freeze(['user']),
  'abandoned->cancelled': Object.freeze(['user']),
  'interrupted->cancelled': Object.freeze(['user']),

  // 时间分支，只归启动扫描（零定时器，见文件头）
  'dispatched->expired': Object.freeze(['butler:scan']),
  'draft->abandoned': Object.freeze(['butler:scan']),
  'confirmed->abandoned': Object.freeze(['butler:scan']),
  // §六 第 62 行：status 与 updated_at 长期不一致 → 启动时标 interrupted
  'running->interrupted': Object.freeze(['butler:scan']),

  // 收尾（用户或自动归档）
  'expired->closed': Object.freeze(['user', 'auto-archive']),
  'failed->closed': Object.freeze(['user', 'auto-archive']),
  'abandoned->closed': Object.freeze(['user', 'auto-archive']),

  // 中断后由用户决定续跑还是弃掉
  'interrupted->running': Object.freeze(['user']),
})

/** 合法的推进者身份全集。 */
export const PROMOTER_IDENTITIES = Object.freeze(['user', 'butler', 'executor', 'butler:scan', 'auto-archive'])

/**
 * 三个惰性判定阈值（任务书 §六 第 58 / 62 行），单位毫秒。
 * 不装定时器：只在「装配扫描」与「读取单条」两处按 now 与 updated_at 的差判一次。
 */
export const TIME_THRESHOLDS = Object.freeze({
  /** running 超过 24h 没动静 → interrupted */
  INTERRUPTED_STALE_MS: 24 * 60 * 60 * 1000,
  /** draft / confirmed 超过 3 天没回应 → abandoned */
  ABANDONED_MS: 3 * 24 * 60 * 60 * 1000,
  /** dispatched 超过 6h 没人认领 → expired */
  EXPIRED_CLAIM_MS: 6 * 60 * 60 * 1000,
})

/**
 * 从某个状态出发能走的下一步。
 *
 * @param {string} status
 * @returns {string[]}
 */
export function allowedNext(status) {
  const list = TRANSITIONS[status]
  return Array.isArray(list) ? [...list] : []
}

/**
 * 这条边允许哪些身份推。
 *
 * @param {string} from
 * @param {string} to
 * @returns {string[]}
 */
export function promotersOf(from, to) {
  const list = PROMOTERS[`${from}->${to}`]
  return Array.isArray(list) ? [...list] : []
}

/**
 * 这条边是否存在（不管身份）。
 *
 * @param {string} from
 * @param {string} to
 * @returns {boolean}
 */
export function isLegalTransition(from, to) {
  return allowedNext(from).includes(to)
}

/**
 * 把人话错误拼出来：现在在哪、为什么不能走、能走的是哪些。
 *
 * 例：「这单现在是「已派出（dispatched）」，不能直接走到「已结单（closed）」。
 *      能走的是：认领（running）/ 超时（expired）/ 撤销（cancelled）。」
 *
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
export function describeIllegalTransition(from, to) {
  const label = (status) => `${STATUS_LABELS[status] ?? '未知状态'}（${status}）`
  const allowed = allowedNext(from)
  const tail = allowed.length === 0
    ? '它是终态，不能再去别处。'
    : `能走的是：${allowed.map((status) => `${STATUS_LABELS[status] ?? status}（${status}）`).join(' / ')}。`
  return `这单现在是「${label(from)}」，不能直接走到「${label(to)}」。${tail}`
}

/**
 * 推进者不匹配时的人话。
 *
 * @param {string} from
 * @param {string} to
 * @param {string} by
 * @returns {string}
 */
export function describeWrongPromoter(from, to, by) {
  const promoters = promotersOf(from, to)
  const who = promoters.length === 0 ? '（这条边没有定义推进者）' : promoters.join(' / ')
  return `「${STATUS_LABELS[from] ?? from} → ${STATUS_LABELS[to] ?? to}」只由 ${who} 推进，这次的身份是「${by}」。`
}

/**
 * 惰性判定：按 now 与 updated_at 的差给出「是否该进分支状态」。只用于读，不写盘、不装定时器。
 *
 * @param {{ status: string, meta?: { updated_at?: string } }} record
 * @param {number} [now] 毫秒时间戳
 * @param {{ interruptedMs?: number, abandonedMs?: number, expiredMs?: number }} [thresholds]
 * @returns {{ suggested: string | null, elapsedMs: number }}
 */
/**
 * 统一时间解析口径（t10 F-16）：数字时间戳原样认，字符串走 Date.parse，
 * 缺失/为空/解析失败统一返回 null。stalled 与 lazyStatusOf 共用这一个实现，
 * 免得「一个认数字一个不认」导致同一张单在两处被判成不同状态。
 *
 * @param {unknown} value
 * @returns {number | null}
 */
export function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 停滞判据的单一真源（t7）：只认三个「本该在动」的状态，`updated_at` 距今超过 24 小时算卡住。
 *
 * 为什么放在这里：`listWorkOrders` 派生 `stalled`、仪表盘健康段数「卡住几单」，两处必须是同一套口径；
 * 各抄一份迟早会漂（一边认 `>` 一边认 `>=`、一边认数字时间一边不认）。时间解析复用上面的 `toMs`。
 *
 * 三条已定语义（读数时判，不落盘、不装定时器）：
 *   - 只用 `>` 不用 `>=`：整 24 小时判不卡，免得刚满一天的单因毫秒抖动被标成卡住；
 *   - 时间缺失、为空、解析不出来一律判不卡、不抛错 —— 面板不能因为一张单的时间坏了就打不开；
 *   - 同一批读数必须共用一个 `now`，否则边界会抖。
 */
export const STALLED_THRESHOLD_MS = 24 * 60 * 60 * 1000

/** 「本该在动」的三个状态：只有它们能谈「卡住」。 */
export const STALLED_STATUSES = Object.freeze(['confirmed', 'dispatched', 'running'])

/**
 * 这张单算不算卡住。
 *
 * 时间字段三种形态都认：`updated_at`（工单 store 的投影）、`meta.updated_at`（盘上原样）、
 * `updatedAt`（仪表盘 fs IO 的驼峰投影）—— 同一张单从两条路读回来必须判成同一个结果。
 *
 * @param {{ status?: string, updated_at?: unknown, updatedAt?: unknown, meta?: { updated_at?: unknown } }} item
 * @param {number} [now] 毫秒时间戳；一批读数只取一次
 * @returns {boolean}
 */
export function isStalledOrder(item, now = Date.now()) {
  if (!STALLED_STATUSES.includes(item?.status)) return false
  const at = toMs(item?.updated_at ?? item?.meta?.updated_at ?? item?.updatedAt)
  if (at === null) return false
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  return nowMs - at > STALLED_THRESHOLD_MS
}

export function lazyStatusOf(record, now = Date.now(), thresholds = {}) {
  const updatedAt = toMs(record && record.meta ? record.meta.updated_at : undefined) ?? NaN
  if (!Number.isFinite(updatedAt)) return { suggested: null, elapsedMs: 0 }
  const elapsed = now - updatedAt
  const interruptedMs = thresholds.interruptedMs ?? TIME_THRESHOLDS.INTERRUPTED_STALE_MS
  const abandonedMs = thresholds.abandonedMs ?? TIME_THRESHOLDS.ABANDONED_MS
  const expiredMs = thresholds.expiredMs ?? TIME_THRESHOLDS.EXPIRED_CLAIM_MS

  if (record.status === 'dispatched' && elapsed >= expiredMs) return { suggested: 'expired', elapsedMs: elapsed }
  if ((record.status === 'draft' || record.status === 'confirmed') && elapsed >= abandonedMs) {
    return { suggested: 'abandoned', elapsedMs: elapsed }
  }
  if (record.status === 'running' && elapsed >= interruptedMs) return { suggested: 'interrupted', elapsedMs: elapsed }
  return { suggested: null, elapsedMs: elapsed }
}

/**
 * 装配期扫描 —— 从 work-order-store.js 外移的单一职责（t11 finding）。
 *
 * 为什么放在状态机这个模块：装配扫描的本质就是「用时间阈值对整盘做一次惰性推进」，
 * 而阈值与转移规则正是本模块的职责；放在这里，判定规则与执行点不再分居两个文件。
 *
 * 为什么必须外移：扫描的失败语义与建单/推进相反——后者要返回结构化错误让调用方处理，
 * 前者只该记日志、绝不能让装配失败。两种语义混在一个文件里，读代码的人迟早会把
 * 「扫描失败」当「存储坏了」处理。
 *
 * 零定时器：只在装配期被调一次，不注册 timer、不订阅事件。
 *
 * @param {{ store?: { scan?: () => object }, logger?: object }} deps
 * @returns {{ scanned: number, applied: object[], failed: string | null }}
 */
export function runStartupScan(deps = {}) {
  const store = deps.store
  const logger = deps.logger
  const result = { scanned: 0, applied: [], failed: null }

  if (!store || typeof store.scan !== 'function') {
    result.failed = 'store.scan 不可用'
    if (logger && typeof logger.warn === 'function') logger.warn(`装配扫描跳过：${result.failed}`)
    return result
  }

  try {
    const swept = store.scan()
    result.scanned = Number.isInteger(swept && swept.scanned) ? swept.scanned : 0
    result.applied = Array.isArray(swept && swept.applied) ? swept.applied : []
    if (result.applied.length > 0 && logger && typeof logger.info === 'function') {
      const detail = result.applied.map((item) => `${item.id}:${item.from}→${item.to}`).join('、')
      logger.info(`装配扫描：${result.applied.length} 张工单按时间阈值迁移（${detail}）`)
    }
  } catch (error) {
    result.failed = error instanceof Error ? error.message : String(error)
    if (logger && typeof logger.warn === 'function') logger.warn(`装配扫描失败：${result.failed}`)
  }

  return result
}
