/**
 * 链执行器（docs/交接.md §11 / §12）。
 * 只做编排：按路由结果决定「出草稿」还是「派活」。
 * 不判定路由（在 router.js），不做落盘（那是 work-order-store 的事），不拼 shell。
 * 本模块无长期状态，所以不注册成 service：需要 dispose 的只有 commands / tools / effects。
 */

import { CODES, fail } from '../lib/errors.js'
import { ALL_ROUTES } from './router.js'

/**
 * 取 pluginTeam 服务。缺失时返回结构化错误，绝不抛异常（docs/交接.md §11 硬性）。
 * 认三种形态：宿主 ctx.get('pluginTeam')、ctx.pluginTeam、以及调用方直接传进来的 service。
 * @param {object} host 宿主 cordis Context
 * @param {object} [override] 测试或上层注入时直接给一个 service
 * @returns {{ ok: true, service: object } | { ok: false, code: string, message: string }}
 */
export function getPluginTeam(host, override) {
  const service = override
    ?? (host && typeof host.get === 'function' ? host.get('pluginTeam') : undefined)
    ?? (host && typeof host === 'object' ? host.pluginTeam : undefined)

  if (!service || typeof service !== 'object') {
    return fail(CODES.CHAIN_NOT_INSTALLED, '「团队开发」这条链要的 pluginTeam 服务没挂上：它是本包自带的，属装配问题，不是少装了一个插件。', {
      chain: 'team',
      nextStep: {
        install: '（无需安装：单包自带 pluginTeam 服务）',
        where: '重载本插件；仍失败就把这条日志和 apply 报错一起交给维护者',
        back: '服务注册起来后重发同一句请求即可',
      },
    })
  }

  const hasPlan = typeof service.planWorkOrder === 'function' || typeof service.plan === 'function'
  if (!hasPlan) {
    return fail(CODES.CHAIN_NOT_INSTALLED, 'pluginTeam 服务在，但没暴露 planWorkOrder：单包的装配与命令不是同一次加载。', {
      chain: 'team',
      nextStep: {
        install: '（无需安装：pluginTeam 由 dsh-butler 本包提供）',
        where: 'DSH 插件列表 → 本地插件 → dsh-butler → 重载',
        back: '更新后回到本会话重发同一句请求',
      },
    })
  }

  return { ok: true, service }
}

/**
 * 不可逆动作的草稿。只描述打算做什么，不执行、不落盘。
 * @param {{ chain: string, skill: string, produce: string }} route
 * @param {string} request
 * @returns {{ chain: string, skill: string, steps: string[] }}
 */
/** 各链不可逆动作的具体影响面：会改哪些文件、会执行什么。 */
const DRAFT_TARGETS = Object.freeze({
  publish: ['package.json 的 version 与 files 白名单（发布流程会改这两处）', 'npm registry 上的包版本（对外可见，不可撤回已下载的版本）'],
  repo: ['本地新增 git 提交（会写 commit）', 'GitHub 上的远端仓库内容（对外可见；删库可恢复但有时间窗）'],
  team: ['docs/ 下的阶段产物（对标 / 架构 / 审查文件，可覆盖）', 'AgentTeams 里的任务与成员（可在看板撤回）'],
})

/**
 * 不可逆动作的草稿（t27 ④）：必须写清「会改什么 / 会执行什么」与逐步确认方式。
 * @param {{ chain: string, skill: string, produce: string }} route
 * @param {string} request
 */
export function draftFor(route, request) {
  return {
    chain: route.chain,
    skill: route.skill,
    request,
    willChange: DRAFT_TARGETS[route.chain] ?? ['（这条链不写文件，只产出结论）'],
    willRun: [`加载 skill「${route.skill}」并按它的流程处理：${request}`],
    steps: [
      '第 1 步：按上面的 willChange 逐条核对，哪一条不想动就先说',
      '第 2 步：需要的话我先跑一次 dry-run，把要执行的命令原样列出来',
      '第 3 步：确认无误回一句「就按这个执行」',
      '第 4 步：我才会真正跑；中途想停随时说「停」',
    ],
    confirm: '回复「就按这个执行」开始；不回就一直停在草稿态，什么都不改。',
  }
}


/**
 * 执行一条已判定好的链。
 * @param {{ host: object, config: object, logger: object }} runtime
 * @param {{ chain: string, request: string, dryRun?: boolean }} input
 * @returns {Promise<object>}
 */
export async function run(runtime, input) {
  const { host, config, logger } = runtime
  const chain = typeof input?.chain === 'string' ? input.chain : ''
  const request = typeof input?.request === 'string' ? input.request.trim() : ''
  const dryRun = input?.dryRun === undefined ? true : Boolean(input.dryRun)

  const route = ALL_ROUTES.find((entry) => entry.chain === chain)
  if (!route) {
    return fail(CODES.CHAIN_UNKNOWN, `没有这条链：${chain}`, { supported: config.chainsEnabled })
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      chain: route.chain,
      skill: route.skill,
      produce: route.produce,
      sideEffect: route.sideEffect,
      willChange: route.sideEffect === 'none' ? [] : [route.produce],
      note: 'dryRun 只报告打算怎么做，不落盘、不派活。加 --dry-run=false 才真正往下走。',
    }
  }

  if (route.sideEffect === 'irreversible' && !config.security.allowIrreversible) {
    logger.warn(`链 ${route.chain} 是不可逆动作，配置只允许出草稿`)
    return fail(CODES.IRREVERSIBLE_NEEDS_CONFIRM, `「${route.produce}」属于不可逆动作，当前配置只出草稿。`, {
      chain: route.chain,
      action: route.chain,
      draft: draftFor(route, request),
      nextStep: {
        install: '（无需安装）',
        where: '设置页把 security.allowIrreversible 打开，或当次明确说「就按这个执行」',
        back: '确认后重发同一句请求',
      },
    })
  }

  if (route.chain !== 'team') {
    // 没有 skill 的链（目前只有 approval）：别说「加载一个空名字的 skill」。
    // 它要的是当场按矩阵判一次写入口，而那件事在 gateFor，不在一份说明书里。
    const nextStep = route.skill === ''
      ? '这条链不吃 skill：它当场按岗位权限矩阵判一次写入口（放行 / 要你确认 / 不许），结论直接回给你。'
      : `加载 skill「${route.skill}」并按它推进；本插件只负责路由，不做这条链的实现。`
    return {
      ok: true,
      chain: route.chain,
      skill: route.skill,
      produce: route.produce,
      nextStep,
    }
  }

  const resolved = getPluginTeam(host)
  if (!resolved.ok) {
    logger.warn('pluginTeam 服务缺失，团队链不可用')
    return resolved
  }

  const plan = typeof resolved.service.planWorkOrder === 'function'
    ? resolved.service.planWorkOrder.bind(resolved.service)
    : resolved.service.plan.bind(resolved.service)

  try {
    const planned = await plan({ objective: request })
    return { ok: true, chain: route.chain, skill: route.skill, delegate: 'pluginTeam', result: planned }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    // QF-6：链在、执行失败 ≠ 没装。用执行失败码，别让用户去重装。
    return fail(CODES.CHAIN_EXECUTION_FAILED, `「团队开发」链已安装但执行失败：${detail}`, {
      chain: route.chain,
      nextStep: {
        install: '（无需安装）',
        where: '先看日志里 pluginTeam 的原始报错；分清是装配问题还是执行问题，别去查别的插件',
        back: '修好底层问题后重发同一句请求即可重试',
      },
    })
  }
}
