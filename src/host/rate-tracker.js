/**
 * token 速率采样 —— `/rate` 背后的唯一数据源。
 * 只能从宿主实时事件里取。
 *   1. **只留最近 90 秒**。滚动窗口，超窗即丢；不起定时器、不发心跳。
 *   2. **不编数字、不编单号**。`outputTokens` 不是有限正数就不记；`workOrderId` 拿不到
 *   3. **订阅是懒建立的**。宿主装配阶段（`apply()`）不许多挂监听——`/rate` 第一次被问
 */

import { subscribe } from '../lib/host-api.js'
import { SWEEP_EVENTS } from './terminal-events.js'

/** 滚动窗口长度：90 秒。灯柱看的是「刚才」的速率，不是今天的平均。 */
export const RATE_WINDOW_MS = 90 * 1000

/** 只认这一条事件；`SWEEP_EVENTS` 里的订阅清单也从这里取。 */
export const RATE_EVENT = 'session/event'

/**
 * 运行态事件：宿主在 agent 从 idle 切到 running（或反过来）时发这一条。
 * 为什么必须订它：灯柱原来只订 `session/event` 并从里面捞 `assistant/message` 的
 */
export const STATUS_EVENT = 'agent/status'

/** 单个 run 至少几条样本才出速率（1 条样本算不出「每分钟」）。 */
export const RATE_MIN_SAMPLES = 2

const RATE_WINDOW_MINUTES = RATE_WINDOW_MS / 60000

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 事件信封上的时间归一成毫秒。
 * 宿主可能给数字（epoch 毫秒/秒）、Date、或 ISO 字符串；都不认就返回 null。
 * @param {unknown} value
 * @returns {number | null}
 */
function timeOf(value) {
  if (value instanceof Date) {
    const at = value.getTime()
    return Number.isFinite(at) ? at : null
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    // 秒级时间戳（10 位）当毫秒用会差 50 年，这里按量级判一次。
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const at = Date.parse(trimmed)
    return Number.isFinite(at) ? at : null
  }
  return null
}

/**
 * `payload.session` 上的稳定标识；宿主哪天换了字段名也不至于直接掉到 `'session'`。
 * @param {unknown} session
 * @returns {string}
 */
function runIdOf(session) {
  if (!session || typeof session !== 'object') return 'session'
  for (const key of ['id', 'sessionId', 'sessionKey', 'key', 'name']) {
    const value = textOf(session[key])
    if (value !== '') return value
  }
  return 'session'
}

/**
 * 工单号：只在宿主真的给了的时候取，绝不按 runId 编一个。
 * @param {object} payload
 * @returns {string | null}
 */
function workOrderIdOf(payload) {
  const direct = textOf(payload?.workOrderId)
  if (direct !== '') return direct
  const session = payload?.session
  if (!session || typeof session !== 'object') return null
  const fromSession = textOf(session.workOrderId) || textOf(session.meta?.workOrderId)
  return fromSession === '' ? null : fromSession
}

/**
 * 从一条 `session/event` 载荷里取出样本；不是「assistant 消息 + 有限正 outputTokens」就 null。
 * @param {object} payload
 * @param {number} receivedAt 收到事件时的时刻（信封没给时间时用它）
 * @returns {{ runId: string, workOrderId: string | null, at: number, tokens: number } | null}
 */
export function sampleFromSessionEvent(payload, receivedAt) {
  if (!payload || typeof payload !== 'object') return null
  const event = payload.event
  if (!event || typeof event !== 'object' || event.type !== 'assistant/message') return null
  const tokens = event.data?.usage?.outputTokens
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null
  return {
    runId: runIdOf(payload.session),
    workOrderId: workOrderIdOf(payload),
    at: timeOf(payload.time) ?? receivedAt,
    tokens,
  }
}

/**
 * 从一条 `agent/status` 载荷里取出「谁、在跑还是停了」。
 * 宿主签名：`'agent/status'(this: Scoped<Agent>, payload: { agent, status })`。
 * `status` 只认 `running` / `idle` 两值，其余当没听见（不猜）。
 * @param {object} payload
 * @returns {{ runId: string, running: boolean } | null}
 */
export function runStateFromStatusEvent(payload) {
  if (!payload || typeof payload !== 'object') return null
  const status = textOf(payload.status)
  if (status !== 'running' && status !== 'idle') return null
  const agent = payload.agent && typeof payload.agent === 'object' ? payload.agent : payload
  return { runId: runIdOf(agent), running: status === 'running' }
}

/**
 * 造一个速率采样器。**造的时候不订阅**，第一次 `snapshot()` 才订上 `session/event`。
 * @param {{ host?: object, logger?: object, now?: () => number }} [options]
 * @returns {{ record: (sample: object) => void, snapshot: () => { runs: object[], windowMs: number },
 *   start: () => { ok: boolean, code?: string, message?: string }, subscription: () => object | null,
 *   dispose: () => void }}
 */
