/**
 * 会话创建 —— Butler 的「开新会话」能力（docs/交接.md §15）。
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

/**
 * 思考强度档位表：policy 的四档 → 宿主实际枚举。
 *
 * 宿主只认 `low` / `high` / `max`（buddy 渠道实测），而 `model/policy.js` 产出
 * `low` / `medium` / `high` / `inherited`。medium 落 `high` 而不是 `max`：
 * 中档任务不值得按最高档烧钱。空串与 `inherited` 都不传 —— 「继承宿主」不是一个值，
 * 是不设这个键。`max` 不在 policy 的词汇里，但它是宿主的合法枚举，显式传就原样透传。
 *
 * 映射只此一处，读的人不必满文件找 if。
 */
export const EFFORT_TO_HOST = Object.freeze({
  '': '',
  inherited: '',
  low: 'low',
  medium: 'high',
  high: 'high',
  max: 'max',
})

/**
 * 把 policy 的一个 effort 翻成宿主认得的档位。
 *
 * 三种结局分开报，调用方才能区分「本来就该继承」与「传了个野值」：
 *   - 命中非空档位 → `{ effort: 'low'|'high'|'max', applied: true, known: true }`
 *   - 空串 / inherited → `{ effort: '', applied: false, known: true }`（正常继承）
 *   - 表里没有 → `{ effort: '', applied: false, known: false }`（不抛异常）
 *
 * @param {unknown} effort
 * @returns {{ requested: string, effort: string, applied: boolean, known: boolean }}
 */
export function effortToHost(effort) {
  const requested = typeof effort === 'string' ? effort.trim().toLowerCase() : ''
  if (!Object.prototype.hasOwnProperty.call(EFFORT_TO_HOST, requested)) {
    return { requested, effort: '', applied: false, known: false }
  }
  const mapped = EFFORT_TO_HOST[requested]
  return { requested, effort: mapped, applied: mapped !== '', known: true }
}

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
 *           effort?: string, estimatedCostUsd?: number, signal?: { aborted?: boolean } }} [input]
 *
 * `effort` 直接收 `model/policy.js` `chooseModel()` 算出的那个字符串（low/medium/high/inherited），
 * 本函数负责折进 `agentOptions.reasoningEffort`；映射表见 `EFFORT_TO_HOST`，不认识的值不传也不抛。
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

  // 5.6 思考强度：policy 的 effort 折进同一份 agentOptions 的 reasoningEffort。
  //
  //     为什么是「折进」而不是「另传一个键」：宿主 agents.create 只认
  //     agentOptions.{provider,model,reasoningEffort} 三件套，档位只能长在那份对象里。
  //     为什么 provider/model 与档位要互相独立：设置页常见的组合就是「选了渠道和模型、
  //     没选档位」（core/settings.js 的 toAgentOptions 这时不写 reasoningEffort 键），
  //     那一格必须能被 policy 的 effort 单独填上，反之亦然。
  //
  //     优先级（只有三档，写死在这里，别处不再判）：
  //       ① 调用方显式给了 agentOptions.reasoningEffort → 听调用方的，effort 不覆盖
  //       ② input.effort 能翻成宿主档位（low/high/max）→ 写进去
  //       ③ 其余（空串 / inherited / 不认识的值）→ 键不出现，继承宿主
  const effort = effortToHost(input.effort)
  let effortApplied = false
  let effortSource = 'inherited'
  if (effort.applied) {
    const explicitEffort = agentOptions && typeof agentOptions === 'object' ? agentOptions.reasoningEffort : undefined
    const explicitSet = typeof explicitEffort === 'string' && explicitEffort.trim() !== ''
    if (explicitSet) {
      // = 'agentOptions'：调用方自己点过档位，policy 的建议不该盖掉它。
      effortSource = 'agentOptions'
    } else {
      effortApplied = true
      effortSource = 'policy'
      agentOptions = { ...(agentOptions && typeof agentOptions === 'object' ? agentOptions : {}), reasoningEffort: effort.effort }
    }
  } else if (effort.requested !== '' && effort.known !== true) {
    // 野值：不传、不抛，只在返回体里标出来，让人知道这一格没生效。
    effortSource = 'unknown'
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
    ...(settingsUsed || effortApplied ? { agentOptions: { ...agentOptions } } : {}),
    // 思考强度这一格到底怎么落的：true 才表示真的写进了宿主 agentOptions。
    // 野值（表里没有的档位名）在这里是 false + effortSource 'unknown'，不抛异常。
    effortApplied,
    effortSource,
    ...(effort.requested === '' ? {} : { effortRequested: effort.requested }),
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
