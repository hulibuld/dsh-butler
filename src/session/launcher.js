/**
 * 会话创建 —— Butler 的「开新会话」能力（docs/能力对齐.md §1）。
 *
 * 只调宿主既有 ctx.agents.create，不自造队列、池或重试循环：
 *   - 不实现调度器；重试上限 1 次，写死在调用点；
 *   - 会话生命周期归宿主：dispose 由持有者按需调用；
 *   - 装配期不碰 ctx.*，这里每次调用现取服务（任务书 §十）。
 *
 * 失败一律结构化返回（六个码），不抛异常。
 */

import { CODES, fail } from '../lib/errors.js'
import { resolveService } from '../lib/host-api.js'
import { recordAudit } from '../core/audit.js'
import { readSettings, toAgentOptions } from '../core/settings.js'

/** 本模块会返回的失败码。 */
export const SESSION_ERROR_CODES = Object.freeze([
  CODES.SESSION_FACTORY_MISSING,
  CODES.SESSION_CREATE_FAILED,
  CODES.SESSION_PRESET_UNRESOLVED,
  CODES.SESSION_BUDGET_EXCEEDED,
  CODES.SESSION_PARENT_UNKNOWN,
  CODES.SESSION_ABORTED,
])

/**
 * 取会话工厂：agents.create 是唯一入口。
 *
 * @param {object} host
 * @returns {{ create: Function, list?: Function } | null}
 */
function sessionFactoryOf(host) {
  const agents = resolveService(host, 'agents')
  if (!agents || typeof agents.create !== 'function') return null
  return agents
}

/**
 * 建一个会话。
 *
 * @param {{ sessionId?: string, workOrderId?: string, preset?: string, cwd?: string,
 *           parentAgent?: object, strictParent?: boolean, meta?: object, agentOptions?: object,
 *           estimatedCostUsd?: number, signal?: { aborted?: boolean } }} [input]
 * @param {{ host?: object, logger?: object, config?: object, workOrderRoot?: string }} [deps]
 * @returns {Promise<object>}
 */
