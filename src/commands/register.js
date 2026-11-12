/**
 * 宿主注册的唯一适配点 —— 命令与工具都经这里。
 *
 * t35 合并要点：原 dev-hub 与 dsh-plugin-team 各有一份 register.js（后者只是转调 host-api），
 * 合并后只保留一份，且把「怎么办」的兜底指引一并带进来（原先只在 dev-hub 侧）。
 *
 * 注册 API 取证自 cordis_inspect_query(platform:'host', provider:'Service')：
 *   commands.register({ name, description, input: { hint }, handler(invocation) }) → disposer
 *   tools.register({ name, description, parameters, output, execute }) → disposer
 * name 不带前导斜杠；handler 返回 { kind: 'success', text } 或 { kind: 'error', text }。
 */

import { CODES, fail, guidanceFor, isFail } from '../lib/errors.js'
import { FALLBACK_PRODUCE_ONLY, formatHostMissing } from '../host/index.js'
import { disposeAll } from '../lib/log.js'

/**
 * @param {object} host
 * @param {string} name
 * @returns {object | undefined}
 */
function serviceOf(host, name) {
  if (!host || typeof host !== 'object') return undefined
  // 同 src/lib/host-api.js 的 resolveService：真 cordis Context 读未声明服务名会抛，
  // 探测必须接住，否则一条缺失的服务会把整个插件挡在装配之外。
  let direct
  try {
    direct = host[name]
  } catch {
    direct = undefined
  }
  if (direct && typeof direct === 'object') return direct
  if (typeof host.get === 'function') {
    let viaGet
    try {
      viaGet = host.get(name)
    } catch {
      viaGet = undefined
    }
    return viaGet
  }
  return undefined
}

/**
 * 把一次执行结果翻成交给界面的一段人话。
 *
 * @param {object} definition
 * @param {object} result
 * @returns {string}
 */
function formatResult(definition, result) {
  const head = result && result.chain
    ? `${definition.id} → 走 ${result.chain} 链，加载 skill「${result.skill}」`
    : `${definition.id} 执行完成`
  return `${head}\n${JSON.stringify(result, null, 2)}`
}

/**
 * @param {object} result
 * @returns {string}
 */
function formatFailure(result) {
  const lines = [`${result.code}: ${result.message}`]

  const nextStep = result.nextStep
  if (nextStep && typeof nextStep === 'object') {
    lines.push('下一步：')
    if (nextStep.install) lines.push(`  装哪个：${nextStep.install}`)
    if (nextStep.where) lines.push(`  点哪里：${nextStep.where}`)
    if (nextStep.back) lines.push(`  装完怎么回来：${nextStep.back}`)
  }

  if (Array.isArray(result.fields) && result.fields.length > 0) {
    lines.push('字段问题：')
    for (const field of result.fields) lines.push(`  ${field.path}: ${field.problem}`)
  }

  if (Array.isArray(result.findings) && result.findings.length > 0) {
    lines.push('findings：')
    for (const finding of result.findings) {
      lines.push(`  [${finding.severity}] ${finding.id} ${finding.problem} → ${finding.requiredFix}`)
    }
  }

  if (result.draft && Array.isArray(result.draft.willChange)) {
    lines.push('草稿（还没执行）：')
    lines.push(`  会改：${result.draft.willChange.join('；')}`)
    if (Array.isArray(result.draft.steps)) {
      for (const [index, step] of result.draft.steps.entries()) lines.push(`  ${index + 1}. ${step}`)
    }
  }

  if (Array.isArray(result.supported) && result.supported.length > 0) {
    lines.push(`支持的链：${result.supported.join(' / ')}`)
  }

  // 缺宿主时的三段式：有桥给的 hintText 就用它，没有就用 host 层的 formatHostMissing 兜底。
  // 三段缺一段的提示不合格，所以这里只认「装哪个 / 点哪里 / 装完怎么回来」齐全的那一种。
  if (typeof result.hintText === 'string' && result.hintText.trim() !== '') {
    lines.push(result.hintText)
  } else if (result.nextStep && (result.nextStep.install || result.nextStep.where || result.nextStep.back)) {
    lines.push(formatHostMissing(result.nextStep))
  }

  if (result.fallback === FALLBACK_PRODUCE_ONLY) {
    lines.push('降级：只产任务书，你自己复制过去；装好宿主后回到原会话重发同一句即可。')
  }

  // 即使这条错误没带 nextStep，也一定给一句「怎么办」。
  const guidance = guidanceFor(result.code)
  if (guidance && !result.nextStep) lines.push(`怎么办：${guidance}`)

  return lines.join('\n')
}

/**
 * 注册斜杠命令。
 *
 * @param {object} host
 * @param {{ defs: object[], runtime: object }} deps
 * @returns {{ ok: true, dispose: () => void } | { ok: false, code: string, message: string }}
 */
export function registerCommandDefinitions(host, deps) {
  const service = serviceOf(host, 'commands')
  if (!service || typeof service.register !== 'function') {
    return fail(CODES.HOST_API_MISSING, '宿主没提供 commands 服务，斜杠命令注册不了。', {
      missing: ['commands.register'],
      inspectHint:
        'cordis_inspect_query({ platform: "host", provider: "Service", method: "listService", input: { service: "commands" } })',
    })
  }

  const disposers = []

  for (const definition of deps.defs) {
    const dispose = service.register({
      name: definition.name,
      description: definition.summary,
      input: { hint: definition.usage },
      recordInput: true,
      handler: async (invocation) => {
        try {
          const result = await definition.handler(deps.runtime, invocation)
          if (isFail(result)) return { kind: 'error', text: formatFailure(result) }
          return { kind: 'success', text: formatResult(definition, result) }
        } catch (error) {
          const logger = deps.runtime && deps.runtime.logger
          if (logger && typeof logger.error === 'function') {
            logger.error(`命令 ${definition.id} 执行失败：${error instanceof Error ? error.message : String(error)}`, {
              stack: error instanceof Error ? error.stack : undefined,
            })
          }
          return {
            kind: 'error',
            text: `[dsh-butler] 执行失败：${error instanceof Error ? error.message : String(error)}`,
          }
        }
      },
    })
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  return {
    ok: true,
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // 卸载期的二次失败不掩盖第一次的失败
        }
      }
    },
  }
}

/**
 * 注册工具（模型可见层）。
 *
 * @param {object} host
 * @param {object[]} tools
 * @returns {{ ok: true, dispose: () => void } | { ok: false, code: string, message: string }}
 */
export function registerToolDefinitions(host, tools) {
  const service = serviceOf(host, 'tools')
  if (!service || typeof service.register !== 'function') {
    return fail(CODES.HOST_API_MISSING, '宿主没提供 tools 服务，工具注册不了。', {
      missing: ['tools.register'],
      inspectHint:
        'cordis_inspect_query({ platform: "host", provider: "Service", method: "listService", input: { service: "tools" } })',
    })
  }

  const disposers = []
  for (const tool of tools) {
    const dispose = service.register(tool)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  return {
    ok: true,
    dispose: () => {
      // 回收工具注册句柄：某个句柄重复 dispose 会抛，但其余句柄仍需继续回收，
      // 而向界面报「工具卸载失败」对用户没有可执行动作。统一走 disposeAll（带 label 的 debug）。
      // 注意：registerToolDefinitions(host, tools) 没有 deps 参数，这里不能引用 deps.*，
      // 否则 dispose 时抛 ReferenceError，工具句柄一个都回收不掉（曾把两套 suite 打红）。
      disposeAll(disposers, undefined, 'dispose:tools')
    },
  }
}
