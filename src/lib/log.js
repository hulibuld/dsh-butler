/**
 * 统一日志出口。级别来自 config.logLevel。
 *
 * 只记录任务图、路由与错误码，不记录凭据、不记录成员对话正文。
 */

const ORDER = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 })

/** 合法级别，供 config 校验复用。 */
export const LEVELS = Object.freeze(Object.keys(ORDER))

/**
 * @typedef {object} Logger
 * @property {(message: string, meta?: unknown) => void} debug
 * @property {(message: string, meta?: unknown) => void} info
 * @property {(message: string, meta?: unknown) => void} warn
 * @property {(message: string, meta?: unknown) => void} error
 */

/**
 * @param {'debug'|'info'|'warn'|'error'} [level]
 * @param {Pick<Console, 'log'|'warn'|'error'>} [sink]
 * @returns {Logger}
 */
export function createLogger(level = 'info', sink = console) {
  const threshold = ORDER[level] ?? ORDER.info

  const write = (name) => (message, meta) => {
    if (ORDER[name] < threshold) return
    const line = `[dsh-butler] ${name}: ${message}`
    if (name === 'error') {
      if (typeof sink.error === 'function') sink.error(line, meta === undefined ? '' : meta)
      return
    }
    if (name === 'warn') {
      if (typeof sink.warn === 'function') sink.warn(line, meta === undefined ? '' : meta)
      return
    }
    if (typeof sink.log === 'function') sink.log(line, meta === undefined ? '' : meta)
  }

  return {
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
  }
}

/**
 * 统一「吞错」入口（t11 round-3 finding：14 处空 catch 无说明）。
 *
 * 背景：包里有十几处 dispose / unlink / 回滚的 catch 是空的。空 catch 本身不一定错
 * ——卸载期的二次失败确实不该掩盖第一次的失败——问题是读代码的人分不清
 * 「故意静默」和「忘了处理」。
 *
 * 三条约定：
 *   1. 只用于非致命路径（卸载、清理、回滚、可选能力探测）；主流程失败一律返回结构化错误。
 *   2. 至少记 debug 级日志（带 label 与原始 message），让「静默」是可查的静默。
 *   3. 不改变调用方控制流：同步版返回 fn() 的值或 undefined。
 */

/**
 * @param {unknown} error
 * @returns {string}
 */
function describeSwallowed(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * @param {object | undefined} logger
 * @param {string} label
 * @param {unknown} error
 */
function reportSwallowed(logger, label, error) {
  if (!logger || typeof logger.debug !== 'function') return
  logger.debug(`已吞掉非致命失败：${label}（${describeSwallowed(error)}）`)
}

/**
 * 同步吞错。
 *
 * @template T
 * @param {string} label 给日志读的短标签，例如 'dispose:commands' / 'unlink:lock'
 * @param {() => T} fn
 * @param {object} [logger]
 * @returns {T | undefined}
 */
export function swallow(label, fn, logger) {
  try {
    return fn()
  } catch (error) {
    reportSwallowed(logger, label, error)
    return undefined
  }
}

/**
 * 异步吞错。
 *
 * @template T
 * @param {string} label
 * @param {() => Promise<T> | T} fn
 * @param {object} [logger]
 * @returns {Promise<T | undefined>}
 */
export async function swallowAsync(label, fn, logger) {
  try {
    return await fn()
  } catch (error) {
    reportSwallowed(logger, label, error)
    return undefined
  }
}

/**
 * 批量回收 disposer：倒序执行，单个失败不影响其余。
 *
 * 这是包里出现次数最多的一类空 catch（装配回滚 + 卸载），单独给一个函数，
 * 免得每个调用点各写一遍 for/try/catch。
 *
 * @param {Array<() => void>} disposers
 * @param {object} [logger]
 * @param {string} [label]
 */
export function disposeAll(disposers, logger, label = 'dispose') {
  if (!Array.isArray(disposers)) return
  for (const dispose of [...disposers].reverse()) {
    swallow(label, dispose, logger)
  }
}