export async function createSession(input = {}, deps = {}) {
  const host = deps.host
  const config = deps.config ?? {}
  const workOrderRoot = deps.workOrderRoot ?? ''

  // 1. probe：宿主有没有建会话的能力
  const factory = sessionFactoryOf(host)
  if (!factory) {
    return fail(CODES.SESSION_FACTORY_MISSING, '宿主没提供建会话的能力，这一步做不了。', {
      fallback: 'in_place',
      missing: ['agents.create'],
      nextStep: {
        install: '启用提供 ctx.agents 的宿主能力',
        where: 'DSH 插件列表 → 会话与子代理能力 → 启用',
        back: '启用后重发同一句请求（本轮会在本会话里继续）',
      },
    })
  }

  // 2. 取消检查
  if (input.signal && input.signal.aborted === true) {
    return fail(CODES.SESSION_ABORTED, '建会话被取消了。', { retryable: false })
  }

  // 3. 解析 preset：拿不到就报，不猜默认
  const preset = String(input.preset ?? '').trim()
  const presets = resolveService(host, 'agentPresets')
  if (preset !== '' && presets && typeof presets.resolve === 'function') {
    let resolved
    try {
      resolved = presets.resolve(preset)
    } catch {
      resolved = undefined
    }
    if (!resolved) {
      return fail(CODES.SESSION_PRESET_UNRESOLVED, `没有可用的预设「${preset}」，建出来的会话会缺能力。`, {
        requested: preset,
        fields: [{ path: 'preset', problem: `agentPresets.resolve(${preset}) 没有结果` }],
      })
    }
  }

  // 4. 预算闸：预估成本不得超过上限
  const ceiling = Number.isFinite(config.costCeilingUsdPerOrder) ? config.costCeilingUsdPerOrder : 2.0
  const estimated = Number.isFinite(input.estimatedCostUsd) ? input.estimatedCostUsd : 0
  if (estimated > ceiling) {
    return fail(CODES.SESSION_BUDGET_EXCEEDED, `建这个会话预计会超出成本上限（${ceiling} 美元）。`, {
      estimatedCostUsd: estimated,
      ceilingUsd: ceiling,
      options: ['换轻模型', '减少成员'],
    })
  }

  // 5. parentAgent 存在性：不在就重建为孤儿会话，明确记 orphan
  let parentAgent = input.parentAgent
  let orphan = false
  if (parentAgent !== undefined && parentAgent !== null && typeof factory.list === 'function') {
    try {
      const list = factory.list()
      if (Array.isArray(list) && !list.includes(parentAgent)) {
        parentAgent = undefined
        orphan = true
      }
    } catch {
      // 列不出来不算失败：按原样带 parentAgent 试一次
    }
  }
  if (orphan && input.strictParent === true) {
    return fail(CODES.SESSION_PARENT_UNKNOWN, '原会话已经关了，子会话挂不上去。', {
      orphan: true,
      fields: [{ path: 'parentAgent', problem: '已不在 ctx.agents.list() 里' }],
    })
  }

  // 5.5 默认模型：设置页里选过的 provider/model/档位写在这里，没选过就是继承宿主。
  //
  //     只在调用方没有显式传 agentOptions 时才用设置里的值 —— 显式传参是调用方
  //     对这一次的意图，不该被用户偏好悄悄覆盖。
  let agentOptions = input.agentOptions
  let settingsUsed = false
  if ((agentOptions === undefined || agentOptions === null) && workOrderRoot !== '') {
    const stored = await readSettings(workOrderRoot)
    if (stored.ok === true) {
      const fromSettings = toAgentOptions(stored.settings)
      if (Object.keys(fromSettings).length > 0) {
        agentOptions = fromSettings
        settingsUsed = true
      }
    }
  }

  // 6. 创建：最多重试一次（写死在调用点，不是调度器）
  const options = buildOptions({ ...input, preset, parentAgent, ...(agentOptions ? { agentOptions } : {}) })
  let handle
  let firstError
  try {
    handle = await factory.create(options)
  } catch (error) {
    firstError = error
    try {
      handle = await factory.create(options)
    } catch (second) {
      return fail(CODES.SESSION_CREATE_FAILED, `宿主建会话失败：${text(second)}`, {
        causedBy: text(firstError),
        fallback: 'in_place',
        retryable: false,
      })
    }
  }

  // 7. 审计一行：成功创建才写
  const audit = recordAudit(workOrderRoot, {
    actor: 'butler',
    action: 'session.create',
    target: String(input.sessionId ?? ''),
    decision: 'allowed',
    gate: 'session-create',
    ...(input.workOrderId ? { workOrderId: String(input.workOrderId) } : {}),
    ...(orphan ? { orphan: true } : {}),
  })

  // 8. 句柄交给调用方；meta.created_session_ids 由调用方追加
  return {
    ok: true,
    sessionId: String(input.sessionId ?? ''),
    preset: preset === '' ? 'inherited' : preset,
    orphan,
    audit: audit.ok === true ? { written: audit.written } : { written: false, code: audit.code },
    ...(settingsUsed ? { agentOptions: { ...agentOptions } } : {}),
    ...(handle && typeof handle.dispose === 'function' ? { dispose: handle.dispose } : {}),
  }
}

function buildOptions(input) {
  const meta = { ...(input.meta && typeof input.meta === 'object' ? input.meta : {}) }
  if (input.cwd !== undefined) meta.cwd = input.cwd
  return {
    sessionId: String(input.sessionId ?? ''),
    ...(input.parentAgent !== undefined ? { parentAgent: input.parentAgent } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    ...(input.agentOptions && typeof input.agentOptions === 'object' ? { agentOptions: input.agentOptions } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  }
}

function text(value) {
  return value instanceof Error ? value.message : String(value)
}
