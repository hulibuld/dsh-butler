/**
 * 派活前重探账本 —— 每次派活都要留一条「什么时候探的、探出什么」。
 *
 * 依据：任务书 §十「每次派活前重探一次 AgentTeams，不只启动时」。
 * 只读探测：不建团队、不改状态、不缓存「不可用」。
 *
 * 这里不自己探测：探测函数由 services/host-probe.js 提供（唯一一份），本文件只负责
 * 「调用时机 + 记录 + 写日志」，这样账本可以在没有宿主的情况下用假探测函数验证。
 */

import { CODES, fail } from '../lib/errors.js'
import { probeAgentTeams } from '../services/host-probe.js'

/** 落盘文件名（与 tasks 同目录时用这个名字，单条 JSONL）。 */
export const PROBE_LEDGER_FILE = 'host-probes.jsonl'

/** 内存里最多留多少条，避免长会话无限增长。 */
export const PROBE_LEDGER_LIMIT = 50

/**
 * 造一个重探账本。
 *
 * @param {{ logger?: object, now?: () => string, probe?: (host: object) => object, limit?: number }} [options]
 * @returns {{ beforeDispatch: (host: object, extra?: object) => Promise<object>, records: () => object[], last: () => object | undefined, toJsonl: () => string }}
 */
export function createProbeLedger(options = {}) {
  const logger = options.logger
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const probe = typeof options.probe === 'function' ? options.probe : probeAgentTeams
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : PROBE_LEDGER_LIMIT

  /** @type {object[]} */
  const records = []

  return {
    /**
     * 派活前调用一次。成功返回记录，失败返回结构化错误（带上这次的时间与记录）。
     *
     * @param {object} host
     * @param {{ route?: string, workOrderId?: string }} [extra]
     * @returns {Promise<object>}
     */
    async beforeDispatch(host, extra = {}) {
      const at = now()
      const route = typeof extra.route === 'string' && extra.route.trim() !== '' ? extra.route.trim() : 'agentTeams.createTask'
      const probed = probe(host)

      const record = probed && probed.ok === true
        ? {
          at,
          ok: true,
          route,
          workOrderId: extra.workOrderId,
          methods: Array.isArray(probed.methods) ? [...probed.methods] : [],
        }
        : {
          at,
          ok: false,
          route,
          workOrderId: extra.workOrderId,
          code: probed && typeof probed.code === 'string' ? probed.code : CODES.HOST_API_MISSING,
          message: probed && typeof probed.message === 'string' ? probed.message : '探测失败且没有给出原因',
          missing: probed && Array.isArray(probed.missing) ? [...probed.missing] : [],
        }

      records.push(record)
      if (records.length > limit) records.splice(0, records.length - limit)

      if (logger && typeof logger.info === 'function') {
        if (record.ok) logger.info(`派活前重探 AgentTeams：ok（${at}）`, { methods: record.methods, route })
        else if (typeof logger.warn === 'function') logger.warn(`派活前重探 AgentTeams：fail（${at}）${record.code}`, { missing: record.missing })
      }

      if (record.ok) return { ok: true, record }

      return fail(record.code, `派活前重探失败（${at}）：${record.message}`, {
        probedAt: at,
        route,
        missing: record.missing,
        record,
        nextStep: probed && probed.nextStep ? probed.nextStep : undefined,
      })
    },

    /** 全部记录（拷贝，外部改不动内部状态）。 */
    records() {
      return records.map((record) => ({ ...record, methods: record.methods ? [...record.methods] : undefined, missing: record.missing ? [...record.missing] : undefined }))
    },

    /** 最近一次记录。 */
    last() {
      return records.length > 0 ? { ...records[records.length - 1] } : undefined
    },

    /** 便于落成 JSONL：一行一条，追加写即可。 */
    toJsonl() {
      return records.map((record) => JSON.stringify(record)).join('\n')
    },
  }
}
