/**
 * 缺 AgentTeams 时的三段式提示 + 降级出口。
 *
 * 依据：任务书 §十「缺了就说清三件事：装哪个、点哪里、装完怎么回来。
 * 装不上时降级为『只产任务书，你自己复制过去』」。
 *
 * 第三键的规范名以旧骨架 host-bridge.js 的 HOST_MISSING_HINTS 为准：`return`。
 * 兼容 `back`，因为 lib/host-api.js 的 nextStep 一直用 `back`，两处都要能读。
 */

import { CODES, fail } from '../lib/errors.js'

/** 三段式的三个键，缺一件就是不合格的提示。 */
export const HOST_MISSING_HINTS = Object.freeze(['install', 'where', 'return'])

/** 三段式正文。改这里要同步 README 与 prompts。 */
export const HOST_MISSING_DEFAULTS = Object.freeze({
  install: '启用 agent-teams 插件（它提供 ctx.agentTeams：createTask / updateTask / listTasks）',
  where: 'DSH 插件列表 → 本地插件 → agent-teams → 启用',
  return: '回到原会话，重发同一句请求即可——本插件每次派活前都重新探测，不用重启 DSH',
})

/** 降级出口的名字：只产任务书，用户自己复制过去。 */
export const FALLBACK_PRODUCE_ONLY = 'produce_only'

/**
 * 归一三个键：return 与 back 都收，缺的用默认值补。
 *
 * @param {object} [hints]
 * @returns {{ install: string, where: string, return: string }}
 */
export function normalizeHints(hints = {}) {
  const source = hints && typeof hints === 'object' ? hints : {}
  return {
    install: source.install || HOST_MISSING_DEFAULTS.install,
    where: source.where || HOST_MISSING_DEFAULTS.where,
    return: source.return || source.back || HOST_MISSING_DEFAULTS.return,
  }
}

/**
 * 把三段式渲染成多行文本（命令 / 日志都能直接用）。
 *
 * @param {object} [hints]
 * @returns {string}
 */
export function formatHostMissing(hints) {
  const parts = normalizeHints(hints)
  return ['下一步：', `  装哪个：${parts.install}`, `  点哪里：${parts.where}`, `  装完怎么回来：${parts.return}`].join('\n')
}

/**
 * 缺宿主时的结构化失败：保留原错误码，带上三段式、降级出口与已产出的任务书。
 *
 * @param {{ code?: string, message?: string, missing?: string[], workOrderId?: string, hints?: object }} [input]
 * @returns {object}
 */
export function hostMissingEnvelope(input = {}) {
  const missing = Array.isArray(input.missing) && input.missing.length > 0 ? [...input.missing] : ['agentTeams.createTask']
  const parts = normalizeHints(input.hints)

  return fail(input.code ?? CODES.HOST_API_MISSING, input.message ?? '宿主没提供 AgentTeams，任务派不出去。', {
    missing,
    nextStep: { install: parts.install, where: parts.where, back: parts.return },
    hintText: formatHostMissing(input.hints),
    fallback: FALLBACK_PRODUCE_ONLY,
    degrade: {
      mode: FALLBACK_PRODUCE_ONLY,
      keep: ['work_order', 'task_graph', 'member_roster'],
      message: '装不上也能开工：任务书已经产出，复制这段派活说明自己发出去，回来贴结果即可',
    },
    workOrderId: input.workOrderId,
  })
}
