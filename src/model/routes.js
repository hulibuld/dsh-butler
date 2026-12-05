/**
 * 按角色绑模型路由 —— role → provider / model / reasoningEffort。
 * 为什么单独一层：`core/settings.js` 的 `defaultModel` 是「一个人给全家定一个模型」，
 * 那是单 Agent 时代的形状。团队一多，写代码的与审代码的用同一个模型，要么贵、要么不够。
 * 这个文件只回答一件事：这一次派活，按角色该用哪家哪档；主 Agent 不受它影响。
 * 三条不许破的约束：
 *   1. **空串 = 继承宿主**。任何一格留空就原样交给宿主，这里不猜默认值。
 *      猜默认的后果是：用户没选，插件替他选了一家，账单上找不到是谁定的。
 *   2. **不许写死任何 provider 字符串**。本文件里出现的 provider 只可能来自配置。
 *      （测试会扫源码，出现具体厂商名当字面量即红 —— 连注释里举例也不行，
 *        因为扫描不做语法分析，注释与代码在它眼里一样。）
 *   3. **provider id 写错会静默落回默认路由**。这是宿主行为，不是本文件的 bug，
 *      但必须能被看见 —— 所以 resolveRoute 会返回 `looksInherited` 与一条提示，
 *      让调用方能判断「这条路是用户选的，还是写错了名字之后落回来的」。
 * 与 policy.js 的关系：policy 按「任务类型 × 写面大小」选一行，那是任务维度；
 * 本文件按「谁在干」选一行，那是人的维度。两者正交，调用方先问 policy 再问本文件。
 */

/** 一个角色槽的三格。顺序固定，界面与报错都按它排。 */
export const ROUTE_FIELDS = Object.freeze(['provider', 'model', 'reasoningEffort'])

/** 与 launcher.js 的 EFFORT_TO_HOST 同口径；这里单独列出来是为了让本文件不依赖 launcher。 */
const KNOWN_EFFORTS = Object.freeze(['', 'low', 'medium', 'high', 'max', 'inherited'])

/**
 * 空路由：三格全空 = 完全继承宿主。
 * @returns {{ provider: string, model: string, reasoningEffort: string }}
 */
