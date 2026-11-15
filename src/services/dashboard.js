/**
 * 仪表盘聚合 —— 纯函数 + 一次只读采集：打开即快照、手动刷新、无定时器。
 *
 * 口径来源（两份证据文件，不替它们下新结论）：
 *   - docs/交接.md §24（宿主能力取证）：cost-meter 账本的字段与单位、work_orders 目录计数、
 *     备份快照接口，以及「首字延迟」「失败率」在宿主落盘里取不到这一事实。
 *   - docs/交接.md §25（成熟实现的借鉴）：累计花费按天序列、平均单价（总价 ÷ 调用次数）、
 *     按 provider:model 分桶三个指标口径。来源为 Broadcom DX OOM「LLM Cost and Token Usage Dashboard」
 *     文档摘要与 vahid8/llm-gateway 摘要（摘要里没有版本号，故只借口径，代码全部自研）。
 *
 * 借用纪律：不引入第三方运行时依赖；所有 IO 走注入的 io 对象；纯聚合函数不碰文件系统。
 * 只读纪律：本模块只有 readdir / readFile / stat 三个读操作，没有任何写路径。
 * 不可得纪律：宿主没落盘的指标返回 { available: false, reason }，不填 0、不估算、不冒充。
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

// 卡住判定与 team-service.listWorkOrders 的 stalled 布尔同一份函数（state-machine.js），
// 本模块只调用，不再抄第二份阈值与状态白名单。
import { isStalledOrder } from '../core/state-machine.js'

/** 快照结构版本：加字段升版本，消费方按版本分支。 */
export const DASHBOARD_SCHEMA_VERSION = 1

/**
 * 指标顺序（排序稳定的唯一真源）：快照里 metrics 永远按这个顺序出，
 * 不按可用性、不按数值大小重排，保证同一次输入两次调用逐字节一致。
 */
export const DASHBOARD_METRIC_ORDER = Object.freeze([
  'usage',
  'cost',
  'modelAvailability',
  'latency',
  'failureRate',
  'backlog',
  'disk',
  'backup',
])

/** 不可得时的降级文案：每条都写清「哪个数据源里没有什么」，不写「暂无」。 */
export const UNAVAILABLE_REASONS = Object.freeze({
  usage:
    '没有读到 cost-meter 账本：$DSH_HOME/storages/cost-meter/ledger.json 不存在或不是合法 JSON（t1 取证给出的可用数据源）。',
  cost:
    '花费与 token 字段同源：账本缺失时花费一并不可用，$, costCny, costEur 均取不到。',
  modelAvailability:
    '账本里没有 byProviderModel：无法按 provider:model 分桶，也列不出实际发生过的调用（本项只是用量分桶，不含探活与失败率）。',
  latency:
    '宿主未落盘首字延迟：账本与 usage-cache 事件里没有 latency / ttft / firstTokenMs / durationMs / elapsedMs 字段（t1 取证字段计数为 0），不可用。',
  failureRate:
    '宿主未落盘请求失败记录：会话事件类型只有 session / turn/start / step/start / request/header / assistant/message / tool/call / turn/end，没有 error 或 failure 类型（t1 取证），不可用。',
  backlog:
    '工单根目录没有可读的 index.json：无法按 status 计数。',
  disk:
    '工单根目录不可读：无法统计文件数与字节数。',
  backup:
    '没有读到备份目录，也没有拿到快照清单：备份状态不可用。',
  snapshotList:
    '快照目录 $DSH_HOME/dsh-config-manager/snapshots 读不到：插件不调用宿主工具 config_list_snapshots，只读这个目录。',
  runningSessions:
    '宿主没把「正在跑的会话」清单交给仪表盘：会话运行时只有 sessions/<profile>/session-* 目录与 zstd 归档，没有可读的运行态清单，插件不扫目录瞎数，这一项留空。',
  stalledOrders:
    '工单根目录没有可读的 index.json：没有 status 与 updated_at 就算不出卡住几张，这一项留空（不填 0）。',
  stalledOrdersNoClock:
    '没有可信的时间基准（快照的 generatedAt 取不到）：24 小时阈值无从比较，卡住数留空（不填 0）。',
  totalActiveOrders:
    '队列积压算不出 open：没有可读的 index.json 就没有「未终结几张」，这一项留空（不填 0）。',
})

/**
 * 四舍五入到指定小数位，输入不合法时返回 null（不返回 0，避免把缺失伪装成零）。
 *
 * @param {unknown} value
 * @param {number} [digits]
 * @returns {number | null}
 */
