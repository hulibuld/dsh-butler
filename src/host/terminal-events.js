/**
 * 终态事件的**真实宿主目录** —— 只有一份，别的文件不许再写事件名。
 *
 * 取证方式与结论（2026-11-07，cordis_inspect_query）：
 *   - `platform:"host", provider:"Event", method:"listEvents"` 全量目录里**没有**
 *     `agentTeams/task:completed` / `agentTeams/task:failed` / `agentTeams/task:reported`
 *     这三个名字 —— 旧实现订的三个事件是编出来的，永远收不到，属于「假装接上了」。
 *   - 真正能承载「一次派出去的子任务已经结算」的只有 `subagent/end`：
 *       `'subagent/end'(this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo): void`
 *       `SubagentRunEndInfo = { runId, provider, id: SessionId, local,
 *                               stopReason: 'completed'|'aborted'|'error'|'max-tokens'|'refusal',
 *                               lastAssistantMessage?: ContentBlock[] }`
 *     它的 payload **不带 workOrderId / taskId** —— 所以它只能当「该对账了」的信号，
 *     不能当现成的终态报告。对账要靠 `agentTeams.listTasks(caller)`（任务级真相来源）。
 *   - `agent/turn-stopping(payload: { agent, turn, signal })` 与
 *     `session/event(session, event)` 同样不带单号，只适合当**收尾信号**。
 *
 * 所以本文件把名字分成两组，语义不同，不许混用：
 *   TERMINAL_EVENTS  被结算的子代理 → 可能带一条现成结果，也可能只当对账信号
 *   SWEEP_EVENTS     回合/会话收尾 → 只触发一次「按 listTasks 对账」，不产生报告
 *
 * 本文件不订阅、不落盘、不推进状态机：只做「事件名 + payload → 报告候选」的翻译。
 */

import { CODES, fail } from '../lib/errors.js'

/** 宿主真实存在、且能承载「子任务结算」的事件。 */
export const TERMINAL_EVENTS = Object.freeze(['subagent/end'])

/** 宿主真实存在、只能在收尾时触发一次对账的事件（不带单号，不产生报告）。 */
export const SWEEP_EVENTS = Object.freeze(['agent/turn-stopping', 'session/event'])

/** 本插件允许订阅的全部事件名（用于「事件名不在目录里就诚实失败」）。 */
export const SUBSCRIBABLE_EVENTS = Object.freeze([...TERMINAL_EVENTS, ...SWEEP_EVENTS])

/** 旧实现编出来的三个名字，留着只为把旧单/旧日志指回真相。 */
export const PHANTOM_EVENTS = Object.freeze([
  'agentTeams/task:completed',
  'agentTeams/task:failed',
  'agentTeams/task:reported',
])

/** `SubagentRunEndInfo.stopReason` → 本插件终态的 outcome。 */
export const STOP_REASON_OUTCOME = Object.freeze({
  completed: 'succeeded',
  aborted: 'failed',
  error: 'failed',
  'max-tokens': 'failed',
  refusal: 'failed',
})

/**
 * 从 `subagent/end` 的 payload 里抽出一个报告候选。
 *
 * 抽不出单号时**不猜**：返回 `{ ok: true, report: null }`，由调用方走对账。
 *
 * @param {object} payload `SubagentRunEndInfo`
 * @returns {{ ok: true, report: object | null } | { ok: false, code: string, message: string }}
 */
export function reportFromSubagentEnd(payload) {
  const info = payload && typeof payload === 'object' ? payload : null
  if (info === null) {
    return fail(CODES.TASK_CONTRACT_INVALID, 'subagent/end 的 payload 不是对象，无法对账。', {
      fields: [{ path: 'payload', problem: '必须是 SubagentRunEndInfo 对象' }],
    })
  }

  const reason = String(info.stopReason ?? '').trim()
  const outcome = STOP_REASON_OUTCOME[reason]
  if (outcome === undefined) {
    return fail(CODES.TASK_CONTRACT_INVALID, `subagent/end 的 stopReason 认不出来：「${reason || '空'}」。`, {
      fields: [{ path: 'stopReason', problem: `只接受 ${Object.keys(STOP_REASON_OUTCOME).join(' / ')}` }],
    })
  }

  const summary = readAssistantSummary(info.lastAssistantMessage)
  // payload 里没有 workOrderId / taskId：`info.id` 是 SessionId，不是任务 id，
  // 只有当它恰好长得像任务 id（T1、T2…）时才认，否则留空由对账补。
  const rawId = typeof info.id === 'string' ? info.id.trim() : ''
  return {
    ok: true,
    report: {
      taskId: /^T\d+$/i.test(rawId) ? rawId : '',
      outcome,
      summary,
      evidence: [`subagent/end stopReason=${reason}`],
      source: 'subagent/end',
    },
  }
}

