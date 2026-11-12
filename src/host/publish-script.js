/**
 * 发布固定脚本 —— 只认四个动作，第五个拒、跳步也拒。
 *
 * 依据：任务书 §二.1「例外只有发布：走一个固定脚本（建仓 → 提交 → 推送 → 打 tag），
 * 只认这四个动作，不接受任意命令，失败原样报错、最多重试一次」。
 *
 * 规范名以旧骨架 docs/legacy/src-butler/host-bridge.js 的 PUBLISH_ACTIONS 为准：
 *   ['init', 'commit', 'push', 'tag']
 * 不另造 create-repo —— 两套名字并存就等于有了第二份动作表。
 *
 * 不拼 shell、不引子进程：执行器由调用方注入（execute），于是
 * 「拒绝第五个动作」「拒绝跳步」「失败只重试一次」都能在没有网、没有 git 的情况下验证。
 */

import { CODES, fail } from '../lib/errors.js'

/** 四个动作，顺序就是执行顺序。唯一真源。 */
export const PUBLISH_ACTIONS = Object.freeze(['init', 'commit', 'push', 'tag'])

/** 人话名，报错时用，避免用户在错误里看到 id 不知道指什么。 */
export const PUBLISH_ACTION_LABELS = Object.freeze({
  init: '建仓',
  commit: '提交',
  push: '推送',
  tag: '打 tag',
})

/** 最多重试一次（不是「最多重试到成功」）。 */
export const PUBLISH_MAX_RETRY = 1

/**
 * 只校验「是不是四个动作之一」。给不需要顺序判定的场合用。
 *
 * @param {string} action
 * @returns {{ ok: true, action: string, label: string } | { ok: false, code: string, message: string, allowed: string[], fields?: object[] }}
 */
export function validatePublishActionName(action) {
  const name = String(action ?? '').trim()

  if (name === '') {
    return fail(CODES.TASK_CONTRACT_INVALID, '发布动作是空的：只认得 建仓 / 提交 / 推送 / 打 tag 四个动作。', {
      allowed: [...PUBLISH_ACTIONS],
      fields: [{ path: 'action', problem: '必须非空' }],
    })
  }

  if (!PUBLISH_ACTIONS.includes(name)) {
    return fail(CODES.OUT_OF_SCOPE, `发布脚本不接受这个动作：${name}。只认得四个：${PUBLISH_ACTIONS.map((id) => PUBLISH_ACTION_LABELS[id]).join(' / ')}。`, {
      allowed: [...PUBLISH_ACTIONS],
      supported: [...PUBLISH_ACTIONS],
      rejected: name,
      nextStep: {
        install: '（无需安装）',
        where: '把这一步拆出去自己做；发布脚本只走 建仓 → 提交 → 推送 → 打 tag',
        back: '拆完重发同一句请求里属于发布的四步',
      },
    })
  }

  return { ok: true, action: name, label: PUBLISH_ACTION_LABELS[name] }
}

/**
 * 校验单个动作：必须在白名单里，且不能跳步、不能重复。
 *
 * 旧骨架的判定口径（host-bridge.js 第 58 行）：
 *   「不在 PUBLISH_ACTIONS 里、或跳步（如未 commit 就 push）都拒」
 *
 * @param {string} action
 * @param {string[]} [done] 已经完成的动作序列，默认空
 * @returns {{ ok: true, action: string, label: string, index: number } | { ok: false, code: string, message: string, allowed: string[], problem?: string, expected?: string }}
 */
export function validatePublishAction(action, done = []) {
  const checked = validatePublishActionName(action)
  if (!checked.ok) return checked

  const history = Array.isArray(done) ? done.map((item) => String(item ?? '').trim()) : []

  for (const [index, id] of history.entries()) {
    if (!PUBLISH_ACTIONS.includes(id) || PUBLISH_ACTIONS.indexOf(id) !== index) {
      return fail(CODES.TASK_CONTRACT_INVALID, `已完成动作序列不合法：第 ${index + 1} 个是「${id}」。`, {
        allowed: [...PUBLISH_ACTIONS],
        done: history,
        problem: 'bad_history',
      })
    }
  }

  const position = PUBLISH_ACTIONS.indexOf(checked.action)

  if (position < history.length) {
    return fail(CODES.TASK_CONTRACT_INVALID, `「${checked.label}」已经做过了，不重复执行。`, {
      allowed: [...PUBLISH_ACTIONS],
      done: history,
      problem: 'already_done',
    })
  }

  if (position > history.length) {
    const expected = PUBLISH_ACTIONS[history.length]
    return fail(CODES.TASK_CONTRACT_INVALID, `跳步了：还没做「${PUBLISH_ACTION_LABELS[expected]}」，不能先「${checked.label}」。`, {
      allowed: [...PUBLISH_ACTIONS],
      done: history,
      problem: 'skipped',
      expected,
    })
  }

  return { ok: true, action: checked.action, label: checked.label, index: position }
}

