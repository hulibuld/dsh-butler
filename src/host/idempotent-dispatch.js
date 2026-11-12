/**
 * 派活幂等账本 —— 同一张工单重复派活，不许产生第二个任务、第二张单。
 *
 * 依据：任务书 §三「派」与 §六 推进者（confirmed → dispatched 只由 Butler 推一次）。
 *
 * 三件事，按顺序挡住重复：
 *   1. 幂等键 = 工单 id + rev + 本批任务集（排序后）。同一键再来，直接返回上次结果。
 *   2. 工单级守卫：这张单已经成功派过，再派一律拒，并把上次的 key 一起给它对账。
 *   3. 并发守卫：同一次派活还在飞行中，第二次直接拒（retryable），不交叉建任务。
 *
 * 只做账本，不做重试、不做队列、不定时（任务书 §二.2）。
 */

import { CODES, fail } from '../lib/errors.js'

/**
 * 幂等键：工单 + rev + 任务集。任务集排序，保证「同一批活」算同一个键。
 *
 * @param {{ workOrderId: string, rev?: number | string, taskIds?: string[] }} input
 * @returns {string}
 */
export function dispatchKey(input = {}) {
  const id = String(input.workOrderId ?? '').trim()
  const rev = input.rev === undefined || input.rev === null ? '1' : String(input.rev)
  const taskIds = Array.isArray(input.taskIds) ? input.taskIds.map((taskId) => String(taskId ?? '').trim()).filter(Boolean).sort() : []
  return `${id}@rev${rev}#${taskIds.join(',')}`
}

/**
 * @param {{ logger?: object }} [options]
 * @returns {object}
 */
export function createDispatchLedger(options = {}) {
  const logger = options.logger

  /** @type {Map<string, object>} 幂等键 → 成功的派活结果 */
  const results = new Map()
  /** @type {Map<string, string>} 工单 id → 最近一次成功的幂等键 */
  const byWorkOrder = new Map()
  /** @type {Set<string>} 正在飞行中的工单 id */
  const inFlight = new Set()

  return {
    /**
     * 派活前先问一次：这张单是不是已经派成功过。
     *
     * @param {string} workOrderId
     * @returns {{ ok: true } | { ok: false, code: string, message: string, dispatchedKey?: string, idempotent: true }}
     */
    guard(workOrderId) {
      const id = String(workOrderId ?? '').trim()
      const key = byWorkOrder.get(id)
      if (key && results.has(key)) {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 已经派过活，本次请求不会产生第二张工单。`, {
          workOrderId: id,
          dispatchedKey: key,
          dispatched: [...(results.get(key).dispatched ?? [])],
          idempotent: true,
        })
      }
      if (inFlight.has(id)) {
        return fail(CODES.TEAM_EXECUTION_FAILED, `任务书 ${id} 正在派活中，本次请求被拒，避免交叉建任务。`, {
          workOrderId: id,
          retryable: true,
          idempotent: true,
        })
      }
      return { ok: true }
    },

    /**
     * 幂等执行：同一个键只真跑一次，后续调用返回上次结果并标 idempotent。
     *
     * @param {string} key
     * @param {() => Promise<object>} run
     * @returns {Promise<object>}
     */
    async once(key, run) {
      if (results.has(key)) {
        if (logger && typeof logger.info === 'function') {
          logger.info(`重复派活命中幂等账本：${key}，返回上次结果，不再建任务`)
        }
        return { ...results.get(key), idempotent: true }
      }

      const result = await run()
      if (result && result.ok === true) {
        results.set(key, result)
        const id = String(key).split('@rev')[0]
        if (id !== '') byWorkOrder.set(id, key)
      }
      return result
    },

    /** 飞行中标记：包住一次真实派活。 */
    async withFlight(workOrderId, run) {
      const id = String(workOrderId ?? '').trim()
      inFlight.add(id)
      try {
        return await run()
      } finally {
        inFlight.delete(id)
      }
    },

    /** 主动丢一次（用户撤销 / 该单作废时用），之后可以重新派。 */
    release(workOrderId) {
      const id = String(workOrderId ?? '').trim()
      const key = byWorkOrder.get(id)
      if (key) results.delete(key)
      byWorkOrder.delete(id)
      inFlight.delete(id)
      return { ok: true }
    },

    /** 诊断用：看过哪些键。 */
    keys() {
      return [...results.keys()]
    },
  }
}
