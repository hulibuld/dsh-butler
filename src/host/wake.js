/**
 * 终态唤醒 —— 执行体报告回来了，按 meta.origin_session 把结果送回原会话。
 *
 * 依据：任务书 §三「回」、§六「推进者写死」。四条硬约束写在这里：
 *   1. **事件名必须是宿主真实存在的**。旧实现订的 `agentTeams/task:completed|failed|reported`
 *      在宿主 Event 目录里一个都没有（见 `terminal-events.js` 的取证注释），订了也不会触发，
 *      属于「假装接上了」。现在只订真事件：`subagent/end`（子代理结算）、
 *      `agent/turn-stopping` / `session/event`（收尾信号，不带单号，只触发对账）。
 *   2. **终态先落盘，再唤醒**。唤醒失败不回退状态，最多重试一次，结果留在盘上。
 *   3. **推进者写死**。终态那两条边只归执行体（PROMOTERS：running->reported、
 *      running->failed = executor），所以这里的两次 `store.advance` 都显式带 `'executor'`。
 *   4. **不做主动心跳、不做定时轮询**。本文件不引入任何 timer：唤醒的触发点只有两个，
 *      都是宿主事件 —— 子代理结算，或回合/会话收尾时做一次 `listTasks` 对账。
 *
 * 回报正文由 surface 层渲染（一句话 + ≤3 要点 + 一个下一步），本文件只拼两处给主会话的短句：
 * 结论回流的 butlerNoteOf，以及紧随其后的工作区健康一句（healthNoteOf，口径与看板同一套）。
 */

import { CODES, fail } from '../lib/errors.js'
import { subscribe } from '../lib/host-api.js'
import { resolveWorkOrderRoot } from '../core/paths.js'
import { butlerSessionOf, readSettings } from '../core/settings.js'
import { renderReport } from '../surface/index.js'
import {
  PHANTOM_EVENTS,
  SUBSCRIBABLE_EVENTS,
  SWEEP_EVENTS,
  TERMINAL_EVENTS,
  reconcileFromListTasks,
  reportFromSubagentEnd,
} from './terminal-events.js'
import { aggregateBacklog, computeHealth } from '../services/dashboard.js'
import { emitChanged } from '../web/changed.js'

/**
 * 会触发唤醒的宿主事件名（真实存在的那些，见 terminal-events.js）。
 * 名字只在这里 re-export，别处不许再写字面量。
 */
export { PHANTOM_EVENTS, SUBSCRIBABLE_EVENTS, SWEEP_EVENTS, TERMINAL_EVENTS }

/**
 * 只归执行体推的两条边（任务书 §六 / 旧骨架 PROMOTERS）。
 * 不是整张状态机——整张在 butler 层，这里只留唤醒会用到的那两条。
 */
export const EXECUTOR_EDGES = Object.freeze(['running->reported', 'running->failed'])

/** 写进日志与文档的一句话，防止后来者加定时器。 */
export const NO_HEARTBEAT = '不做主动心跳、不做定时轮询：唤醒只由宿主真实事件触发（子代理结算 / 回合收尾对账）。'

/**
 * 取任务书的回程地址。取不到就返回空串，由调用方报结构化错误，不猜。
 *
 * @param {object} workOrder
 * @returns {string}
 */
