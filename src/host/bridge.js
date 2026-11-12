/**
 * 宿主接入桥 —— 把宿主层四个模块接成一个统一入口，方法清单见 `BRIDGE_METHODS`。
 *
 *   probe(extra?)                每次派活前调一次，不只启动时
 *   dispatch(order)              建任务并回报 task_ids；部分失败返回已建成的 ids，不静默重试
 *   wake(originSession, message) 终态唤醒回 origin_session；失败 woken:false，状态不回退
 *   publish(action, payload)     只认 PUBLISH_ACTIONS；失败原样报错、最多重试一次
 *   onTerminalReport(report)     终态报告落盘 + 唤醒（命令路径）
 *   subscribe(onReport)          订宿主真实事件 → 同一套终态处理（事件路径）
 *
 * 桥本身不做这些事，只把本目录的模块接起来：probe-ledger / idempotent-dispatch /
 * wake / publish-script / task-request。装配期只保存引用，不做任何 ctx.* 调用。
 *
 * 全都走注入：createTask / deliver / execute 由调用方给，
 * 于是整条链路能在没有宿主、没有网的情况下验证。
 */

import { CODES, fail } from '../lib/errors.js'
import { agentTeamsApi } from '../lib/host-api.js'
import { createProbeLedger } from './probe-ledger.js'
import { createDispatchLedger, dispatchKey } from './idempotent-dispatch.js'
import { handleTerminalReport, subscribeTerminalReports } from './wake.js'
import { runPublishPlan, validatePublishAction } from './publish-script.js'
import { hostMissingEnvelope } from './missing-agentteams.js'
import { assertTaskRequest } from './task-request.js'

/**
 * bridge 上实现的方法名清单。
 *
 * 旧清单写的是 `dispatch(order, members)` —— 声明两个参数，实现只有一个，
 * 第二参从来没有被用过；同时漏掉两个已经在跑的方法（`onTerminalReport` / `subscribe`），
 * 于是「清单」和「实现对不上」。现在逐条对着实现列，签名照抄实现。
 */
export const BRIDGE_METHODS = Object.freeze([
  'probe(extra?)',
  'dispatch(order)',
  'wake(originSession, message)',
  'publish(action, payload)',
  'onTerminalReport(report)',
  'subscribe(onReport)',
])

/**
 * @param {{ host?: object, logger?: object, store?: object, now?: () => string,
 *           createTask?: Function, deliver?: Function, execute?: Function }} [options]
 * @returns {{ ok: true, bridge: object, dispose: () => void } | { ok: false, code: string, message: string }}
 */