/**
 * 校验整份计划：每一步都得在四个动作里，且按 建仓 → 提交 → 推送 → 打 tag 的顺序走。
 *
 * @param {Array<string | { action: string }>} plan
 * @param {string[]} [done] 进来之前已经完成的动作
 * @returns {{ ok: true, actions: string[] } | { ok: false, code: string, message: string }}
 */
export function validatePublishPlan(plan, done = []) {
  if (!Array.isArray(plan) || plan.length === 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '发布计划是空的：至少要有一步（建仓 / 提交 / 推送 / 打 tag）。', {
      allowed: [...PUBLISH_ACTIONS],
      fields: [{ path: 'plan', problem: '必须是非空数组' }],
    })
  }

  const actions = Array.isArray(done) ? done.map((item) => String(item ?? '').trim()) : []
  const started = [...actions]

  for (const [index, step] of plan.entries()) {
    const raw = typeof step === 'string' ? step : step && typeof step === 'object' ? step.action : step
    const checked = validatePublishAction(raw, actions)
    if (!checked.ok) {
      return fail(checked.code, `发布计划第 ${index + 1} 步不合格：${checked.message}`, {
        allowed: checked.allowed,
        problem: checked.problem,
        expected: checked.expected,
        steps: actions,
        fields: [{ path: `plan[${index}].action`, problem: '只接受 init / commit / push / tag，且不许跳步' }],
      })
    }
    actions.push(checked.action)
  }

  return { ok: true, actions: actions.slice(started.length), allActions: actions }
}

/**
 * 跑一份发布计划。失败原样报错（保留原始 message），每个动作最多重试一次。
 *
 * @param {Array<string | { action: string, args?: object }>} plan
 * @param {{ execute?: (action: string, args: object) => Promise<any> | any, done?: string[], maxRetry?: number, logger?: object }} [options]
 * @returns {Promise<object>}
 */
export async function runPublishPlan(plan, options = {}) {
  const doneBefore = Array.isArray(options.done) ? options.done.map((item) => String(item ?? '').trim()) : []
  const checked = validatePublishPlan(plan, doneBefore)
  if (!checked.ok) return checked

  const execute = options.execute
  if (typeof execute !== 'function') {
    return fail(CODES.HOST_API_MISSING, '发布脚本没有执行器：发布只能走注入的固定执行器，不在这里拼 shell。', {
      missing: ['execute'],
    })
  }

  const maxRetry = Number.isInteger(options.maxRetry) && options.maxRetry >= 0 ? options.maxRetry : PUBLISH_MAX_RETRY
  const logger = options.logger
  const done = []
  let totalRetries = 0

  for (const step of plan) {
    const action = typeof step === 'string' ? step : step.action
    const args = step && typeof step === 'object' && step.args && typeof step.args === 'object' ? step.args : {}

    let attempts = 0
    let last = { ok: false, message: '未执行' }

    while (attempts <= maxRetry) {
      attempts += 1
      try {
        const output = await execute(action, args)
        last = { ok: true, output }
        break
      } catch (error) {
        last = {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          code: error && typeof error.code === 'string' ? error.code : undefined,
        }
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`发布动作 ${action} 第 ${attempts} 次失败：${last.message}`)
        }
      }
    }

    if (!last.ok) {
      return fail(last.code ?? CODES.TEAM_EXECUTION_FAILED, `发布动作「${PUBLISH_ACTION_LABELS[action] ?? action}」失败（原样报错，最多重试 ${maxRetry} 次）：${last.message}`, {
        action,
        attempts,
        retried: attempts > 1,
        originalMessage: last.message,
        done: done.map((item) => item.action),
        remaining: plan
          .map((item) => (typeof item === 'string' ? item : item.action))
          .slice(done.length),
      })
    }

    if (attempts > 1) totalRetries += attempts - 1
    done.push({ action, attempts, output: last.output })
  }

  return {
    ok: true,
    actions: done.map((item) => item.action),
    done,
    retries: totalRetries,
    maxRetry,
  }
}