/**
 * `lastAssistantMessage` 是 ContentBlock[]，只取 text 块的前三条，别的块不硬转字符串。
 *
 * @param {unknown} blocks
 * @returns {string[]}
 */
export function readAssistantSummary(blocks) {
  if (!Array.isArray(blocks)) return []
  const points = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const text = block.text.trim()
    if (text !== '') points.push(text)
    if (points.length >= 3) break
  }
  return points
}

/**
 * 从 `TeamTaskView.subject` 里取回本插件当初写进去的任务 id（`toCreateTaskRequest` 的约定：
 * subject 以 `<task id> ` 开头）。取不到返回空串。
 *
 * @param {string} subject
 * @returns {string}
 */
export function taskIdFromSubject(subject) {
  const text = typeof subject === 'string' ? subject.trim() : ''
  if (text === '') return ''
  const [head] = text.split(/\s+/)
  return /^T\d+$/i.test(head) ? head : ''
}

/**
 * 按 `agentTeams.listTasks` 对账：把「宿主说已经完成、但本插件还没收到报告」的任务
 * 翻成终态报告数组。
 *
 * 这是 `subagent/end` / `agent/turn-stopping` 两个信号唯一能落地的用法 —— 事件本身
 * 不带单号，任务级真相只能在 listTasks 里读。
 *
 * @param {{ store: object, service: object, caller?: object, logger?: object }} deps
 * @returns {Promise<{ ok: true, reports: object[], scanned: number } | { ok: false, code: string, message: string }>}
 */
export async function reconcileFromListTasks(deps = {}) {
  const { store, service, caller, logger } = deps
  if (!store || typeof store.list !== 'function') {
    return fail(CODES.HOST_API_MISSING, '对账需要任务书存储，没拿到 store.list。', { missing: ['store.list'] })
  }
  if (!service || typeof service.listTasks !== 'function') {
    return fail(CODES.HOST_API_MISSING, '对账需要 AgentTeams.listTasks，宿主没提供。', { missing: ['agentTeams.listTasks'] })
  }

  const listed = typeof store.list === 'function' ? store.list() : { ok: false }
  if (!listed || listed.ok !== true) return listed

  let views
  try {
    views = await service.listTasks(caller)
  } catch (error) {
    return fail(CODES.HOST_API_MISSING, `listTasks 调用失败：${error instanceof Error ? error.message : String(error)}`, {
      missing: ['agentTeams.listTasks'],
    })
  }
  if (!Array.isArray(views)) {
    return fail(CODES.HOST_API_MISSING, 'listTasks 没返回任务数组，无法对账。', { missing: ['agentTeams.listTasks'] })
  }

  const byTaskId = new Map()
  for (const view of views) {
    if (!view || typeof view !== 'object') continue
    const taskId = taskIdFromSubject(view.subject)
    if (taskId !== '') byTaskId.set(taskId, view)
  }

  const reports = []
  let scanned = 0
  for (const workOrder of listed.workOrders ?? []) {
    const status = String(workOrder?.status ?? '')
    if (status !== 'dispatched' && status !== 'running') continue
    const ids = Array.isArray(workOrder.dispatchedTaskIds) ? workOrder.dispatchedTaskIds : []
    if (ids.length === 0) continue
    scanned += 1

    // 一次派出去的一批任务，全绿才算整单做成；有一条没完成就还不到终态。
    const settled = ids.map((id) => byTaskId.get(String(id)))
    if (settled.some((view) => view === undefined)) continue
    const done = settled.every((view) => view.status === 'completed')
    const anyGone = settled.some((view) => view.status === 'deleted')
    if (!done && !anyGone) continue

    const taskId = String(ids[0])
    reports.push({
      workOrderId: String(workOrder?.meta?.id ?? ''),
      taskId,
      outcome: done ? 'succeeded' : 'failed',
      summary: done
        ? [`宿主报了 ${ids.length} 个任务完成`]
        : [`宿主报的任务没全成：${settled.map((view) => `${taskIdFromSubject(view.subject) || '?'}=${view.status}`).join('、')}`],
      evidence: [`agentTeams.listTasks @ ${new Date().toISOString()}`],
      source: 'reconcile',
    })
  }

  if (logger && typeof logger.debug === 'function') {
    logger.debug(`对账扫描 ${scanned} 张在途单，产出 ${reports.length} 条终态报告`)
  }
  return { ok: true, reports, scanned }
}