export function createHostBridge(options = {}) {
  const host = options.host
  const logger = options.logger
  const store = options.store

  const probes = createProbeLedger({ logger, now: options.now })
  const ledger = createDispatchLedger({ logger })

  const bridge = {
    /**
     * 每次派活前调一次。返回 { ok, route, checked_at, methods, missing }，并落一条记录。
     *
     * @param {{ route?: string, workOrderId?: string }} [extra]
     */
    async probe(extra = {}) {
      const result = await probes.beforeDispatch(host, extra)
      if (!result.ok) {
        return {
          ...hostMissingEnvelope({ code: result.code, message: result.message, missing: result.missing, workOrderId: extra.workOrderId }),
          record: result.record,
        }
      }
      return {
        ok: true,
        route: result.record.route,
        checked_at: result.record.at,
        methods: result.record.methods,
        missing: [],
      }
    },

    /**
     * 派活：先重探，再按幂等键建任务。重复调用返回上次结果，不建第二个任务。
     *
     * @param {{ workOrderId: string, rev?: number|string,
     *           tasks?: Array<{ id: string, request?: object, subject?: string, description?: string,
     *                           blockedBy?: string[], writeScopes?: string[] }>,
     *           caller?: object }} order
     */
    async dispatch(order = {}) {
      const workOrderId = String(order.workOrderId ?? '').trim()
      if (workOrderId === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, '派活必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }

      const guarded = ledger.guard(workOrderId)
      if (!guarded.ok) return guarded

      const probed = await bridge.probe({ route: 'agentTeams.createTask', workOrderId })
      if (!probed.ok) return probed

      const tasks = Array.isArray(order.tasks) ? order.tasks : []

      // 发出去之前逐条自检：空正文 / 缺任务号 / 多带键，都在这里挡住，不让宿主收到空壳。
      const problems = []
      for (const task of tasks) {
        const request = taskRequestOf(task)
        for (const problem of assertTaskRequest(request)) {
          problems.push({ path: `${task?.id ?? '?'}.${problem.path}`, problem: problem.problem })
        }
      }
      if (problems.length > 0) {
        return fail(CODES.TASK_CONTRACT_INVALID, '派活请求没通过自检，一个都不发出去。', {
          workOrderId,
          fields: problems,
        })
      }

      const key = dispatchKey({ workOrderId, rev: order.rev, taskIds: tasks.map((task) => task.id) })

      const createTask = options.createTask
        ?? (() => {
          const api = agentTeamsApi(host)
          if (!api.ok) return Promise.reject(new Error(api.message))
          return (request) => api.service.createTask(order.caller, request)
        })()

      return ledger.withFlight(workOrderId, () => ledger.once(key, async () => {
        const created = []
        for (const task of tasks) {
          try {
            await createTask(taskRequestOf(task))
            created.push(task.id)
          } catch (error) {
            return fail(CODES.TEAM_EXECUTION_FAILED, `建任务失败（${task.id}）：${error instanceof Error ? error.message : String(error)}；已建 ${created.length} 个，不静默重试。`, {
              workOrderId,
              created,
              retryable: true,
            })
          }
        }
        return { ok: true, workOrderId, dispatched: created, key, probe: { at: probed.checked_at, ok: true } }
      }))
    },

    /**
     * 终态唤醒：按 origin_session 把结果送回原会话。
     *
     * @param {string} originSession
     * @param {string} message
     */
    async wake(originSession, message) {
      const session = String(originSession ?? '').trim()
      if (session === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, '唤醒缺 origin_session：不知道该回哪个会话。', {
          fields: [{ path: 'originSession', problem: '必须非空' }],
        })
      }
      const text = String(message ?? '').trim()
      if (text === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, '唤醒缺内容：一句话结果不能是空的。', {
          fields: [{ path: 'message', problem: '必须非空' }],
        })
      }
      // 不再 ok:true 静默降级：没有投递器就是「送不回去」，必须让人看见。
      if (typeof options.deliver !== 'function') {
        return fail(CODES.HOST_API_MISSING, '没有投递器（deliver 未注入），终态结果送不回原会话。', {
          originSession: session,
          woken: false,
          missing: ['deliver'],
          inspectHint: 'Inspect: subagents.sendMessage / agentTeams.sendMessage',
        })
      }
      try {
        const delivered = await options.deliver(session, text)
        const woken = !delivered || delivered.ok !== false
        return { ok: true, woken, originSession: session, wakeError: woken ? undefined : delivered?.message }
      } catch (error) {
        return { ok: true, woken: false, originSession: session, wakeError: error instanceof Error ? error.message : String(error) }
      }
    },

    /**
     * 发布：只认四个动作，失败原样报错、最多重试一次。
     *
     * @param {string} action
     * @param {{ args?: object, done?: string[] }} [payload]
     */
    async publish(action, payload = {}) {
      const checked = validatePublishAction(action, payload.done)
      if (!checked.ok) return checked
      // maxRetry 的优先级：显式入参 > 装配期配置（patch 的 butler.publishMaxRetry）> 模块默认。
      const maxRetry = payload.maxRetry ?? options.publishMaxRetry
      return runPublishPlan([{ action: checked.action, args: payload.args }], {
        execute: options.execute,
        done: payload.done,
        maxRetry,
        logger,
      })
    },

    /** 终态报告处理（走 wake 的完整链路：验推进者 → 落盘 → 唤醒）。 */
    async onTerminalReport(report) {
      return handleTerminalReport(report, { store, logger, deliver: options.deliver })
    },

    /**
     * 订宿主真实事件，返回可回收句柄。
     *
     * 事件 → 报告候选由 wake 层出，落盘与唤醒统一走 `onTerminalReport`，
     * 于是「事件路径」和「命令路径」共用同一套推进者校验。
     */
    subscribe(onReport) {
      return subscribeTerminalReports(host, {
        logger,
        store,
        deliver: options.deliver,
        resolveService: options.resolveService ?? (() => {
          // 每次现取，不缓存（任务书 §十）：宿主可能在会话中途才挂上 agentTeams。
          const api = agentTeamsApi(host)
          return api && api.ok === true ? api.service : undefined
        }),
        resolveCaller: options.resolveCaller,
        onReport: async (report, event) => {
          if (typeof onReport === 'function') await onReport(report, event)
          return handleTerminalReport(report, { store, logger, deliver: options.deliver })
        },
      })
    },

    /** 重探账本（诊断用）。 */
    probeRecords() {
      return probes.records()
    },

    /** 幂等账本（诊断用）。 */
    dispatchKeys() {
      return ledger.keys()
    },
  }

  return {
    ok: true,
    bridge,
    dispose: () => {
      ledger.release('')
    },
  }
}

/**
 * 一条派活条目 → 宿主 `CreateTeamTaskRequest`。
 *
 * 上游（team-service）现在给的是已经拼好的 `request`；旧调用方给的是散字段。
 * 两条都收，但**输出只有一份形状**：四键，且带 `blockedBy` / `writeScopes`。
 *
 * @param {{ id?: string, request?: object, subject?: string, description?: string, blockedBy?: string[], writeScopes?: string[] }} task
 * @returns {object}
 */
function taskRequestOf(task) {
  if (task && typeof task.request === 'object' && task.request !== null) return task.request
  return {
    subject: String(task?.subject ?? ''),
    description: String(task?.description ?? ''),
    blockedBy: Array.isArray(task?.blockedBy) ? task.blockedBy : [],
    writeScopes: Array.isArray(task?.writeScopes) ? task.writeScopes : [],
  }
}

