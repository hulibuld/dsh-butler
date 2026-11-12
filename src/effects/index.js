/**
 * 副作用注册 —— 单包唯一真源。
 *
 * 一律成对回收：ctx.effect(() => { const off = subscribe(...); return () => off() })。
 * 本版不需要定时器（任务书 §二.2 不做定时轮询、§三 不做主动心跳）；出现即设计越界。
 *
 * t35 合并要点：两包原先各自订阅 commands/change 与 tools/change，合并后只订阅一次，
 * 事件名不变（宿主既有广播，不改对外契约）。
 */

import { CODES, fail } from '../lib/errors.js'
import { subscribe } from '../lib/host-api.js'

/** 只读广播的事件名（取证自 host/Event 目录）。 */
export const WATCHED_EVENTS = Object.freeze(['commands/change', 'tools/change'])

/**
 * @param {object} host
 * @param {object} logger
 * @returns {{ ok: true, dispose: () => void } | { ok: false, code: string, message: string }}
 */
export function registerEffects(host, logger) {
  const disposers = []

  for (const event of WATCHED_EVENTS) {
    const result = subscribe(host, event, () => logger.debug(`收到广播：${event}`), logger)
    if (!result.ok) {
      // F-03：第二条订阅失败时，已成功那条的 disposer 必须回收，否则泄漏一个宿主监听器。
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (rollbackError) {
          logger.warn(`回滚已订阅事件失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`)
        }
      }
      return fail(CODES.HOST_API_MISSING, `订阅 ${event} 失败，副作用无法成对回收。`, {
        missing: result.missing ? result.missing : ['ctx.effect'],
        rolledBack: disposers.length,
      })
    }
    disposers.push(result.dispose)
  }

  return {
    ok: true,
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          // F-04：卸载期的二次失败不掩盖第一次的失败，但要留一行可查。
          logger.debug(`卸载订阅失败（不掩盖第一次失败）：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    },
  }
}
