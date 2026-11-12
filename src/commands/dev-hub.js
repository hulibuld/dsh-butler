/**
 * /dev-hub 命令本体（一命令一文件）。
 *
 * 只做：参数归一 → 调 router 判定 → 调 hub-service 执行。
 * 不写路由表（在 services/router.js），不拼 shell，不直接读写磁盘。
 * 参数定义见 docs/架构.md §6.3。
 */

import { CODES, fail } from '../lib/errors.js'
import { CHAIN_IDS, resolve, routeOf } from '../services/router.js'
import { run } from '../services/hub-service.js'

const CHAIN_SET = new Set(CHAIN_IDS)

/**
 * 把斜杠命令的原话拆成结构参数。
 *
 * 只认两种写法：`--chain=<id>` 与 `--dry-run=<true|false>`。
 * 其余 token 原样拼回 request，不做语法猜测、不做 shell 解析。
 *
 * @param {string} rawInput
 * @returns {{ request: string, chain: string, dryRun: boolean }}
 */
export function parseInvocation(rawInput) {
  const tokens = String(rawInput ?? '').split(/\s+/).filter(Boolean)
  const words = []
  let chain = ''
  let dryRun = true

  for (const token of tokens) {
    const matched = /^--(chain|dry-run)=(.*)$/.exec(token)
    if (matched) {
      if (matched[1] === 'chain') chain = matched[2].trim()
      else dryRun = !/^(false|0|no)$/i.test(matched[2].trim())
      continue
    }
    if (token === '--dry-run') {
      dryRun = true
      continue
    }
    words.push(token)
  }

  return { request: words.join(' '), chain, dryRun }
}

/**
 * @param {{ host: object, config: object, logger: object }} runtime
 * @param {{ request?: string, chain?: string, dryRun?: boolean }} input
 * @returns {Promise<object>}
 */
export async function hubHandler(runtime, input) {
  const request = typeof input?.request === 'string' ? input.request.trim() : ''
  const explicitChain = typeof input?.chain === 'string' ? input.chain.trim() : ''
  const dryRun = input?.dryRun === undefined ? true : Boolean(input.dryRun)

  if (request === '') {
    return fail(CODES.CHAIN_UNKNOWN, '没读到要做什么：把你要做的事用一句话说出来。', {
      supported: [...CHAIN_IDS],
    })
  }

  let route
  if (explicitChain !== '') {
    if (!CHAIN_SET.has(explicitChain)) {
      return fail(CODES.CHAIN_UNKNOWN, `没有这条链：${explicitChain}`, { supported: [...CHAIN_IDS] })
    }
    if (!runtime.config.chainsEnabled.includes(explicitChain)) {
      return fail(CODES.CHAIN_UNKNOWN, `这条链在配置里被关了：${explicitChain}`, {
        supported: [...runtime.config.chainsEnabled],
      })
    }
    const found = routeOf(explicitChain)
    route = {
      ok: true,
      chain: found.chain,
      skill: found.skill,
      produce: found.produce,
      sideEffect: found.sideEffect,
      alsoMatched: [],
      specified: true,
    }
  } else {
    route = resolve(request, runtime.config.chainsEnabled)
    if (!route.ok) return route
  }

  runtime.logger.debug(`路由：${route.chain} → ${route.skill}（dryRun=${dryRun}）`)
  const result = await run(runtime, { chain: route.chain, request, dryRun })
  return { ...result, route: { ...route } }
}