function round(value, digits = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 取一个非负数值，缺失或非法时按 0 计（用于累加器，不用于对外数值）。
 *
 * @param {unknown} value
 * @returns {number}
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * 把账本的 days 字典按日期升序摊成数组。
 *
 * @param {unknown} ledger
 * @returns {Array<Record<string, unknown>>}
 */
function daysOf(ledger) {
  if (!ledger || typeof ledger !== 'object') return []
  const days = /** @type {any} */ (ledger).days
  if (!days || typeof days !== 'object') return []
  return Object.keys(days)
    .sort()
    .map((key) => {
      const day = days[key]
      if (!day || typeof day !== 'object') return { date: key }
      return { ...day, date: typeof day.date === 'string' && day.date !== '' ? day.date : key }
    })
}

/**
 * 造一个指标条目。顺序与字段固定，方便消费方逐项渲染。
 *
 * @param {string} id
 * @param {string} label
 * @param {{ available: boolean, value?: unknown, reason?: string, unit?: string }} data
 * @returns {object}
 */
function metric(id, label, data) {
  const entry = { id, label, available: data.available === true }
  if (typeof data.unit === 'string') entry.unit = data.unit
  if (entry.available) entry.value = data.value
  else entry.reason = typeof data.reason === 'string' && data.reason !== '' ? data.reason : '不可用'
  return entry
}

/**
 * token 用量：账本按天的 input/output/cacheRead/cacheWrite/reasoning/calls 累加。
 * 单位是个（t1 取证：input 7742953 即 7 742 953 tokens）。
 *
 * @param {unknown} ledger
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateUsage(ledger) {
  const days = daysOf(ledger)
  if (days.length === 0) return { available: false, reason: UNAVAILABLE_REASONS.usage }

  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0 }
  const series = []
  for (const day of days) {
    const row = {
      date: day.date,
      input: num(day.input),
      output: num(day.output),
      cacheRead: num(day.cacheRead),
      cacheWrite: num(day.cacheWrite),
      reasoning: num(day.reasoning),
      calls: num(day.calls),
    }
    total.input += row.input
    total.output += row.output
    total.cacheRead += row.cacheRead
    total.cacheWrite += row.cacheWrite
    total.reasoning += row.reasoning
    total.calls += row.calls
    series.push(row)
  }

  return { available: true, unit: 'tokens', value: { total, days: series } }
}

/**
 * 花费：按天序列 + 累计 + 平均单价（累计花费 ÷ 调用次数，借 t12 的口径）。
 * 币种以账本 config.currency 为准；costCny 缺失时退回 cost 乘汇率，两者都没有就记 null。
 *
 * @param {unknown} ledger
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateCost(ledger) {
  const days = daysOf(ledger)
  if (days.length === 0) return { available: false, reason: UNAVAILABLE_REASONS.cost }

  const config = ledger && typeof ledger === 'object' && ledger.config && typeof ledger.config === 'object' ? ledger.config : {}
  const currency = typeof config.currency === 'string' && config.currency !== '' ? config.currency : 'CNY'
  const fx = config.fxRates && typeof config.fxRates === 'object' ? num(config.fxRates.CNY) : 0

  const series = []
  let totalMain = 0
  let totalUsd = 0
  let calls = 0
  for (const day of days) {
    const usd = typeof day.cost === 'number' ? day.cost : num(day.apiCost)
    const main = typeof day.costCny === 'number' ? day.costCny : usd * (fx > 0 ? fx : 1)
    const dayCalls = num(day.calls)
    totalMain += main
    totalUsd += usd
    calls += dayCalls
    series.push({ date: day.date, cost: round(main, 4), costUsd: round(usd, 4), calls: dayCalls })
  }

  return {
    available: true,
    unit: currency,
    value: {
      currency,
      total: round(totalMain, 4),
      totalUsd: round(totalUsd, 4),
      calls,
      avgUnitCost: calls > 0 ? round(totalMain / calls, 4) : null,
      days: series,
    },
  }
}

/**
 * 模型可用性：只列实际发生过的调用（按 provider:model 分桶），按花费降序、同额按名字升序。
 * 不做探活——宿主没有探活记录（t1 取证），这一点写进 value.basis，不让读者误解成在线检查。
 *
 * @param {unknown} ledger
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateModelAvailability(ledger) {
  const days = daysOf(ledger)
  if (days.length === 0) return { available: false, reason: UNAVAILABLE_REASONS.modelAvailability }

  /** @type {Map<string, { key: string, calls: number, cost: number, input: number, output: number }>} */
  const buckets = new Map()
  for (const day of days) {
    const byModel = day.byProviderModel
    if (!byModel || typeof byModel !== 'object') continue
    for (const key of Object.keys(byModel)) {
      const row = byModel[key]
      if (!row || typeof row !== 'object') continue
      const current = buckets.get(key) ?? { key, calls: 0, cost: 0, input: 0, output: 0 }
      current.calls += num(row.calls)
      current.cost += typeof row.costCny === 'number' ? row.costCny : num(row.cost)
      current.input += num(row.input)
      current.output += num(row.output)
      buckets.set(key, current)
    }
  }

  if (buckets.size === 0) return { available: false, reason: UNAVAILABLE_REASONS.modelAvailability }

  const models = [...buckets.values()]
    .map((row) => ({
      key: row.key,
      provider: row.key.includes(':') ? row.key.slice(0, row.key.indexOf(':')) : '',
      model: row.key.includes(':') ? row.key.slice(row.key.indexOf(':') + 1) : row.key,
      calls: row.calls,
      cost: round(row.cost, 4),
      input: row.input,
      output: row.output,
    }))
    .sort((a, b) => {
      const diff = (b.cost ?? 0) - (a.cost ?? 0)
      if (diff !== 0) return diff
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    })

  return {
    available: true,
    value: {
      basis: '实际发生过的调用（无探活记录，未被调用的模型不出现）',
      models,
    },
  }
}

