/**
 * /dsh-plugin-team 命令本体（一命令一文件）。
 *
 * 只做：参数归一 → 调 pluginTeam 服务的五个动作。
 * 不写状态机（在 services/work-order-store.js）、不建任务图（在 orchestrator.js）。
 */

import { CODES, fail } from '../lib/errors.js'
import { ACTIONS, SERVICE_NAME, currentInitiatorOf } from '../services/team-service.js'

const ACTION_SET = new Set(ACTIONS)

/**
 * 把斜杠命令原话拆成结构参数。只认 --action= / --work-order= / --template= / --confirm-id= / --evidence= 五种写法。
 *
 * @param {string} rawInput
 * @returns {{ objective: string, action: string, workOrderId: string, template: string, confirmId: string, evidence: string }}
 */
export function parseInvocation(rawInput) {
  const tokens = String(rawInput ?? '').split(/\s+/).filter(Boolean)
  const words = []
  let action = ''
  let workOrderId = ''
  let template = ''
  let confirmId = ''
  let evidence = ''
  let pinned = ''

  for (const token of tokens) {
    const matched = /^--(action|work-order|template|confirm-id|evidence|pinned)=(.+)$/.exec(token)
    if (matched) {
      if (matched[1] === 'action') action = matched[2].trim()
      else if (matched[1] === 'work-order') workOrderId = matched[2].trim()
      else if (matched[1] === 'confirm-id') confirmId = matched[2].trim()
      else if (matched[1] === 'evidence') evidence = matched[2].trim()
      else if (matched[1] === 'pinned') pinned = matched[2].trim()
      else template = matched[2].trim()
      continue
    }
    words.push(token)
  }

  return { objective: words.join(' '), action, workOrderId, template, confirmId, evidence, pinned }
}

/**
 * @param {{ host: object, config: object, logger: object, service?: object }} runtime
 * @param {object} input 宿主 invocation（含 rawInput）或已解析的对象
 * @returns {Promise<object>}
 */
export async function teamHandler(runtime, input) {
  const parsed = input && typeof input.rawInput === 'string'
    ? parseInvocation(input.rawInput)
    : {
      action: '',
      workOrderId: '',
      template: '',
      confirmId: '',
      evidence: '',
      pinned: '',
      objective: '',
      ...(input && typeof input === 'object' ? input : {}),
    }

  const requestedAction = String(parsed.action ?? '').trim()
  if (requestedAction !== '' && !ACTION_SET.has(requestedAction)) {
    return fail(CODES.TASK_CONTRACT_INVALID, `没有这个动作：${requestedAction}`, { supported: [...ACTIONS] })
  }

  const service = runtime?.service
    ?? (typeof runtime?.host?.get === 'function' ? runtime.host.get(SERVICE_NAME) : undefined)
    ?? runtime?.host?.[SERVICE_NAME]

  if (!service || typeof service !== 'object') {
    return fail(CODES.HOST_API_MISSING, 'pluginTeam 服务没挂上，命令无法执行。', {
      missing: [SERVICE_NAME],
      nextStep: {
        install: '确认 dsh-butler 已启用（pluginTeam 服务由它自己提供，不再有第二个插件）',
        where: 'DSH 插件列表 → 本地插件 → dsh-butler → 启用',
        back: '启用后重发同一句请求（命令名仍是 /dsh-plugin-team）',
      },
    })
  }

  // P0-2 小白默认路径：没传 --action 时按工单状态自动判定；显式传参的精确路径逐字不动。
  let action = requestedAction
  if (action === '') {
    if (typeof parsed.workOrderId !== 'string' || parsed.workOrderId.trim() === '') {
      action = 'plan'
    } else {
      const peek = await service.statusWorkOrder({ workOrderId: parsed.workOrderId })
      if (peek.ok !== true) return peek
      if (peek.status === 'draft') action = 'confirm'
      else if (peek.status === 'confirmed') action = 'dispatch'
      else if (peek.status === 'reported') action = 'report'
      else action = 'status'
    }
  }

  if (action === 'plan') {
    if (typeof parsed.objective !== 'string' || parsed.objective.trim() === '') {
      return fail(CODES.TASK_CONTRACT_INVALID, 'plan 需要一句话目标产物。', {
        fields: [{ path: 'objective', problem: '必须是非空字符串' }],
        examples: ['/dsh-plugin-team 做一个把剪贴板历史变成搜索面板的插件'],
      })
    }
    const result = await service.planWorkOrder({ objective: parsed.objective, template: parsed.template || undefined })
    return result
  }

  if (action === 'cleanup') {
    // 清理是全局动作，不需要 workOrderId，先于必填校验。
    return service.cleanupWorkOrders({})
  }

  if (typeof parsed.workOrderId !== 'string' || parsed.workOrderId.trim() === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, `${action} 必须带 --work-order=<id>。`, {
      fields: [{ path: 'work-order', problem: 'confirm / dispatch / status / report 必填' }],
    })
  }

  if (action === 'confirm') {
    // F-01（t10 修复）：命令通道由用户亲手输入，推进者记 user；工具通道由模型调用，一律拒绝。
    // 缺了这道守卫，模型调 plugin_team(action=confirm) 就能把 draft 推到 confirmed，
    // 并在 history 里落一个假的 by:'user'（伪造审计线且能过 PROMOTERS 校验永久落盘）。
    const initiatedBy = typeof parsed.initiatedBy === 'string' && parsed.initiatedBy !== '' ? parsed.initiatedBy : 'user'
    if (initiatedBy === 'model' || initiatedBy === 'butler') {
      return fail(
        CODES.TASK_CONTRACT_INVALID,
        `任务书 ${parsed.workOrderId} 的确认只能由用户在会话里亲手发命令：${initiatedBy} 不能替用户确认。`,
        {
          workOrderId: parsed.workOrderId,
          status: 'draft',
          initiatedBy,
          nextStep: {
            install: '（无需安装）',
            where: '由用户在会话里发 /dsh-plugin-team <目标> --action=confirm --work-order=<id>',
            back: '用户确认后再 dispatch，history 里才会记真实的推进者',
          },
        },
      )
    }
    return service.confirmWorkOrder({ workOrderId: parsed.workOrderId, by: 'user' })
  }
  if (action === 'dispatch') {
    return service.dispatchWorkOrder({
      workOrderId: parsed.workOrderId,
      confirmId: parsed.confirmId,
      // caller 走 currentInitiatorOf：`runtime?.host?.agent` 在真 fiber 里会被 Proxy get
      // 陷阱抛错（可选链不捕获抛错），见 lib/host-api.js 该函数的注释。
      caller: input?.agent ?? currentInitiatorOf(runtime?.host),
      // 命令通道（rawInput）由用户亲手输入，记 user；工具通道由模型调用，记 model，
      // draft 态是否放行由 dispatchWorkOrder 决定（t21 F-01）。
      initiatedBy: parsed.initiatedBy ?? 'user',
    })
  }
  if (action === 'pin') {
    const raw = parsed.pinned
    const pinned = raw === false || raw === 'false' || raw === '0' ? false : true
    return service.pinWorkOrder({ workOrderId: parsed.workOrderId, pinned })
  }
  if (action === 'status') {
    return service.statusWorkOrder({ workOrderId: parsed.workOrderId })
  }
  return service.reportWorkOrder({ workOrderId: parsed.workOrderId, evidence: parsed.evidence ?? input?.evidence })
}
