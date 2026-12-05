/**
 * 出站这一格对外的唯一入口 —— 把三块（分流 / 幂等队列 / 投递）装配成一个对象。
 *
 * ── 为什么在这里装配，而不是让调用方自己 new 三个 ────────────────────
 *
 * 三块的**配置来源是同一个**（`im.outbound.*` 那五个键），而它们的耦合点只有三处：
 *   · chunkBytes  → deliver（一片多长）
 *   · maxAttempts / baseDelayMs → deliver（重试几次、等多久）
 *   · outboxPath  → queue（幂等表落在哪）
 * 让调用方各传一次，就是三处「配了没生效」的入口。这里收一次，
 * 以后加第六个平台、改退避曲线，都不需要调用方跟着改。
 *
 * ── 关掉时是「明确不发」，不是「静默不发」 ───────────────────────────
 *
 * `im.outbound.enabled` 默认 false（config.js 的 W0 预留面就是按下限默认的）。
 * 关着时 deliver 返回 `code:'outbound-disabled'` 且 `ok:false` —— 与「发失败」
 * 用不同的 code。静默返回 ok:true 会让调用方以为消息出去了。
 *
 * ── 这里仍然没有定时器 ─────────────────────────────────────────
 *
 * 队列是「调一次发一次」的拉取式设计：没有后台循环、没有定时重试线程。
 * 退避发生在**这一次调用内部**（await sleep），调用返回即一切结束。
 * 机房常驻靠的是「有人调它」（IM 入站 / 界面按钮 / 命令行），不是靠它自己心跳。
 */

import { createOutbox, outboxPath } from './queue.js'
import { deliver as deliverOne } from './deliver.js'
import { decideOutboundTarget } from './target.js'
import { OUTBOUND_PLATFORMS, adapterOf, canonicalPlatform } from './adapters/index.js'

/** 出站对象的错误码。与 deliver 的 OUTBOUND_CODES 分开：那些是「发」的结局，这些是「装配」的。 */
export const OUTBOUND_GATE_CODES = Object.freeze({
  disabled: 'outbound-disabled',
  noRoot: 'outbound-no-root',
})

/**
 * 从 `im.outbound` 那段配置里取五个值，缺省值取与 config.js 一致的那一份。
 * 不 import config.js：那会把「读配置」和「默认值」耦成两处真源。
 * 这里只在配置整个缺失时兜底（测试与命令行直调会走这条路），
 * 真实装配路径上永远是 config.js 归一过的那份。
 *
 * @param {object} raw
 */
export function outboundConfigOf(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
  const num = (value, fallback, min, max) =>
    (Number.isFinite(value) && value >= min && value <= max ? value : fallback)
  return {
    enabled: bool(source.enabled, false),
    maxAttempts: Math.trunc(num(source.maxAttempts, 3, 1, 10)),
    baseDelayMs: Math.trunc(num(source.baseDelayMs, 2000, 0, 60000)),
    chunkBytes: Math.trunc(num(source.chunkBytes, 4000, 200, 65536)),
    outboxPath: typeof source.outboxPath === 'string' ? source.outboxPath.trim() : '',
  }
}

/**
 * 造一个出站器。
 *
 * @param {{
 *   config?: object,
 *   workOrderRoot?: string,
 *   request?: Function,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   onWarn?: (message: string) => void,
 *   queue?: object,
 * }} [options]
 * @returns {{
 *   enabled: boolean,
 *   platforms: readonly string[],
 *   decideTarget: typeof decideOutboundTarget,
 *   deliver: (message: object, extra?: object) => Promise<object>,
 *   queue: object,
 *   state: () => object,
 * }}
 */
export function createOutbound(options = {}) {
  const config = outboundConfigOf(options.config)
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {}

  // 落盘路径：配置给了就用配置，空则从 workOrderRoot 派生（与 settings.json /
  // im-dedupe.json 同一条推导）。两处都空 = 纯内存，且必须 warn ——
  // 因为「纯内存」正是 F1 的形状，不能一声不响地退到这个模式。
  const configuredPath = config.outboxPath !== ''
    ? config.outboxPath
    : outboxPath(typeof options.workOrderRoot === 'string' ? options.workOrderRoot : '')

  if (configuredPath === '') {
    onWarn('IM 出站没有落盘路径（im.outbound.outboxPath 与 workOrderRoot 都空）：本次退回纯内存，重启后幂等会失效')
  }

  const queue = options.queue && typeof options.queue.claim === 'function'
    ? options.queue
    : createOutbox({
      persistPath: configuredPath,
      now: options.now,
      onWarn,
    })

  const request = typeof options.request === 'function' ? options.request : undefined
  const sleep = typeof options.sleep === 'function' ? options.sleep : undefined
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  /**
   * @param {object} message 见 deliver.js 的入参
   * @param {{ dryRun?: boolean, chunkBytes?: number, maxAttempts?: number, baseDelayMs?: number }} [extra]
   * @returns {Promise<object>}
   */
  const deliver = async (message, extra = {}) => {
    if (config.enabled !== true) {
      return {
        ok: false,
        code: OUTBOUND_GATE_CODES.disabled,
        message: 'IM 出站未开启（im.outbound.enabled=false）：这条没有发出，打开开关再试',
        sent: 0,
        platform: canonicalPlatform(message?.platform),
      }
    }
    return deliverOne(message, {
      queue,
      request,
      sleep,
      now,
      chunkBytes: Number.isFinite(extra.chunkBytes) ? extra.chunkBytes : config.chunkBytes,
      maxAttempts: Number.isInteger(extra.maxAttempts) ? extra.maxAttempts : config.maxAttempts,
      baseDelayMs: Number.isFinite(extra.baseDelayMs) ? extra.baseDelayMs : config.baseDelayMs,
      dryRun: extra.dryRun === true,
      onWarn,
    })
  }

  return {
    enabled: config.enabled === true,
    platforms: OUTBOUND_PLATFORMS,
    decideTarget: decideOutboundTarget,
    adapterOf,
    deliver,
    queue,
    config,
    state: () => ({
      enabled: config.enabled === true,
      persisted: queue.persisted === true,
      outbox: queue.state(),
      platforms: OUTBOUND_PLATFORMS,
    }),
  }
}

export { OUTBOUND_PLATFORMS, adapterOf, canonicalPlatform, createOutbox, decideOutboundTarget, outboxPath }
export { OUTBOUND_CODES, backoffOf, deliver as deliverOnce } from './deliver.js'
export { DEFAULT_OUTBOX_LIMIT, OUTBOX_FILE_NAME } from './queue.js'
export { TARGET_CODES, REASON_GROUP_NOT_MENTIONED } from './target.js'
export { byteLength, splitBytes } from './bytes.js'
