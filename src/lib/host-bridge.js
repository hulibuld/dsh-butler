/**
 * 宿主边界的**内部适配层** —— 不是对外入口。
 *
 * 唯一对外入口是 `src/host/index.js`（probe / dispatch / wake / publish 四方法 + 契约数据）。
 * 本文件存在的唯一理由：`tests/suite-t41.mjs` 与少量历史调用点用的是这几个名字与码
 * （`validatePublishStep`、`{ ok, text }` 形状的 `formatHostMissing`、`E_PUBLISH_ACTION_REJECTED`）。
 * t7 review 指出「两份桥并存」后，这里降级为适配层：
 *
 *   - 动作白名单与重试次数**不再自己定义**，直接从 `src/host/publish-script.js` 取；
 *   - 校验逻辑复用 host 层的 `validatePublishAction`，只把失败码翻译回 t41 认的那个码；
 *   - 唤醒复用 host 层的三段式提示常量，避免两处文案各自漂移。
 *
 * 新代码请直接用 `src/host/index.js`，别再往这里加能力。
 */

import { CODES, fail } from './errors.js'
import { resolveService } from './host-api.js'
import {
  PUBLISH_ACTIONS,
  PUBLISH_ACTION_LABELS,
  PUBLISH_MAX_RETRY,
  validatePublishAction,
} from '../host/publish-script.js'
import { HOST_MISSING_DEFAULTS, HOST_MISSING_HINTS as HOST_MISSING_HINTS_LAYER } from '../host/missing-agentteams.js'

export { PUBLISH_ACTIONS, PUBLISH_MAX_RETRY }

/**
 * 缺宿主时要讲清的三件事（任务书 §十 第 95 行）。
 *
 * 常量只有一份，定义在 `src/host/missing-agentteams.js`：`['install', 'where', 'return']`。
 * 这里 re-export 同一个数组，不再自己写一份 `back` —— 两处名字不一致时，
 * 「缺一段就拒」的判定会在两条路径上给出不同答案。
 *
 * 兼容：`formatHostMissing({ back })` 仍然可用（`normalizeHints` 把 `back` 当 `return` 的别名）。
 */
export const HOST_MISSING_HINTS = HOST_MISSING_HINTS_LAYER

/**
 * 校验发布脚本的下一步（t41 口径：白名单外与跳步都回 `E_PUBLISH_ACTION_REJECTED`）。
 *
 * @param {string} action
 * @param {string[]} [done] 已经完成的动作序列
 * @returns {{ ok: true, action: string, done: string[] }
 *          | { ok: false, code: string, message: string, action: string, expected?: string, supported: string[], done: string[] }}
 */
export function validatePublishStep(action, done = []) {
  const finished = Array.isArray(done) ? done : []
  const checked = validatePublishAction(action, finished)

  if (checked.ok) return { ok: true, action, done: [...finished, action] }

  const label = PUBLISH_ACTION_LABELS[action]
  const message = typeof action === 'string' && PUBLISH_ACTIONS.includes(action)
    ? `发布是固定脚本，不能跳步：下一步应当是「${checked.expected || '（四步已完成）'}」，收到「${action}」。`
    : `发布只认 ${PUBLISH_ACTIONS.join(' / ')} 四个动作，收到「${action}」。`

  return fail(CODES.PUBLISH_ACTION_REJECTED, message, {
    action,
    expected: checked.expected || '',
    label: label ?? '',
    supported: [...PUBLISH_ACTIONS],
    done: [...finished],
  })
}

/**
 * 生成缺宿主时的三段式提示。缺一段就是不合格的提示，直接拒而不是拼半句。
 *
 * @param {{ install?: string, where?: string, back?: string }} parts
 * @returns {{ ok: true, text: string } | { ok: false, code: string, message: string, missing: string[] }}
 */
export function formatHostMissing(parts = {}) {
  // 判定表只有一份（host 层）：`return`，`back` 是它的别名。
  // 注意不能直接调 normalizeHints：那个函数会把缺的键补成默认文案，
  // 「缺一段就拒」于是永远判不出来。
  const source = parts && typeof parts === 'object' ? parts : {}
  const valueOf = (key) => (key === 'return' ? source.return ?? source.back : source[key])
  const normalized = { install: valueOf('install'), where: valueOf('where'), return: valueOf('return') }
  const missing = HOST_MISSING_HINTS.filter((key) => typeof normalized[key] !== 'string' || normalized[key].trim() === '')
  if (missing.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, `缺宿主提示必须写清三件事，缺了 ${missing.join('、')}。`, {
      missing,
      required: [...HOST_MISSING_HINTS],
    })
  }
  return {
    ok: true,
    text: `装哪个：${normalized.install}\n点哪里：${normalized.where}\n装完怎么回来：${normalized.return}`,
  }
}

/**
 * 取宿主上的唤醒能力：优先 subagents.sendMessage，其次 agentTeams.sendMessage。
 *
 * 走 `resolveService` 而不是 `host[name]`：cordis 4.0.4 的 fiber 内 ctx 有 Proxy get 陷阱，
 * 读**没在 inject 里声明**的服务名会直接抛 `cannot get property "x" without inject`，
 * 不像普通对象那样返回 undefined（陷阱在 cordis lib/index.js:676，取证见 host-api.js:37 的注释）。
 * 裸读会让带上来的 `||` 右侧永远走不到，唤醒路径在真宿主上直接炸。
 */
function resolveWakeService(host) {
  if (!host || typeof host !== 'object') return null
  for (const name of ['subagents', 'agentTeams']) {
    const service = resolveService(host, name)
    if (service && typeof service.sendMessage === 'function') return { ok: true, service, serviceName: name }
  }
  return null
}

/**
 * 终态唤醒（t41 口径：拿不到宿主能力就 `E_HOST_API_MISSING` + 三段式；失败不改状态）。
 *
 * @param {object} host
 * @param {{ originSession: string, message: string, agent?: object }} input
 * @returns {Promise<{ ok: true, woken: true, via: string } | { ok: false, code: string, message: string, woken: false, nextStep?: object }>}
 */
export async function wake(host, input = {}) {
  const originSession = typeof input.originSession === 'string' ? input.originSession.trim() : ''
  const message = typeof input.message === 'string' ? input.message.trim() : ''

  if (originSession === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, 'wake 需要 originSession（回报回哪个会话）。', {
      woken: false,
      fields: [{ path: 'originSession', problem: '必须是非空字符串' }],
    })
  }
  if (message === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, 'wake 的 message 不能为空。', {
      woken: false,
      fields: [{ path: 'message', problem: '必须是非空字符串' }],
    })
  }

  const resolved = resolveWakeService(host)
  if (!resolved) {
    const hint = formatHostMissing({
      install: HOST_MISSING_DEFAULTS.install,
      where: HOST_MISSING_DEFAULTS.where,
      back: HOST_MISSING_DEFAULTS.return,
    })
    return fail(CODES.HOST_API_MISSING, '宿主没给唤醒能力，终态结果送不回原会话。', {
      woken: false,
      missing: ['subagents.sendMessage | agentTeams.sendMessage'],
      nextStep: hint.ok ? { text: hint.text } : { missing: hint.missing },
    })
  }

  try {
    await resolved.service.sendMessage(input.agent, originSession, [{ type: 'text', text: message }])
    return { ok: true, woken: true, via: resolved.serviceName }
  } catch (error) {
    return fail(
      CODES.HOST_API_MISSING,
      `唤醒 ${originSession} 失败：${error instanceof Error ? error.message : String(error)}；状态不回退。`,
      { woken: false, via: resolved.serviceName },
    )
  }
}
