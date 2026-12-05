/**
 * 宿主 API 薄适配层 —— 本插件唯一允许猜/碰宿主的地方。
 * webServer（t2 新增，取证来源 `@deepseek-ai/dsh-host-webserver/lib/types/index.d.ts`
 *   webServer 是**可选**依赖，命令行 / 测试夹具里没有它，插件其余部分必须照常装配。
 */

import { CODES, fail } from './errors.js'

const INSPECT_HINT = 'cordis_inspect_query({ platform: "host", provider: "Service", method: "listService", input: { service: "commands" | "tools" | "agentTeams" } })'

/**
 * 取一个宿主服务：先看 host[name]，再退回 host.get(name)。
 * @param {object} host
 * @param {string} name
 * @returns {object | undefined}
 */
export function resolveService(host, name) {
  if (!host || (typeof host !== 'object' && typeof host !== 'function')) return undefined
  // 真 cordis 4.0.4 的 Context 是 Proxy：读一个**没在 inject 里声明**的服务名不是返回
  // undefined，而是抛 `cannot get property "<name>" without inject`（ReflectService.handler
  // 的 get 陷阱，lib/index.js:676）。这里必须接住——能力探测的本意是「有就用、没有就跳过」，
  // 不能因为探测本身把装配打挂。webServer 是可选依赖，正走这条路。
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
    if (viaGet && typeof viaGet === 'object') return viaGet
  }
  return undefined
}

/**
 * 宿主 webServer 的能力声明（t2 客户端桥用）。
 * @type {{ service: string, optional: true, methods: string[], route: object, duplicateError: string }}
 */
export const WEBSERVER_CAPABILITY = Object.freeze({
  service: 'webServer',
  optional: true,
  methods: ['register'],
  route: Object.freeze({
    kind: 'exact | prefix',
    path: '绝对路径，无尾斜杠',
    handler: 'async (req, res) => void —— 自己拥有整个响应生命周期，可以一直不结束（SSE）',
    returns: '() => void —— 摘除这条路由的 disposer',
  }),
  duplicateError: '重复的 (kind, path) 抛错，code WEB_DUPLICATE_ROUTE / message 含 "already registered"，应捕获后复用',
})

/**
 * 取宿主 webServer（能力探测，不作为装配前置条件）。
 * 找不到 / 形状不对时返回 undefined —— 调用方据此跳过桥的注册，
 * 而不是让整个插件因为「这台机器上没有 web 宿主」装不上。
 * @param {object} host
 * @returns {{ register: (route: object) => () => void } | undefined}
 */
export function resolveWebServer(host) {
  const service = resolveService(host, 'webServer')
  if (!service || typeof service.register !== 'function') return undefined
  return service
}

/**
 * 一次取齐注册面。缺任何一项都返回结构化错误，调用方据此写 DECISIONS.md 并抛出。
 * @param {object} host
 * @returns {{ ok: true, commands: object, tools: object, agentTeams: object | undefined }
 *          | { ok: false, code: string, message: string, missing: string[], inspectHint: string }}
 */
export function resolveHostApi(host) {
  const commands = resolveService(host, 'commands')
  const tools = resolveService(host, 'tools')
  const agentTeams = resolveService(host, 'agentTeams')

  const missing = []
  if (!commands || typeof commands.register !== 'function') missing.push('commands.register')
  if (!tools || typeof tools.register !== 'function') missing.push('tools.register')
  if (missing.length > 0) {
    return fail(CODES.HOST_API_MISSING, `宿主缺少注册能力：${missing.join('、')}`, { missing, inspectHint: INSPECT_HINT })
  }

  return { ok: true, commands, tools, agentTeams }
}

/**
 * 把结构化失败翻成给人读的多行文本（命令返回给界面用）。
 * @param {object} result
 * @returns {string}
 */
export function formatFailure(result) {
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

  if (Array.isArray(result.conflicts) && result.conflicts.length > 0) {
    lines.push('写面冲突：')
    for (const conflict of result.conflicts) {
      lines.push(`  ${conflict.a} 与 ${conflict.b} 的前缀重叠：${conflict.overlap}`)
    }
  }

  if (Array.isArray(result.supported) && result.supported.length > 0) {
    lines.push(`支持的取值：${result.supported.join(' / ')}`)
  }

  return lines.join('\n')
}

/**
 * 宿主事件目录：能查到就返回事件名集合，查不到返回 null（表示「不可判定」，不是「不存在」）。
 * @param {object} host
 * @returns {Set<string> | null}
 */
export function hostEventCatalog(host) {
  if (!host || typeof host !== 'object') return null
  const candidates = [host.events, typeof host.get === 'function' ? host.get('events') : undefined]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    if (typeof candidate.has === 'function') {
      return { has: (name) => candidate.has(name) === true, size: -1 }
    }
    if (typeof candidate.names === 'function') {
      const names = candidate.names()
      if (Array.isArray(names)) return new Set(names.map(String))
    }
    if (Array.isArray(candidate)) return new Set(candidate.map(String))
  }
  return null
}