/**
 * 队列积压：按 status 计数，另给「未终结」条数。
 * 终结状态按项目现有状态机口径取：completed / cancelled / archived / done。
 *
 * @param {Array<{ id?: string, status?: string, updatedAt?: string | null }>} orders
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateBacklog(orders) {
  const list = Array.isArray(orders) ? orders : []
  if (list.length === 0) return { available: false, reason: UNAVAILABLE_REASONS.backlog }

  const terminal = new Set(['completed', 'cancelled', 'archived', 'done'])
  /** @type {Record<string, number>} */
  const byStatus = {}
  let open = 0
  let latest = null
  for (const order of list) {
    const status = typeof order.status === 'string' && order.status !== '' ? order.status : 'unknown'
    byStatus[status] = (byStatus[status] ?? 0) + 1
    if (!terminal.has(status)) open += 1
    const at = typeof order.updatedAt === 'string' ? order.updatedAt : ''
    if (at !== '' && (latest === null || at > latest)) latest = at
  }

  const statuses = Object.keys(byStatus).sort()
  const normalized = {}
  for (const status of statuses) normalized[status] = byStatus[status]

  return { available: true, value: { total: list.length, open, byStatus: normalized, latestUpdatedAt: latest } }
}

/**
 * 磁盘增长：落盘根的文件数与字节数，另给按日增量（按 mtime 分桶，日期升序）。
 *
 * @param {Array<{ path?: string, bytes?: number, mtime?: number }>} files
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateDisk(files) {
  const list = Array.isArray(files) ? files : []
  if (list.length === 0) return { available: false, reason: UNAVAILABLE_REASONS.disk }

  const buckets = new Map()
  let totalBytes = 0
  for (const file of list) {
    const bytes = num(file.bytes)
    totalBytes += bytes
    const mtime = typeof file.mtime === 'number' && Number.isFinite(file.mtime) ? file.mtime : 0
    const date = mtime > 0 ? new Date(mtime).toISOString().slice(0, 10) : 'unknown'
    const current = buckets.get(date) ?? { date, files: 0, bytes: 0 }
    current.files += 1
    current.bytes += bytes
    buckets.set(date, current)
  }

  const byDay = [...buckets.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  return { available: true, unit: 'bytes', value: { files: list.length, totalBytes, byDay } }
}

/**
 * 备份状态：快照清单条数 + 最近一条 + 备份目录条数与最近目录。
 * t12 没找到可借鉴实现，这三项是本地可算的事实（自研）。
 *
 * @param {{ snapshots?: Array<Record<string, unknown>>, directories?: Array<{ name?: string, createdAt?: string | null }> }} input
 * @returns {{ available: boolean, value?: object, reason?: string }}
 */
