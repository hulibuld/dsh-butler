/**
 * token 速率采样 —— `/rate` 背后的唯一数据源。
 *
 * 为什么不能用账本：`ledger.json` 的 `days` 只有天粒度、`planHourBuckets` 只有小时桶且
 * 只覆盖一个 provider、`planSamples` 是空的。灯柱要的是「现在每分钟吐出多少 token」，
 * 只能从宿主实时事件里取。
 *
 * 取法：`session/event(session, event)` 里 `event.type === 'assistant/message'` 的那条，
 * 带 `event.data.usage.outputTokens`；时间取事件信封的 `time`（拿不到就用收到样本的时刻）。
 *
 * 三条纪律：
 *   1. **只留最近 90 秒**。滚动窗口，超窗即丢；不起定时器、不发心跳。
 *   2. **不编数字、不编单号**。`outputTokens` 不是有限正数就不记；`workOrderId` 拿不到
 *      就是 `null`。
 *   3. **订阅是懒建立的**。宿主装配阶段（`apply()`）不许多挂监听——`/rate` 第一次被问
 *      才订上 `session/event`，此后常驻到 `dispose()`。这样「装配不动宿主」这条既有契约
 *      不被破坏，第一根柱子出现之前的样本本来也无处可用。
 */

import { subscribe } from '../lib/host-api.js'
import { SWEEP_EVENTS } from './terminal-events.js'

/** 滚动窗口长度：90 秒。灯柱看的是「刚才」的速率，不是今天的平均。 */
export const RATE_WINDOW_MS = 90 * 1000

/** 只认这一条事件；`SWEEP_EVENTS` 里的订阅清单也从这里取。 */
export const RATE_EVENT = 'session/event'

/** 单个 run 至少几条样本才出速率（1 条样本算不出「每分钟」）。 */
export const RATE_MIN_SAMPLES = 2

const RATE_WINDOW_MINUTES = RATE_WINDOW_MS / 60000

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 事件信封上的时间归一成毫秒。
 * 宿主可能给数字（epoch 毫秒/秒）、Date、或 ISO 字符串；都不认就返回 null。
 *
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
 *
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
 *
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
 *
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
 * 造一个速率采样器。**造的时候不订阅**，第一次 `snapshot()` 才订上 `session/event`。
 *
 * @param {{ host?: object, logger?: object, now?: () => number }} [options]
 * @returns {{ record: (sample: object) => void, snapshot: () => { runs: object[], windowMs: number },
 *   start: () => { ok: boolean, code?: string, message?: string }, subscription: () => object | null,
 *   dispose: () => void }}
 */
export function createRateTracker(options = {}) {
  const { host, logger, now = () => Date.now() } = options
  const samples = []
  let handle = null
  let subscriptionFailure = null
  let disposed = false

  const prune = (at) => {
    const floor = at - RATE_WINDOW_MS
    while (samples.length > 0 && samples[0].at < floor) samples.shift()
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
    for (const bucket of grouped.values()) {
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
    samples.length = 0
  }

  return {
    record,
    snapshot,
    start,
    subscription: () => handle,
    dispose,
    /** 最近一次订阅失败的结构化原因（没失败就是 null）。 */
    failure: () => subscriptionFailure,
  }
}
