/**
 * 宿主能力探测（任务书 §十 / docs/架构.md §1 规则 1）。
 *
 * 两件事分开：
 *   1. AgentTeams 是否可派活 —— 每次派活前都要重探，不是启动时探一次。
 *   2. 宿主注册面（commands / tools / effect / on / set）—— 装配期探一次，结果写 DECISIONS.md。
 *
 * 探测只读：不建团队、不改任何状态、不缓存「不可用」。
 */

import { CODES, fail } from '../lib/errors.js'
import { agentTeamsApi, resolveHostApi } from '../lib/host-api.js'

/** 派活需要的最小方法集。 */
export const AGENT_TEAMS_METHODS = Object.freeze(['createTask', 'updateTask', 'listTasks'])

/**
 * 派活前重探 AgentTeams。
 *
 * @param {object} host
 * @returns {{ ok: true, methods: string[] } | { ok: false, code: string, message: string, missing?: string[], nextStep?: object }}
 */
export function probeAgentTeams(host) {
  const api = agentTeamsApi(host)
  if (!api.ok) return api

  const missing = AGENT_TEAMS_METHODS.filter((method) => typeof api.service[method] !== 'function')
  if (missing.length > 0) {
    return fail(CODES.HOST_API_MISSING, `AgentTeams 缺方法：${missing.join('、')}`, {
      missing,
      nextStep: {
        install: '升级或启用提供完整 agentTeams 接口的插件',
        where: 'DSH 插件列表 → 本地插件 → agent-teams → 更新/启用',
        back: '更新后重发同一句请求，本插件每次派活前都会重新探测',
      },
    })
  }

  return { ok: true, methods: [...AGENT_TEAMS_METHODS] }
}

/**
 * 装配期探测宿主注册面，结果用于写 DECISIONS.md。
 *
 * @param {object} host
 * @returns {{ ok: boolean, report: object, code?: string, message?: string, missing?: string[] }}
 */
export function probeHostApis(host) {
  const api = resolveHostApi(host)
  const report = {
    commandsRegister: api.ok,
    toolsRegister: api.ok,
    agentTeams: api.ok ? Boolean(api.agentTeams) : false,
    effect: typeof host?.effect === 'function',
    on: typeof host?.on === 'function',
    provideService: typeof host?.set === 'function' || typeof host?.provide === 'function' || Boolean(host),
    assignService: typeof host === 'object' && Boolean(host),
  }

  if (api.ok) return { ok: true, report }
  return { ...api, ok: false, report }
}