export function aggregateBackup(input) {
  const snapshots = Array.isArray(input?.snapshots) ? input.snapshots : []
  const directories = Array.isArray(input?.directories) ? input.directories : []
  const files = Array.isArray(input?.files) ? input.files : []
  const snapshotsError = typeof input?.snapshotsError === 'string' ? input.snapshotsError : ''
  const directoriesError = typeof input?.directoriesError === 'string' ? input.directoriesError : ''

  if (snapshots.length === 0 && directories.length === 0) {
    return { available: false, reason: UNAVAILABLE_REASONS.backup }
  }

  // 三路来源各自判定：读到 0 条与读不到必须分开说。快照读的是真实目录
  // $DSH_HOME/dsh-config-manager/snapshots（manifest.json + snapshot.json），
  // 不调用宿主工具 config_list_snapshots（那是宿主工具，不在插件可调用面）。
  const snapshotList = snapshotsError !== ''
    ? { available: false, reason: `快照目录读不到：${snapshotsError}` }
    : {
      available: true,
      source: input?.snapshotsInjected === true
        ? 'injected（调用方提供清单）'
        : 'fs:$DSH_HOME/dsh-config-manager/snapshots',
      count: snapshots.length,
    }
  const directoryList = directoriesError !== ''
    ? { available: false, reason: `备份目录读不到：${directoriesError}` }
    : { available: true, source: 'fs:$DSH_HOME/backups（仅目录，单文件另计）', count: directories.length }

  const latestSnapshot = snapshots.length > 0 ? { ...snapshots[0] } : null
  const latestDirectory =
    directories
      .filter((entry) => typeof entry?.name === 'string' && entry.name !== '')
      .slice()
      .sort((a, b) => {
        const left = typeof a.createdAt === 'string' ? a.createdAt : ''
        const right = typeof b.createdAt === 'string' ? b.createdAt : ''
        if (left === right) return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
        return left < right ? 1 : -1
      })[0] ?? null

  let entryCountTotal = 0
  for (const item of snapshots) {
    const count = item && typeof item.entryCount === 'number' && Number.isFinite(item.entryCount) ? item.entryCount : 0
    entryCountTotal += count
  }

  return {
    available: true,
    value: {
      snapshotCount: snapshotsError === '' ? snapshots.length : null,
      latestSnapshot,
      snapshotList,
      entryCountTotal,
      directoryCount: directoriesError === '' ? directories.length : null,
      latestDirectory,
      directoryList,
      fileCount: files.length,
      basis:
        '快照清单读 $DSH_HOME/dsh-config-manager/snapshots（manifest.json 的 entryCount + snapshot.json 的 id/createdAt，读不到只给目录名与 mtime）；备份目录读 $DSH_HOME/backups（只数目录，*.bak-* 等单文件另计）；不调用宿主工具 config_list_snapshots',
    },
  }
}

// 工作区健康：现在几个会话在跑、几张单卡住超过 24 小时、还有几张没终结。
//
// 三路真源各自独立判定，拿不到的那一项整个键不出现（另在 unavailable 里留一条原因），
// 绝不填 0 冒充健康 —— 真的读到 0 条时才出 0。卡住的判定复用 state-machine.js 的
// isStalledOrder：与 team-service.listWorkOrders 的 stalled 布尔是同一份函数与同一套阈值。
//
// @param {{ orders?: unknown, backlog?: any, runningSessions?: unknown, now?: unknown }} input
// @returns {object}
export function computeHealth(input = {}) {
  const health = {}
  const unavailable = {}
  const backlog = input?.backlog
  const orders = Array.isArray(input?.orders) ? input.orders : []
  const now = typeof input?.now === 'number' && Number.isFinite(input.now) && input.now > 0 ? input.now : null

  // 会话数只认调用方注入的、已经过滤好的「在跑」清单。本模块只读文件系统，
  // 不扫 $DSH_HOME/sessions（那里只有 session-* 目录、zstd 归档与锁文件，没有运行态清单）。
  if (Array.isArray(input?.runningSessions)) {
    health.runningSessions = input.runningSessions.length
  } else {
    unavailable.runningSessions = UNAVAILABLE_REASONS.runningSessions
  }

  // 未终结张数与「队列积压」同一份口径（backlog.value.open），不另立第二套终结集合。
  if (backlog !== undefined && backlog !== null && backlog.available === true && typeof backlog.value?.open === 'number') {
    health.totalActiveOrders = backlog.value.open
  } else {
    unavailable.totalActiveOrders = typeof backlog?.reason === 'string' && backlog.reason !== ''
      ? backlog.reason
      : UNAVAILABLE_REASONS.totalActiveOrders
  }

  // 卡住张数：先看时间基准，再看工单清单可不可信（读失败时 0 条不能当作「没有工单」）。
  if (now === null) {
    unavailable.stalledOrders = UNAVAILABLE_REASONS.stalledOrdersNoClock
  } else if (backlog === undefined || backlog === null || backlog.available !== true) {
    unavailable.stalledOrders = typeof backlog?.reason === 'string' && backlog.reason !== ''
      ? backlog.reason
      : UNAVAILABLE_REASONS.stalledOrders
  } else {
    let count = 0
    for (const order of orders) if (isStalledOrder(order, now)) count += 1
    health.stalledOrders = count
  }

  health.unavailable = unavailable
  health.basis = 'runningSessions 取宿主注入的在跑会话清单；totalActiveOrders 取队列积压的 open（status 不在 completed/cancelled/archived/done 的单数）；stalledOrders 取 isStalledOrder（confirmed/dispatched/running 且 updated_at 距今超过 24 小时，与看板的 stalled 布尔同一函数）。'
  return health
}
/**
 * 把五路聚合结果拼成一张快照。纯函数：同样的输入必然得到同样的输出（含字段顺序）。
 *
 * @param {{ generatedAt?: number, ledger?: unknown, orders?: unknown, files?: unknown, snapshots?: unknown, directories?: unknown, ioErrors?: string[] }} input
 * @returns {object}
 */