export function emptyRoute() {
  return { provider: '', model: '', reasoningEffort: '' }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 归一路由：只收三格、只收字符串、trim 掉空白，其余键一律丢。
 * 为什么要丢未知键而不保留：这张表会被写回设置文件，留着一个没人读的键，
 * 用户会以为它生效了。丢掉之后下一次读出来就看不见它，反而不会误导。
 * @param {unknown} raw
 * @returns {{ provider: string, model: string, reasoningEffort: string }}
 */
export function normalizeRoute(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const effort = text(source.reasoningEffort).toLowerCase()
  return {
    provider: text(source.provider),
    model: text(source.model),
    // 不认识的档位名不保留：留着会在派活时被静默丢弃，不如在这里就丢，读回来能看出来。
    reasoningEffort: KNOWN_EFFORTS.includes(effort) ? effort : '',
  }
}

/**
 * 归一整张路由表。
 * 形状：`{ roles: { <roleId>: route }, unattended?: boolean }`。
 * 不校验 roleId 是否在册 —— 那是 org 层的事，本文件只负责形状。
 * 在册校验放在 resolveRoute 里做（那里才知道该找谁），这样「配了一个未来才有的岗位」
 * 不会让整张表读不出来。
 * @param {unknown} raw
 * @returns {{ roles: Record<string, object>, unattended: boolean }}
 */
export function normalizeRoutes(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const rolesRaw = source.roles !== null && typeof source.roles === 'object' ? source.roles : {}
  const roles = {}
  for (const key of Object.keys(rolesRaw)) {
    const id = text(key)
    if (id === '') continue
    roles[id] = normalizeRoute(rolesRaw[key])
  }
  return { roles, unattended: source.unattended === true }
}

/**
 * 一条路由是不是「实际上等于继承」。
 * 判据：三格全空。只看 provider 是不够的 —— 只填了 provider 不填 model 时，
 * 宿主拿不到完整的一对，同样会落回默认。
 * @param {object} route
 * @returns {boolean}
 */
export function isInheritedRoute(route) {
  const r = normalizeRoute(route)
  return r.provider === '' && r.model === ''
}

/**
 * 一条路由够不够「完整可用」。
 * 宿主的 agentOptions 要求 provider 与 model 成对出现。只填一半不是「部分生效」，
 * 是「整条落回默认」——这正是要写进文档的那个坑。
 * @param {object} route
 * @returns {{ complete: boolean, missing: string[] }}
 */
export function routeCompleteness(route) {
  const r = normalizeRoute(route)
  const missing = []
  if (r.provider === '') missing.push('provider')
  if (r.model === '') missing.push('model')
  return { complete: missing.length === 0, missing }
}

/**
 * 解析某个角色这一次该用哪条路由。
 * 优先级（写死在这里，别处不再判）：
 *   ① roles[role] 三格齐全        → 用它
 *   ② roles[role] 只填了一半      → **不拼**，落回继承，并在提示里说明缺哪格
 *   ③ roles[role] 不存在或全空    → 继承
 *   ④ 传入 fallback（通常是 defaultModel）→ 在上面的「继承」分支里用它
 * 关于 ② 为什么不「把缺的那格从 fallback 补上」：
 *   补了就等于插件替用户把两家渠道拼成一条路由。provider 与 model 是成对的，
 *   跨渠道拼出来的组合在宿主那边通常解析不到，结果同样是落回默认 ——
 *   但这次用户会以为是「我配的那家」，因为它看起来配好了。不拼，才能让缺格可见。
 * @param {string} role
 * @param {{ roles?: object, unattended?: boolean }} routes
 * @param {{ fallback?: object, roleExists?: (id: string) => boolean }} [options]
 * @returns {{
 *   ok: boolean, role: string, source: 'role'|'fallback'|'inherited',
 *   agentOptions: object, route: object, looksInherited: boolean,
 *   notice: string, missing: string[]
 * }}
 */
export function resolveRoute(role, routes, options = {}) {
  const id = text(role)
  const table = normalizeRoutes(routes)
  const fallback = normalizeRoute(options.fallback)
  const roleExists = typeof options.roleExists === 'function' ? options.roleExists : () => true

  const base = {
    ok: true,
    role: id,
    source: 'inherited',
    agentOptions: {},
    route: emptyRoute(),
    looksInherited: true,
    notice: '',
    missing: [],
  }

  if (id === '') {
    // 没给角色：不猜一个默认角色。这是调用方漏传，但也不该因此拒绝派活 ——
    // 落回 fallback / 继承，并在 notice 里说清楚。
    const viaFallback = applyFallback(fallback)
    return {
      ...base,
      source: viaFallback.source,
      agentOptions: viaFallback.agentOptions,
      route: viaFallback.route,
      looksInherited: viaFallback.looksInheritedSource,
      notice: '没有给角色，这次按全局默认路由走。',
      missing: viaFallback.missing,
    }
  }

  const known = roleExists(id)
  const configured = table.roles[id]
  if (configured === undefined) {
    const viaFallback = applyFallback(fallback)
    return {
      ...base,
      source: viaFallback.source,
      agentOptions: viaFallback.agentOptions,
      route: viaFallback.route,
      looksInherited: viaFallback.looksInheritedSource,
      notice: known
        ? `角色「${id}」没有配路由，这次按全局默认走。`
        : `角色「${id}」不在册，这次按全局默认走；如果它本该在册，先确认岗位 id。`,
      missing: viaFallback.missing,
    }
  }

  const completeness = routeCompleteness(configured)
  if (!completeness.complete) {
    // 只填一半：不拼、不猜，落回全局默认，并把缺的格子说出来。
    const viaFallback = applyFallback(fallback)
    const missingText = completeness.missing.join(' / ')
    return {
      ...base,
      source: viaFallback.source,
      agentOptions: viaFallback.agentOptions,
      route: viaFallback.route,
      looksInherited: viaFallback.looksInheritedSource,
      notice: `角色「${id}」的路由只填了一半（缺 ${missingText}），这次按全局默认走。` +
        `provider 与 model 必须成对，只填一个不会被宿主采用 —— 而结果看起来和「没配」一样。`,
      missing: completeness.missing,
    }
  }

  // 三格齐全：这是唯一真的用了角色路由的分支。
  const effort = configured.reasoningEffort
  return {
    ok: true,
    role: id,
    source: 'role',
    agentOptions: {
      provider: configured.provider,
      model: configured.model,
      ...(effort === '' ? {} : { reasoningEffort: effort }),
    },
    route: configured,
    looksInherited: false,
    notice: '',
    missing: [],
  }
}

/**
 * 落回 fallback（通常是全局 defaultModel）或纯继承。
 * @param {object} fallback
 * @returns {{ source: 'fallback'|'inherited', agentOptions: object, route: object, looksInheritedSource: boolean, missing: string[] }}
 */
function applyFallback(fallback) {
  const completeness = routeCompleteness(fallback)
  if (!completeness.complete) {
    return { source: 'inherited', agentOptions: {}, route: emptyRoute(), looksInheritedSource: true, missing: completeness.missing }
  }
  const effort = fallback.reasoningEffort
  return {
    source: 'fallback',
    agentOptions: {
      provider: fallback.provider,
      model: fallback.model,
      ...(effort === '' ? {} : { reasoningEffort: effort }),
    },
    route: fallback,
    looksInheritedSource: false,
    missing: [],
  }
}

/**
 * 这一次是不是无人值守。只认布尔 true；缺省、坏值、字符串 'true' 一律当「有人值守」。
 *
 * 为什么只认严格 true：这个开关控制的是「要不要静默拒绝」，读错一个字符串
 * 就会让整台机器在无人时把该拦的动作全放过去。宁可多问一次。
 *
 * 为什么放在这里而不是 core/settings.js：settings 只负责「存什么形状」，
 * 这个判断是调度语义，归 model/routes 这一层。放两处就会有一处漂。
 * @param {unknown} routes 归一前或归一后的路由表都行
 * @returns {boolean}
 */
export function isUnattended(routes) {
  if (routes === null || typeof routes !== 'object') return false
  // 已经归一过的（有 roles 键）直接用；没归一的再归一次。
  if (Object.prototype.hasOwnProperty.call(routes, 'roles')) return routes.unattended === true
  return normalizeRoutes(routes).unattended === true
}

/**
 * 主 Agent 与子 Agent 的路由怎么并存。
 * 判据只有一条：**主 Agent 不读角色表**。
 * 主 Agent 是「用户正在对话的那个」，它的模型由用户在界面上选（core/settings.js 的
 * defaultModel 或宿主自己的会话设置）。如果主 Agent 也按角色绑，用户会看到
 * 「我明明选了模型，它自己换了」—— 这是最难解释的一类故障。
 * @param {{ role?: string, isMain?: boolean, routes?: object, fallback?: object, roleExists?: Function }} input
 * @returns {ReturnType<typeof resolveRoute> & { isMain: boolean }}
 */
export function resolveForAgent(input = {}) {
  const isMain = input.isMain === true
  if (isMain) {
    // 主 Agent：原样返回「继承」，agentOptions 为空对象 —— 调用方不会覆盖用户的选择。
    return {
      ok: true,
      role: '',
      isMain: true,
      source: 'inherited',
      agentOptions: {},
      route: emptyRoute(),
      looksInherited: true,
      notice: '主 Agent 不按角色绑路由，沿用用户自己选的模型。',
      missing: [],
    }
  }
  return {
    ...resolveRoute(input.role, input.routes, { fallback: input.fallback, roleExists: input.roleExists }),
    isMain: false,
  }
}

/**
 * 给界面/文档用的一句话：这条路由到底落哪儿了。
 * @param {ReturnType<typeof resolveRoute>} resolved
 * @returns {string}
 */
export function describeRoute(resolved) {
  if (!resolved || typeof resolved !== 'object') return '路由：无法判定'
  if (resolved.source === 'role') {
    const effort = resolved.route.reasoningEffort === '' ? '默认档' : resolved.route.reasoningEffort
    return `路由：${resolved.role} → ${resolved.route.provider} / ${resolved.route.model}（${effort}）`
  }
  if (resolved.source === 'fallback') return `路由：${resolved.role || '（无角色）'} → 全局默认（${resolved.route.provider} / ${resolved.route.model}）`
  return `路由：${resolved.role || '（无角色）'} → 继承宿主（未指定 provider / model）`
}