/**
 * 成对回收的事件订阅。
 *   1. 没 `ctx.effect` → E_HOST_API_MISSING（无法成对回收）
 *   2. 没 `ctx.on` → E_HOST_API_MISSING（根本订不上，不再静默 skip）
 *   3. 给了 `options.knownEvents`（或宿主能报出事件目录）而这个名字不在其中 →
 * @param {object} host
 * @param {string} event
 * @param {Function} listener
 * @param {object} logger
 * @param {{ knownEvents?: string[] | (() => string[]) }} [options]
 * @returns {{ ok: true, dispose: () => void } | { ok: false, code: string, message: string }}
 */
export function subscribe(host, event, listener, logger, options = {}) {
  if (!host || typeof host.effect !== 'function') {
    return fail(CODES.HOST_API_MISSING, '宿主没提供 ctx.effect，订阅无法成对回收。', {
      missing: ['ctx.effect'],
      inspectHint: INSPECT_HINT,
    })
  }

  const name = String(event ?? '').trim()
  if (name === '') {
    return fail(CODES.HOST_API_MISSING, '订阅事件名为空，订不上。', { missing: ['event'], inspectHint: INSPECT_HINT })
  }

  const catalog = resolveKnownEvents(options.knownEvents) ?? hostEventCatalog(host)
  if (catalog !== null && !catalog.has(name)) {
    const sample = catalog instanceof Set ? [...catalog].slice(0, 8) : []
    return fail(CODES.HOST_API_MISSING, `宿主事件目录里没有「${name}」，订了也不会触发。`, {
      missing: [`event:${name}`],
      knownEvents: sample,
      inspectHint: INSPECT_HINT,
      nextStep: {
        install: '改用宿主真实事件（本插件已知可用：subagent/end、agent/turn-stopping、session/event）',
        where: 'cordis_inspect_query({ platform:"host", provider:"Event", method:"listEvents" })',
        back: '改对事件名后重新装配；本插件每次装配都重新探测，不用重启 DSH',
      },
    })
  }

  if (typeof host.on !== 'function') {
    return fail(CODES.HOST_API_MISSING, `宿主没有 ctx.on，事件「${name}」订不上。`, {
      missing: ['ctx.on'],
      inspectHint: INSPECT_HINT,
    })
  }

  const dispose = host.effect(() => {
    const off = host.on(name, listener)
    return () => {
      if (typeof off === 'function') off()
    }
  })

  return {
    ok: true,
    event: name,
    dispose: () => {
      if (typeof dispose === 'function') dispose()
    },
  }
}

/**
 * 把 `knownEvents` 归一成一个可 `has()` 的集合；没给返回 null。
 * @param {string[] | (() => string[]) | undefined} knownEvents
 * @returns {Set<string> | null}
 */
function resolveKnownEvents(knownEvents) {
  const value = typeof knownEvents === 'function' ? knownEvents() : knownEvents
  if (!Array.isArray(value)) return null
  return new Set(value.map(String))
}

/**
 * 取 AgentTeams 派活接口。派活前每次都要现取，不缓存（任务书 §十）。
 * @param {object} host
 * @returns {{ ok: true, service: object } | { ok: false, code: string, message: string, nextStep?: object }}
 */
export function agentTeamsApi(host) {
  const service = resolveService(host, 'agentTeams')
  if (!service || typeof service.createTask !== 'function') {
    return fail(CODES.HOST_API_MISSING, '宿主没提供 AgentTeams 的 createTask，任务派不出去。', {
      missing: ['agentTeams.createTask'],
      inspectHint: INSPECT_HINT,
      nextStep: {
        install: '确认 profile 里启用 agent-teams 插件（提供 ctx.agentTeams）',
        where: 'DSH 插件列表 → 本地插件 → agent-teams → 启用',
        back: '启用后重发同一句请求，本插件每次派活前都会重新探测',
      },
    })
  }
  return { ok: true, service }
}

/**
 * 把一个服务挂到宿主上下文上（dev-hub 侧靠 ctx.get('pluginTeam') 取它）。
 * @param {object} host
 * @param {string} name
 * @param {object} service
 * @returns {{ ok: true, dispose: () => void } | { ok: false, code: string, message: string, missing: string[] }}
 */
export function provideService(host, name, service) {
  if (!host || typeof host !== 'object') {
    return fail(CODES.HOST_API_MISSING, '宿主上下文不可用，服务挂不上去。', {
      missing: ['ctx'],
      inspectHint: INSPECT_HINT,
    })
  }

  const disposers = []

  try {
    if (typeof host.provide === 'function') {
      // QF-2：provide 的返回值要接住。有些实现返回 disposer，有些什么都不返回；
      // 不接住就会出现「dispose 之后服务还挂在宿主上」。
      const off = host.provide(name, service)
      if (typeof off === 'function') {
        disposers.push(() => off())
      } else {
        disposers.push(() => {
          try {
            if (typeof host.unprovide === 'function') host.unprovide(name)
            else if (host[name] === service) delete host[name]
          } catch {
            // 撤销失败不掩盖主流程
          }
        })
      }
    } else if (typeof host.set === 'function') {
      host.set(name, service)
      disposers.push(() => {
        if (typeof host.set === 'function') host.set(name, undefined)
      })
    } else {
      host[name] = service
      disposers.push(() => {
        delete host[name]
      })
    }
  } catch (error) {
    return fail(CODES.HOST_API_MISSING, `服务 ${name} 挂载失败：${error instanceof Error ? error.message : String(error)}`, {
      missing: ['ctx.set / ctx.provide'],
      inspectHint: INSPECT_HINT,
    })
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