export function buildSnapshot(input = {}) {
  const generatedAt = typeof input.generatedAt === 'number' && Number.isFinite(input.generatedAt) ? input.generatedAt : 0
  const usage = aggregateUsage(input.ledger)
  const cost = aggregateCost(input.ledger)
  const modelAvailability = aggregateModelAvailability(input.ledger)
  const backlog = aggregateBacklog(/** @type {any[]} */ (input.orders))
  const disk = aggregateDisk(/** @type {any[]} */ (input.files))
  const backup = aggregateBackup({
    snapshots: /** @type {any[]} */ (input.snapshots),
    directories: /** @type {any[]} */ (input.directories),
    files: /** @type {any[]} */ (input.backupFiles),
    snapshotsError: /** @type {string | undefined} */ (input.snapshotsError),
    directoriesError: /** @type {string | undefined} */ (input.directoriesError),
    snapshotsInjected: input.snapshotsInjected === true,
  })

  const metrics = [
    metric('usage', 'token 用量', { ...usage, unit: 'tokens' }),
    metric('cost', '花费', cost),
    metric('modelAvailability', '模型用量分桶（按 provider:model）', modelAvailability),
    metric('latency', '首字延迟', { available: false, reason: UNAVAILABLE_REASONS.latency }),
    metric('failureRate', '失败率', { available: false, reason: UNAVAILABLE_REASONS.failureRate }),
    metric('backlog', '队列积压', backlog),
    metric('disk', '磁盘增长', disk),
    metric('backup', '备份状态', backup),
  ]

  // 健康段与积压同源（同一份 orders、同一份 open 口径），时间基准用快照自己的 generatedAt，
  // 不取新的 Date.now() —— 同一份输入两次调用必须逐字节一致。
  const health = computeHealth({
    orders: input.orders,
    backlog,
    runningSessions: input.runningSessions,
    now: generatedAt,
  })

  const ioErrors = Array.isArray(input.ioErrors) ? [...input.ioErrors] : []
  const degradedListing = ioErrors.length > 0 ? { code: 'E_DASHBOARD_PARTIAL_READ', messages: ioErrors } : null

  // F-10/F-11/F-12（t10 修复）：只要有读失败就标 degraded；并且「读到 0 条且存在读错」
  // 一律改成 available:false 带原因 —— 读到 0 和真的没有，在界面上长得一样，
  // 把前者当后者会让人以为队列干净、磁盘没增长。
  if (degradedListing !== null) {
    for (const item of metrics) {
      if (item.id === 'backlog' || item.id === 'disk' || item.id === 'backup') {
        item.degraded = true
        item.degradedReason = `有 ${ioErrors.length} 处读取失败，计数可能偏小：${ioErrors[0]}`
      }
    }
    const zeroChecks = [
      ['backlog', (value) => value.total === 0, '工单目录读到 0 条但存在读取失败，不能当作「没有工单」'],
      ['disk', (value) => value.files === 0, '落盘树读到 0 个文件但存在读取失败，不能当作「没有增长」'],
    ]
    for (const [id, isEmpty, why] of zeroChecks) {
      const item = metrics.find((entry) => entry.id === id)
      if (item && item.available === true && item.value !== undefined && isEmpty(item.value)) {
        delete item.value
        item.available = false
        item.reason = `${why}：${ioErrors[0]}`
      }
    }
  }

  return {
    schemaVersion: DASHBOARD_SCHEMA_VERSION,
    generatedAt,
    mode: 'snapshot-on-open',
    readOnly: true,
    metrics,
    health,
    ioErrors,
    degradedListing,
  }
}

/**
 * 快照指纹：只覆盖 metrics，不含 generatedAt，保证「同内容不同时刻」也判为相等。
 *
 * @param {object} snapshot
 * @returns {string}
 */
export function snapshotFingerprint(snapshot) {
  const metrics = snapshot && Array.isArray(snapshot.metrics) ? snapshot.metrics : []
  return JSON.stringify(metrics)
}

/**
 * 取 DSH_HOME：优先显式传入，其次环境变量，最后 $HOME/.dsh。
 *
 * @param {string} [explicit]
 * @returns {string}
 */