export function createRateTracker(options = {}) {
  const { host, logger, now = () => Date.now() } = options
  const samples = []
  // 运行态：runId → { running, since }。和 token 样本分开存 ——
  // 「在跑」不需要等样本攒够，一个 run 只要有 running:true 就该出柱。
  const runStates = new Map()
  let handle = null
  let statusHandle = null
  let subscriptionFailure = null
  let disposed = false

  const prune = (at) => {
    const floor = at - RATE_WINDOW_MS
    while (samples.length > 0 && samples[0].at < floor) samples.shift()
  }

/**
 * 记一条运行态。事件回调与测试都走这里 —— 只有一个入口，不出现两套写法。
 * 定义必须在 `start()` 之前：`start()` 的订阅回调会引用它，晚于声明会撞 TDZ。
 * @param {{ runId: string, running: boolean }} state
 */
  const recordState = (state) => {
    if (!state || typeof state !== 'object') return
    const runId = textOf(state.runId)
    if (runId === '') return
    runStates.set(runId, { running: state.running === true, since: now() })
  }

  const record = (sample) => {
    if (!sample || typeof sample !== 'object') return
    const at = Number(sample.at)
    const tokens = Number(sample.tokens)
    if (!Number.isFinite(at) || !Number.isFinite(tokens) || tokens <= 0) return
    const runId = textOf(sample.runId) || 'session'
    const workOrderId = textOf(sample.workOrderId) || null
    samples.push({ runId, workOrderId, at, tokens })
    // 宿主事件的到达顺序就是时间顺序；万一乱序，排序一次也不贵（窗口只有 90 秒）。
    if (samples.length > 1 && samples[samples.length - 1].at < samples[samples.length - 2].at) {
      samples.sort((left, right) => left.at - right.at)
    }
    prune(at)
  }

  const start = () => {
    if (disposed) return { ok: false, code: 'E_DISPOSED', message: '采样器已回收，不再订阅。' }
    if (handle !== null) return handle
    if (subscriptionFailure !== null) return subscriptionFailure
    if (!host || typeof host !== 'object') {
      subscriptionFailure = { ok: false, code: 'E_HOST_API_MISSING', message: '没有宿主，session/event 订不上。' }
      return subscriptionFailure
    }
    const result = subscribe(
      host,
      RATE_EVENT,
      (payload) => {
        const sample = sampleFromSessionEvent(payload, now())
        if (sample !== null) record(sample)
      },
      logger ?? { debug() {}, info() {}, warn() {}, error() {} },
      { knownEvents: [...SWEEP_EVENTS] },
    )
    if (result?.ok !== true) {
      subscriptionFailure = {
        ok: false,
        code: result?.code ?? 'E_HOST_API_MISSING',
        message: result?.message ?? 'session/event 订不上，速率采样拿不到数据。',
      }
      return subscriptionFailure
    }
    handle = result
    // 运行态订阅：与速率样本分开订、分开回收。
    // 订不上不影响速率（速率只是柱高，运行态才是「有没有柱」），所以失败只记不抛。
    const statusResult = subscribe(
      host,
      STATUS_EVENT,
      (payload) => {
        const state = runStateFromStatusEvent(payload)
        if (state === null) return
        // 停了也留记录（不参与出柱），避免在 idle 与空态之间闪一下。
        recordState(state)
      },
      logger ?? { debug() {}, info() {}, warn() {}, error() {} },
      { knownEvents: [...SWEEP_EVENTS, STATUS_EVENT] },
    )
    if (statusResult?.ok === true) statusHandle = statusResult
    else if (typeof logger?.debug === 'function') {
      logger.debug('agent/status 订不上：灯柱只能靠 token 样本判断有没有在跑（会漏掉不产生样本的成员）')
    }
    return handle
  }

  const snapshot = () => {
    start()
    prune(now())
    const grouped = new Map()
    for (const sample of samples) {
      let bucket = grouped.get(sample.runId)
      if (bucket === undefined) {
        bucket = { runId: sample.runId, workOrderId: sample.workOrderId, tokens: 0, count: 0 }
        grouped.set(sample.runId, bucket)
      }
      bucket.tokens += sample.tokens
      bucket.count += 1
      // 工单号后到的样本也认：先到的没带，不代表这个 run 没有。
      if (bucket.workOrderId === null && sample.workOrderId !== null) bucket.workOrderId = sample.workOrderId
    }

    const runs = []
    const emitted = new Set()
    // ① 先出「正在跑」的：只要宿主说 running 就出柱，不等 token 样本。
    //    这是「现在没有在跑的任务」那行字的根本修法 —— 那行字原来只由 token 样本驱动，
    //    而团队成员的运行不产生当前会话的 assistant/message，于是永远为空。
    for (const [runId, state] of runStates) {
      if (state.running !== true) continue
      const bucket = grouped.get(runId)
      emitted.add(runId)
      runs.push({
        runId,
        workOrderId: bucket?.workOrderId ?? null,
        columns: [
          {
            label: `任务 ${runId.slice(0, 6)}`,
            tokensPerMinute: bucket && bucket.count > 0
              ? Math.round((bucket.tokens / RATE_WINDOW_MINUTES) * 10) / 10
              : 0,
            samples: bucket?.count ?? 0,
          },
        ],
      })
    }
    // ② 再补「没报 running 但 90 秒内有 token」的：事件可能漏收，样本是硬证据。
    for (const bucket of grouped.values()) {
      if (emitted.has(bucket.runId)) continue
      if (bucket.count < RATE_MIN_SAMPLES) continue
      runs.push({
        runId: bucket.runId,
        workOrderId: bucket.workOrderId,
        columns: [
          {
            label: `任务 ${bucket.runId.slice(0, 6)}`,
            tokensPerMinute: Math.round((bucket.tokens / RATE_WINDOW_MINUTES) * 10) / 10,
            samples: bucket.count,
          },
        ],
      })
    }
    return { runs, windowMs: RATE_WINDOW_MS }
  }

  // 回收之后不再重订：桥卸载后再被问一次速率，不该把监听又挂回已拆的 fiber 上。
  const dispose = () => {
    disposed = true
    handle?.dispose?.()
    handle = null
    statusHandle?.dispose?.()
    statusHandle = null
    samples.length = 0
    runStates.clear()
  }

  return {
    record,
    recordState,
    snapshot,
    start,
    subscription: () => handle,
    dispose,
    /** 最近一次订阅失败的结构化原因（没失败就是 null）。 */
    failure: () => subscriptionFailure,
  }
}