export function originSessionOf(workOrder) {
  const meta = workOrder && typeof workOrder === 'object' ? workOrder.meta : undefined
  const value = meta && typeof meta === 'object' ? meta.origin_session : undefined
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把终态报告翻成给人看的三段式（一句话 + ≤3 要点 + 一个下一步）。
 *
 * @param {{ outcome?: string, summary?: string[], workOrderId?: string }} report
 * @param {object} workOrder
 * @returns {object}
 */
export function toUserMessage(report, workOrder) {
  const outcome = String(report?.outcome ?? '').trim()
  const succeeded = outcome !== 'failed'
  const id = String(workOrder?.meta?.id ?? report?.workOrderId ?? '')
  const points = Array.isArray(report?.summary)
    ? report.summary.map((point) => String(point ?? '').trim()).filter(Boolean)
    : []

  return renderReport({
    oneLine: succeeded ? `任务书 ${id} 有结果了：做完了。` : `任务书 ${id} 有结果了：没做成。`,
    bullets: points.slice(0, 3),
    nextAction: `/dsh-plugin-team --action=status --work-order=${id}`,
  })
}

/** 回流到主会话时，一句话结论最多留这么多字（后面截断加省略号）。 */
export const BUTLER_ONE_LINE_MAX = 60

/**
 * 从 deps 里取「结果回流的那个主会话」。
 *
 * 三条来源，先显式后落盘：
 *   1. `deps.settings`（装配期已经读出来的那份设置）；
 *   2. `deps.workOrderRoot` → `readSettings()`（settings.json 与 work_orders 同级）；
 *   3. 都没给就按 `$DSH_HOME` 派生落盘根再读（与 store 派生规则同一处，见 core/paths.js）。
 * 读不到、读坏了，一律当「没配主会话」返回空串：回流是附加动作，读不到就不发，不报错。
 *
 * 第 3 条是为了「不改调用方也能生效」：`bridge.js` / `team-service.js` 调本函数时
 * 不传 root（t6 写入范围不含那两个文件），派生兜底让真实部署照样能回流。
 *
 * @param {{ settings?: object, workOrderRoot?: string, logger?: object }} deps
 * @returns {Promise<string>}
 */
export async function butlerSessionFor(deps = {}) {
  if (deps.settings && typeof deps.settings === 'object') return butlerSessionOf(deps.settings)
  let root = typeof deps.workOrderRoot === 'string' ? deps.workOrderRoot.trim() : ''
  if (root === '') {
    // 调用方没给 root（bridge.js / team-service.js 都没传）：按 $DSH_HOME 派生一次。
    // 派生不出来就是「纯内存态也没有主会话」，照旧当没配。
    const derived = resolveWorkOrderRoot({})
    root = derived.ok === true ? derived.root : ''
  }
  if (root === '') return ''
  try {
    const stored = await readSettings(root)
    return butlerSessionOf(stored && stored.settings)
  } catch (error) {
    // 设置文件读不了不该让终态报告失败：结果已经落盘，第一次投递也照旧。
    if (deps.logger && typeof deps.logger.warn === 'function') {
      deps.logger.warn(`读不到设置里的 butlerSessionId（${root}）：${error instanceof Error ? error.message : String(error)}`)
    }
    return ''
  }
}

/**
 * 给主会话的一句话（独立成句，上下文为空也能读）。
 *
 * @param {string} workOrderId
 * @param {string} oneLine rendered.text 的第一行
 * @param {string} outcome succeeded / failed
 * @returns {string}
 */
export function butlerNoteOf(workOrderId, oneLine, outcome) {
  const line = String(oneLine ?? '').trim().replace(/\s+/g, ' ')
  const clipped = line.length > BUTLER_ONE_LINE_MAX ? `${line.slice(0, BUTLER_ONE_LINE_MAX)}…` : line
  return `工单 ${workOrderId}：${clipped}（${outcome}）。要细看回会话。`
}

/** 健康摘要里三项的名字（拼给人看的句子用，不是键名）。 */
const HEALTH_LABELS = Object.freeze({
  runningSessions: '在跑会话',
  stalledOrders: '卡住超 24 小时的工单',
  totalActiveOrders: '未终结工单',
})

/**
 * 给主会话的工作区健康一句话 —— 与看板「工作区健康」同一套算法、同一条口径。
 *
 * 三件硬约束：
 *   1. **不新开投递通道、不加定时器**：这只是一句话，随终态回流的第 5 步一起发出去
 *      （同一次 deliver 调用，同一个 butlerSessionId）。
 *   2. **不填 0**：取不到的项照实说「读不到」，算法本身来自 `computeHealth`（拿不到就不给该键），
 *      本函数只负责把「缺了什么」说成一句人话，不补数。
 *   3. **不假装全量**：`store.list()` 报了 degradedListing（盘上有目录却读不出整单）时明说
 *      「数字只覆盖读到的那部分」，因为这时 0 张与 1 张的意思完全不同。
 *
 * 取不到清单（没有 store / list 抛错 / 不是函数）时返回空串：回流是附加动作，读不到就不发，不报错。
 *
 * @param {{ store?: object, runningSessions?: unknown, now?: number, logger?: object }} deps
 * @returns {string}
 */
export function healthNoteOf(deps = {}) {
  const store = deps.store
  if (!store || typeof store.list !== 'function') return ''

  let listed
  try {
    listed = store.list()
  } catch (error) {
    // 列不出来就不发这一句：不把「读不到」冒充成「一切正常」。
    if (deps.logger && typeof deps.logger.warn === 'function') {
      const message = error instanceof Error ? error.message : String(error)
      deps.logger.warn(`工作区健康取不到工单清单（${message}）：这句播报跳过，不影响上面的结论。`)
    }
    return ''
  }
  if (!listed || listed.ok !== true || !Array.isArray(listed.workOrders)) return ''

  const orders = listed.workOrders
  const backlog = aggregateBacklog(orders)
  // 时间基准用调用方给的，没给就取「现在」：这一句是随回流即时播报，此刻就是读数时刻。
  // 给了非法值（NaN / 负数 / 非数）也退回 Date.now()，不让一句播报因为参数脏就整句消失。
  const now = typeof deps.now === 'number' && Number.isFinite(deps.now) && deps.now > 0 ? deps.now : Date.now()
  const health = computeHealth({
    orders,
    backlog,
    runningSessions: deps.runningSessions,
    now,
  })

  const parts = []
  if (typeof health.runningSessions === 'number') parts.push(`${HEALTH_LABELS.runningSessions} ${health.runningSessions} 个`)
  if (typeof health.stalledOrders === 'number') parts.push(`${HEALTH_LABELS.stalledOrders} ${health.stalledOrders} 张`)
  if (typeof health.totalActiveOrders === 'number') parts.push(`${HEALTH_LABELS.totalActiveOrders} ${health.totalActiveOrders} 张`)

  const missing = Object.keys(HEALTH_LABELS).filter((key) => typeof health[key] !== 'number')
  const degraded = listed.degradedListing && typeof listed.degradedListing === 'object'

  if (parts.length === 0) {
    // 三项全缺：明说读不到，不写「一切正常」。
    return '工作区健康：读不到健康数据（在跑会话 / 卡住张数 / 未终结张数三项都取不到），这三项不填 0。'
  }

  let line = `工作区健康：${parts.join(' / ')}。`
  if (missing.length > 0) {
    line += `读不到：${missing.map((key) => HEALTH_LABELS[key]).join('、')}（不填 0，原因见看板「工作区健康」）。`
  }
  if (degraded) line += '注意工单清单读不全，上面几个数只覆盖读到的那部分。'
  return line
}

/**
 * 处理一条终态报告：验任务号 → 验推进者 → 落盘 → 渲染 → 唤醒。
 *
 * @param {{ workOrderId?: string, taskId?: string, outcome?: string, summary?: string[], evidence?: string[] }} report
 * @param {{ store?: object, logger?: object, deliver?: (sessionId: string, text: string) => Promise<object> | object, settings?: object, workOrderRoot?: string, runningSessions?: unknown }} deps
 *   `settings` / `workOrderRoot` 只用来找「结果回流的那个主会话」（`butlerSessionId`）：
 *   给了 settings 就直接读，只给 workOrderRoot 就读同级的 settings.json，都没有就不回流。
 *   `runningSessions` 可选：宿主注入的在跑会话清单，只用于回流里那句工作区健康（与看板同一套算法）；
 *   不给就把「在跑会话」那一项照实说成读不到，不填 0。
 * @returns {Promise<object>}
 */
export async function handleTerminalReport(report, deps = {}) {
  const store = deps.store
  const logger = deps.logger
  const deliver = deps.deliver

  const workOrderId = String(report?.workOrderId ?? '').trim()
  if (workOrderId === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, '终态报告没带 workOrderId，结果没有回程。', {
      fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
    })
  }

  if (!store || typeof store.get !== 'function' || typeof store.advance !== 'function') {
    return fail(CODES.HOST_API_MISSING, '没有任务书存储，终态报告无处落盘。', { missing: ['store.get', 'store.advance'] })
  }

  const found = store.get(workOrderId)
  if (!found || found.ok !== true) return found

  const workOrder = found.workOrder

  const originSession = originSessionOf(workOrder)
  if (originSession === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${workOrderId} 的 meta.origin_session 是空的：结果不知道该回哪个会话。`, {
      workOrderId,
      fields: [{ path: 'meta.origin_session', problem: 'rev 1 必须写入，后续只继承' }],
    })
  }

  const outcome = String(report?.outcome ?? '').trim()
  if (outcome !== 'succeeded' && outcome !== 'failed') {
    return fail(CODES.TASK_CONTRACT_INVALID, `终态报告的 outcome 只能是 succeeded 或 failed，现在是「${outcome || '空'}」。`, {
      fields: [{ path: 'outcome', problem: '只接受 succeeded / failed' }],
    })
  }

  // 任务号必须属于这张单派出去的那批：否则「张三的活」能写成「李四的单」。
  const dispatched = Array.isArray(workOrder.dispatchedTaskIds) ? workOrder.dispatchedTaskIds.map(String) : []
  const taskId = String(report?.taskId ?? '').trim()
  if (taskId !== '' && !dispatched.includes(taskId)) {
    return fail(
      CODES.TASK_CONTRACT_INVALID,
      `任务 ${taskId} 不在这张单派出去的批次里（${workOrderId} 派过：${dispatched.join('、') || '无'}），不认这条报告。`,
      {
        workOrderId,
        taskId,
        fields: [{ path: 'taskId', problem: '必须是 dispatchedTaskIds 里的一个' }],
        allowed: dispatched,
      },
    )
  }

  const target = outcome === 'failed' ? 'failed' : 'reported'

  // 1. 推进者写死：dispatched 先补 running，再看 running->reported / running->failed
  const from = workOrder.status === 'dispatched' ? 'running' : workOrder.status
  const edge = `${from}->${target}`
  if (!EXECUTOR_EDGES.includes(edge)) {
    return fail(CODES.TASK_CONTRACT_INVALID, `这一步轮不到终态报告来推：${edge}。终态只由执行体从 running 推。`, {
      workOrderId,
      status: workOrder.status,
      allowed: [...EXECUTOR_EDGES],
    })
  }

  // 2. 先落盘（两次都显式声明 by='executor'，不依赖 store 的隐式推断）
  if (workOrder.status === 'dispatched') {
    const running = store.advance(workOrderId, 'running', 'executor')
    if (!running || running.ok !== true) return running
  }
  const advanced = store.advance(workOrderId, target, 'executor')
  if (!advanced || advanced.ok !== true) return advanced

  // 3. 再渲染
  const rendered = toUserMessage(report, workOrder)
  if (!rendered || rendered.ok !== true) return rendered

  // 4. 最后唤醒；失败不回退状态
  let woken = false
  let wakeError
  if (typeof deliver === 'function') {
    try {
      const delivered = await deliver(originSession, rendered.text)
      woken = !delivered || delivered.ok !== false
      if (!woken) wakeError = delivered && delivered.message ? delivered.message : '投递失败'
    } catch (error) {
      wakeError = error instanceof Error ? error.message : String(error)
    }
  } else {
    wakeError = '没有投递器（deliver 未注入），结果只落在盘上'
  }

  // 5. 回流：再给 Butler 主会话一句结论。
  //    这是**附加动作**：不推进状态、不改上面的 woken/wakeError、失败只 warn。
  //    没有主会话（没配 / 配的就是原会话 / 没有投递器）就安静跳过 —— butlerWoken:false 不算错。
  let butlerWoken = false
  let butlerWakeError
  if (typeof deliver === 'function') {
    const butlerSession = await butlerSessionFor({ settings: deps.settings, workOrderRoot: deps.workOrderRoot, logger })
    if (butlerSession !== '' && butlerSession !== originSession) {
      try {
        // 结论一行 + 工作区健康一行，走同一次投递。
        // 健康那句读不到就整句不出（healthNoteOf 返回空串），不留半句空壳、不填 0。
        const healthLine = healthNoteOf({ store, runningSessions: deps.runningSessions, logger })
        const text = healthLine === ''
          ? butlerNoteOf(workOrderId, rendered.text.split('\n')[0], outcome)
          : `${butlerNoteOf(workOrderId, rendered.text.split('\n')[0], outcome)}\n${healthLine}`
        const again = await deliver(butlerSession, text)
        butlerWoken = !again || again.ok !== false
        if (!butlerWoken) butlerWakeError = again && again.message ? again.message : '投递失败'
      } catch (error) {
        butlerWakeError = error instanceof Error ? error.message : String(error)
      }
    }
  }

  if (logger) {
    if (woken && typeof logger.info === 'function') {
      logger.info(`终态报告已唤醒会话 ${originSession}（任务书 ${workOrderId} → ${target}）`)
    } else if (typeof logger.warn === 'function') {
      logger.warn(`唤醒失败（任务书 ${workOrderId} → ${originSession}）：${wakeError}；状态不回退，最多重试一次`)
    }
    if (butlerWakeError && typeof logger.warn === 'function') {
      logger.warn(`回流主会话失败（任务书 ${workOrderId}）：${butlerWakeError}；这次结果已经投给 ${originSession}，不回退`)
    }
  }

  // 契约 §3.1 事件源 C：终态报告把工单推到 reported/failed，看板上这张单的状态变了。
  // 放在落盘与唤醒之后：状态没推进就 return 的分支根本走不到这里，不会发假帧。
  emitChanged('board', 'host/wake:handleTerminalReport')

  return {
    ok: true,
    workOrderId,
    taskId,
    status: target,
    originSession,
    woken,
    wakeError,
    butlerWoken,
    butlerWakeError,
    text: rendered.text,
    oneLine: rendered.text.split('\n')[0],
    retryWakeOnce: !woken,
    note: NO_HEARTBEAT,
  }
}

/**
 * 把一次「宿主事件」翻成一组终态报告：`subagent/end` 能直接给出一条候选，
 * 抽不出单号时退回 `listTasks` 对账；收尾类事件只走对账。
 *
 * @param {{ payload?: object, event?: string, store?: object, service?: object, caller?: object, logger?: object }} deps
 * @returns {Promise<{ ok: boolean, reports: object[], source: string }>}
 */
export async function reportsFromEvent(deps = {}) {
  const { payload, event, store, service, caller, logger } = deps
  const reports = []

  if (TERMINAL_EVENTS.includes(event)) {
    const parsed = reportFromSubagentEnd(payload)
    if (parsed.ok === true && parsed.report) {
      reports.push({ ...parsed.report, workOrderId: workOrderIdFor(store, parsed.report.taskId) })
    }
    // 抽不出单号：落到下面的对账，不猜。
  }

  const reconciled = await reconcileFromListTasks({ store, service, caller, logger })
  if (reconciled.ok === true) {
    for (const report of reconciled.reports) {
      if (reports.some((item) => item.workOrderId === report.workOrderId)) continue
      reports.push(report)
    }
  } else if (reports.length === 0) {
    return reconciled
  }

  return { ok: true, reports, source: TERMINAL_EVENTS.includes(event) ? 'event+reconcile' : 'reconcile' }
}

/**
 * 从内存里已经读到的单反查某任务号属于哪张单。找不到返回空串（由调用方跳过）。
 *
 * @param {object} store
 * @param {string} taskId
 * @returns {string}
 */
export function workOrderIdFor(store, taskId) {
  if (!store || typeof store.list !== 'function' || !taskId) return ''
  const listed = store.list()
  if (!listed || listed.ok !== true) return ''
  for (const workOrder of listed.workOrders ?? []) {
    const ids = Array.isArray(workOrder?.dispatchedTaskIds) ? workOrder.dispatchedTaskIds.map(String) : []
    if (ids.includes(String(taskId))) return String(workOrder?.meta?.id ?? '')
  }
  return ''
}

/**
 * 订宿主真实事件。成对回收，不引定时器。
 *
 * `ok` 只在**至少真订上一个**时为 true：事件名不在已知目录里，
 * `subscribe` 会诚实返回 E_HOST_API_MISSING，这里把它原样收进 `failures` 并让 ok=false。
 *
 * 本函数只负责「事件 → 报告候选」，不推进状态机：每条候选都交给 `onReport`，
 * 由调用方（`host/bridge.js` → `handleTerminalReport`）统一落盘与唤醒。
 *
 * @param {object} host
 * @param {{ logger?: object, onReport?: (report: object, event: string) => Promise<void> | void, store?: object, resolveService?: () => object | undefined, resolveCaller?: () => object | undefined }} [deps]
 * @returns {{ ok: boolean, events: string[], failures: object[], dispose: () => void, pump: () => Promise<number> }}
 */
export function subscribeTerminalReports(host, deps = {}) {
  const logger = deps.logger
  const onReport = deps.onReport
  const quiet = { debug() {}, info() {}, warn() {}, error() {} }
  const disposers = []
  const failures = []
  const handled = new Set()

  const pump = async (event = 'reconcile', payload) => {
    const store = deps.store
    const service = typeof deps.resolveService === 'function' ? deps.resolveService() : undefined
    const caller = typeof deps.resolveCaller === 'function' ? deps.resolveCaller() : undefined
    if (!store) return 0

    const collected = await reportsFromEvent({ payload, event, store, service, caller, logger })
    if (collected.ok !== true) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`终态对账没做成（${collected.code}）：${collected.message}`)
      }
      return 0
    }

    let count = 0
    for (const report of collected.reports) {
      if (!report.workOrderId) continue
      const key = `${report.workOrderId}|${report.taskId}|${report.outcome}`
      if (handled.has(key)) continue
      if (typeof onReport !== 'function') continue
      await onReport(report, event)
      handled.add(key)
      count += 1
    }
    return count
  }

  for (const event of SUBSCRIBABLE_EVENTS) {
    const result = subscribe(
      host,
      event,
      async (payload) => {
        await pump(event, payload)
      },
      logger ?? quiet,
      { knownEvents: [...SUBSCRIBABLE_EVENTS] },
    )

    if (result && result.ok === true && typeof result.dispose === 'function') {
      disposers.push(result.dispose)
    } else {
      failures.push({
        event,
        code: result && result.code ? result.code : CODES.HOST_API_MISSING,
        message: result && result.message ? result.message : '订阅失败',
      })
    }
  }

  return {
    ok: disposers.length > 0,
    events: [...SUBSCRIBABLE_EVENTS],
    failures,
    pump,
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // 卸载期的二次失败不掩盖第一次的失败
        }
      }
    },
  }
}