function resolveHome(explicit) {
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  return join(homedir(), '.dsh')
}

/**
 * 递归收集文件大小与 mtime（只读）。读不到的目录与文件跳过，不让单个错误毁掉整张快照。
 *
 * @param {string} root
 * @returns {Promise<Array<{ path: string, bytes: number, mtime: number }>>}
 */
async function collectFiles(root, errors) {
  const out = []
  const stack = [root]
  const sink = Array.isArray(errors) ? errors : []
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      // F-10（t10 修复）：读不到的目录必须留痕，不能静默少算磁盘量。
      sink.push(`读不到目录 ${dir}：${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        out.push({ path: full, bytes: info.size, mtime: info.mtimeMs })
      } catch (error) {
        // F-10：单个文件读不到也要留痕（此前直接跳过，磁盘增长会静默偏小）。
        sink.push(`读不到文件 ${full}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/**
 * 真实文件系统 IO（只读三件事：读账本、读工单索引、统计落盘树、列备份目录）。
 *
 * @param {{ home?: string, workOrderRoot?: string }} [options]
 * @returns {object}
 */
export function createFsIo(options = {}) {
  const home = resolveHome(options.home)
  // F-11/F-12（t10 修复）：IO 层逐条记下读失败，向上交给 collectDashboard 并进 ioErrors。
  const readErrors = []
  const workOrderRoot =
    typeof options.workOrderRoot === 'string' && options.workOrderRoot !== ''
      ? options.workOrderRoot
      : join(home, 'butler', 'work_orders')

  return {
    now: () => Date.now(),

    async readLedger() {
      const raw = await readFile(join(home, 'storages', 'cost-meter', 'ledger.json'), 'utf8')
      return JSON.parse(raw)
    },

    async listOrders() {
      const entries = await readdir(workOrderRoot, { withFileTypes: true })
      const out = []
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        try {
          const raw = await readFile(join(workOrderRoot, entry.name, 'index.json'), 'utf8')
          const index = JSON.parse(raw)
          out.push({
            id: typeof index.id === 'string' && index.id !== '' ? index.id : entry.name,
            status: typeof index.status === 'string' && index.status !== '' ? index.status : 'unknown',
            updatedAt: typeof index.updated_at === 'string' ? index.updated_at : null,
          })
        } catch (error) {
          // F-11（t10 修复）：单张工单索引读不到必须留痕，否则队列积压会静默少算。
          readErrors.push(`读不到工单索引 ${entry.name}/index.json：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    },

    async statTree() {
      return collectFiles(workOrderRoot, readErrors)
    },

    /** 把这一轮 IO 层记下的读错原文交出去（只读，不改任何文件）。 */
    readErrors() {
      return readErrors.slice()
    },

    /**
     * 读真实快照仓库：$DSH_HOME/dsh-config-manager/snapshots/<id>/。
     * 字段名来自实测：manifest.json 有 schemaVersion / snapshotId / entryCount / blobHashes / metadataHash；
     * snapshot.json 有 id / createdAt / sourceZip / entries。任一份缺失就退到另一份，两份都缺只给目录名与 mtime。
     */
    async listSnapshots() {
      const root = join(home, 'dsh-config-manager', 'snapshots')
      const entries = await readdir(root, { withFileTypes: true })
      const out = []
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const dir = join(root, entry.name)
        let manifest = null
        let snapshot = null
        let mtime = null
        try {
          manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
        } catch {
          // 没有 manifest.json：退到 snapshot.json 与目录 mtime
        }
        try {
          snapshot = JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8'))
        } catch {
          // 没有 snapshot.json：只给 id 与 mtime
        }
        try {
          mtime = new Date((await stat(dir)).mtimeMs).toISOString()
        } catch {
          mtime = null
        }
        out.push({
          id: typeof snapshot?.id === 'string' && snapshot.id !== ''
            ? snapshot.id
            : typeof manifest?.snapshotId === 'string' && manifest.snapshotId !== ''
              ? manifest.snapshotId
              : entry.name,
          snapshotId: typeof manifest?.snapshotId === 'string' ? manifest.snapshotId : entry.name,
          createdAt: typeof snapshot?.createdAt === 'string' ? snapshot.createdAt : mtime,
          sourceZip: typeof snapshot?.sourceZip === 'string' ? snapshot.sourceZip : null,
          entryCount:
            typeof manifest?.entryCount === 'number' && Number.isFinite(manifest.entryCount) ? manifest.entryCount : null,
          manifestPresent: manifest !== null,
          snapshotJsonPresent: snapshot !== null,
        })
      }
      return out.sort((a, b) => {
        const left = typeof a.createdAt === 'string' ? a.createdAt : ''
        const right = typeof b.createdAt === 'string' ? b.createdAt : ''
        if (left === right) return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
        return left < right ? 1 : -1
      })
    },

    async listBackupDirectories() {
      const root = join(home, 'backups')
      const entries = await readdir(root, { withFileTypes: true })
      const out = []
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        try {
          const info = await stat(join(root, entry.name))
          out.push({ name: entry.name, createdAt: new Date(info.mtimeMs).toISOString() })
        } catch {
          // 单个备份目录读不到就跳过
        }
      }
      return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },

    async listBackupFiles() {
      const root = join(home, 'backups')
      const entries = await readdir(root, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isFile())
        .map((entry) => ({ name: entry.name }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },
  }
}

/**
 * 采一次快照：并发只读四路，任何一路失败只记进 ioErrors，不抛。
 *
 * @param {{ io?: object, home?: string, workOrderRoot?: string, config?: object, logger?: object, snapshots?: any[], runningSessions?: any[] }} [runtime]
 * @returns {Promise<object>}
 */
export async function collectDashboard(runtime = {}) {
  const io = runtime.io ?? createFsIo({ home: runtime.home, workOrderRoot: runtime.workOrderRoot })
  const generatedAt = typeof io.now === 'function' ? io.now() : Date.now()
  const ioErrors = []

  const attempt = async (name, fn) => {
    try {
      return await fn()
    } catch (error) {
      ioErrors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  const [ledger, orders, files, snapshotsRead, directories, backupFiles] = await Promise.all([
    attempt('readLedger', () => (typeof io.readLedger === 'function' ? io.readLedger() : undefined)),
    attempt('listOrders', () => (typeof io.listOrders === 'function' ? io.listOrders() : undefined)),
    attempt('statTree', () => (typeof io.statTree === 'function' ? io.statTree() : undefined)),
    attempt('listSnapshots', () => (typeof io.listSnapshots === 'function' ? io.listSnapshots() : undefined)),
    attempt('listBackupDirectories', () =>
      typeof io.listBackupDirectories === 'function' ? io.listBackupDirectories() : undefined,
    ),
    attempt('listBackupFiles', () => (typeof io.listBackupFiles === 'function' ? io.listBackupFiles() : undefined)),
  ])

  const errorOf = (name) => {
    const prefix = `${name}:`
    const hit = ioErrors.find((line) => line.startsWith(prefix))
    return hit === undefined ? '' : hit.slice(prefix.length).trim()
  }

  // F-12（t10 修复）：把 IO 层记下的逐条读错并进 ioErrors，供 buildSnapshot 标 degraded。
  if (typeof io.readErrors === 'function') {
    for (const line of io.readErrors()) ioErrors.push(line)
  }

  // 调用方显式给的清单优先（测试与面板可注入），否则用目录读到的结果。
  const injected = Array.isArray(runtime.snapshots) && runtime.snapshots.length > 0 ? runtime.snapshots : null
  let snapshotsError = errorOf('listSnapshots')
  if (injected === null && typeof io.listSnapshots !== 'function') {
    snapshotsError = 'io 未提供 listSnapshots：读不到 $DSH_HOME/dsh-config-manager/snapshots'
  }

  return buildSnapshot({
    generatedAt,
    ledger,
    orders: orders ?? [],
    files: files ?? [],
    snapshots: injected ?? snapshotsRead ?? [],
    snapshotsInjected: injected !== null,
    directories: directories ?? [],
    backupFiles: backupFiles ?? [],
    snapshotsError,
    directoriesError: errorOf('listBackupDirectories'),
    // 在跑的会话清单只能由调用方注入（宿主 sessions 服务是进程内对象，本模块不碰宿主）；
    // 没注入时健康段不给这个字段，也不填 0。
    runningSessions: runtime.runningSessions,
    ioErrors,
  })
}

/**
 * 渲染成人读文本（命令返回与面板卡共用同一份文字，不再各写一套）。
 *
 * @param {object} snapshot
 * @returns {string}
 */
export function renderDashboard(snapshot) {
  const lines = []
  const metrics = snapshot && Array.isArray(snapshot.metrics) ? snapshot.metrics : []
  lines.push(`管家仪表盘（打开即快照，手动刷新；生成于 ${new Date(snapshot?.generatedAt ?? 0).toISOString()}）`)
  // 入口说明：本插件自 2026-11-11 起是双入口（host + client），客户端仪表盘卡片走
  // `/api/dsh-butler/dashboard`；这条命令行的出口仍然保留，给不进界面的场景用。
  lines.push('入口说明：界面里看「仪表盘」小组件；命令行走 /butler dashboard。两边取的是同一份 /dashboard 快照。')

  for (const item of metrics) {
    if (item.available === false) {
      lines.push(`  ${item.label}：不可用 —— ${item.reason}`)
      continue
    }
    if (item.id === 'usage') {
      const total = item.value.total
      lines.push(
        `  ${item.label}：输入 ${total.input} / 输出 ${total.output} / 缓存读 ${total.cacheRead} / 缓存写 ${total.cacheWrite} / 推理 ${total.reasoning}（tokens），调用 ${total.calls} 次`,
      )
      continue
    }
    if (item.id === 'cost') {
      const value = item.value
      lines.push(
        `  ${item.label}：累计 ${value.total} ${value.currency}（${value.calls} 次调用，平均单价 ${value.avgUnitCost ?? '不可算'}），按天 ${value.days.length} 条`,
      )
      continue
    }
    if (item.id === 'modelAvailability') {
      const models = item.value.models
      lines.push(`  ${item.label}：${models.length} 个 provider:model 分桶`)
      lines.push(`    口径：${item.value.basis}`)
      for (const model of models) {
        lines.push(`    ${model.key}：调用 ${model.calls} 次，花费 ${model.cost}`)
      }
      continue
    }
    if (item.id === 'backlog') {
      const value = item.value
      const pairs = Object.keys(value.byStatus).map((status) => `${status}=${value.byStatus[status]}`).join(' / ')
      lines.push(`  ${item.label}：共 ${value.total} 单，未终结 ${value.open}（${pairs}）`)
      continue
    }
    if (item.id === 'disk') {
      const value = item.value
      lines.push(`  ${item.label}：${value.files} 个文件 / ${value.totalBytes} 字节，按日 ${value.byDay.length} 段`)
      continue
    }
    if (item.id === 'backup') {
      const value = item.value
      if (value.directoryList?.available === true) {
        lines.push(
          `  ${item.label}：备份目录 ${value.directoryCount} 个（不含 ${value.fileCount} 个 *.bak-*/归档 单文件），最近 ${value.latestDirectory?.name ?? '无'}`,
        )
      } else {
        lines.push(
          `  ${item.label}：备份目录：不可用 —— ${value.directoryList?.reason ?? '读不到 $DSH_HOME/backups'}`,
        )
      }
      if (value.snapshotList?.available === true) {
        const snap = value.latestSnapshot
        const detail = snap
          ? `最近 ${snap.id ?? snap.snapshotId ?? '未知'}，创建于 ${snap.createdAt ?? '未知'}，manifest 条目 ${snap.entryCount ?? '未提供'}`
          : '目录里没有快照子目录'
        lines.push(
          `    快照清单：读到 ${value.snapshotCount} 条（读 ${value.snapshotList.source}），合计条目 ${value.entryCountTotal}；${detail}`,
        )
      } else {
        lines.push(`    快照清单：不可用 —— ${value.snapshotList?.reason ?? UNAVAILABLE_REASONS.snapshotList}`)
      }
      lines.push(`    统计口径：${value.basis}`)
      continue
    }
    lines.push(`  ${item.label}：可用`)
  }


  const health = snapshot?.health
  if (health !== undefined && health !== null) {
    const parts = []
    if (typeof health.runningSessions === 'number') parts.push(`在跑会话 ${health.runningSessions} 个`)
    if (typeof health.stalledOrders === 'number') parts.push(`卡住超 24 小时的工单 ${health.stalledOrders} 张`)
    if (typeof health.totalActiveOrders === 'number') parts.push(`未终结工单 ${health.totalActiveOrders} 张`)
    lines.push(`  工作区健康：${parts.length > 0 ? parts.join(' / ') : '三项都取不到'}`)
    // 取不到的项逐条说清为什么，不写「暂无」也不写 0。
    const unavailable = health.unavailable && typeof health.unavailable === 'object' ? health.unavailable : {}
    if (typeof health.runningSessions !== 'number' && typeof unavailable.runningSessions === 'string') {
      lines.push(`    在跑会话：不可用 —— ${unavailable.runningSessions}`)
    }
    if (typeof health.stalledOrders !== 'number' && typeof unavailable.stalledOrders === 'string') {
      lines.push(`    卡住超 24 小时：不可用 —— ${unavailable.stalledOrders}`)
    }
    if (typeof health.totalActiveOrders !== 'number' && typeof unavailable.totalActiveOrders === 'string') {
      lines.push(`    未终结工单：不可用 —— ${unavailable.totalActiveOrders}`)
    }
  }
  if (Array.isArray(snapshot?.ioErrors) && snapshot.ioErrors.length > 0) {
    lines.push('  读取告警：')
    for (const error of snapshot.ioErrors) lines.push(`    ${error}`)
  }

  return lines.join('\n')
}
