/**
 * 副作用注册 —— 单包唯一真源。
 * 一律成对回收：ctx.effect(() => { const off = subscribe(...); return () => off() })。
 * 本版不需要定时器（任务书 §二.2 不做定时轮询、§三 不做主动心跳）；出现即设计越界。
 * t35 合并要点：两包原先各自订阅 commands/change 与 tools/change，合并后只订阅一次，
 * 事件名不变（宿主既有广播，不改对外契约）。
 */

import { CODES, fail } from '../lib/errors.js'
import { subscribe } from '../lib/host-api.js'
import { createAdjudicateGate } from './adjudicate-gate.js'

/** 只读广播的事件名（取证自 host/Event 目录）。 */
export const WATCHED_EVENTS = Object.freeze(['commands/change', 'tools/change'])

/**
 * 两件事：
 *   ① 只读广播（commands/change、tools/change）—— 订不上算装配失败，回滚已订的；
 *   ② 无人值守裁决闸门（tools/pre-execute）—— 这是一个**拦截点**，订不上意味着
 *      「无人值守裁决整层不生效」。它失败时不回滚 ①，但要如实报告给调用方，
 *      由 apply() 决定是警告还是中止；吞掉它就等于静默降级成「没有裁决」。
 *
 * @param {object} host
 * @param {object} logger
 * @param {{ reviewer?: Function | null, attended?: () => boolean, baseDecision?: string, knownEvents?: string[] }} [gateOptions]
 * @returns {{ ok: true, dispose: () => void, gate: { ok: boolean, mode?: string, code?: string, message?: string } }
 *   | { ok: false, code: string, message: string }}
 */
export function registerEffects(host, logger, gateOptions = {}) {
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

  // ② 裁决闸门。单独处理失败：它挂了不代表只读广播也要回滚，
  // 但必须让调用方看见 —— 这是「静默降级」最容易藏身的地方。
  //
  // `enableGate === false` 是**不挂**，不是「挂上但放行」。
  // 这个区分是本仓那条纪律的直接应用：不挂 = 这一层不存在（调用点看得见），
  // 挂上但永远放行 = 与「挂上了且判过」同形，后者会让日志出现一堆没意义的
  // 「裁决 allow」，而真正该看的时候没人能分辨那到底是判过还是没判。
  //
  // 为什么需要这个开关：没有 reviewer 时，第 3 层会把 baseDecision='ask'
  // 判成 needsHuman → 映射成 { kind:'ask' } → 宿主审批策略是 never 时
  // 等于**每一个工具调用都被拒**（实测 6/6）。没有判断能力时不替用户做判断。
  const gateEnabled = gateOptions.enableGate !== false
  const gate = gateEnabled
    ? createAdjudicateGate(host, { ...gateOptions, logger })
    : { ok: true, dispose: () => {}, mode: 'disabled', skipped: true }
  if (gateEnabled === false) {
    logger.info('裁决闸门按装配决定不挂（enableGate=false）：没有审查能力时不替用户做判断。')
  }
  if (gate.ok === true) disposers.push(gate.dispose)
  else logger.warn(`裁决闸门未挂上（${gate.code}）：${gate.message}`)

  return {
    ok: true,
    gate: gate.ok === true
      ? { ok: true, mode: gate.mode, mounted: gateEnabled && gate.skipped !== true }
      : { ok: false, code: gate.code, message: gate.message, missing: gate.missing },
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
