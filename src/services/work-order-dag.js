/**
 * 工单依赖图 —— 编排层的**适配器**，不是第二套图算法。
 *
 * 这个文件只补 `src/orchestrator.js` 够不着的那一层：
 *
 *   1. `toGraph(orders, deps)`：把 `store.list()` 的工单投影 + 派活侧的依赖声明，
 *      组合成 orchestrator 认识的 `{ tasks: [...] }`。组合完立刻交给
 *      `validateGraph()` 判 id 唯一 / 依赖存在 / 无环 —— 判定权不在这里。
 *   2. `readyTasks()` 只认 doneIds，不认 failed。把「前置失败 ⇒ 下游永久阻塞」
 *      这条语义补在**本文件**，因为 orchestrator 不许改（它在生产路径上，
 *      team-service.js:13/646/895 三处调用，tests/suite-team.mjs:133-138 有断言）。
 *   3. ready 自身状态收窄：只有 draft / confirmed 能派。`reported` 即便前置全兑现
 *      也不派 —— 已经做完了，再派就是重复派。
 *
 * 三条边界，写在这里免得后来人再问一遍：
 *
 *   - **不新建图算法**：拓扑序、环检测、就绪判定都是 `src/orchestrator.js` 的。
 *     本文件唯一的图走查是「回溯某节点全部上游」，用来找 failed 系前置，不是拓扑排序。
 *   - **依赖声明不进工单文件**：`WORK_ORDER_FIELDS` 是 16 字段封闭集，
 *     `SCHEMA_VERSION` 锁在 1；往单子里加 `dependsOn` 只有两条路 —— 升版本后
 *     盘上所有旧单 `SCHEMA_TOO_NEW` 全拒读，或不升版本被 `create()` 静默丢键
 *     （work-order-store.js:322-326 只挑 `WORK_ORDER_FIELDS` 里的键）。
 *     后者是「你以为有图，其实没有」。所以依赖留在派活侧，本文件只读单、不写单。
 *   - **不加状态**：`src/core/state-machine.js` 的 11 态是唯一真源。本文件不产生
 *     任何 status，只回答「现在谁可以派」。
 */

import { CODES, fail } from '../lib/errors.js'
import { defaults as CONFIG_DEFAULTS } from '../config.js'
import { readyTasks, validateGraph } from '../orchestrator.js'

/**
 * 前置「已兑现」的状态：只有 `closed`。
 * `reported` 不算 —— 报回不等于用户认了（`reported -> closed` 只归 user / auto-archive，
 * 见 state-machine.js:72）。提前当下游可派，等于替用户签字。
 */
export const DONE_STATUSES = Object.freeze(['closed'])

/** 允许被派活的本单状态。`reported` 及之后的都不派。 */
export const READY_SELF_STATUSES = Object.freeze(['draft', 'confirmed'])

/**
 * 前置落到这些状态，下游**永久**阻塞：它们都只能 → closed / cancelled，
 * 没有任何自动回路（state-machine.js:29-34）。等下去是死等。
 */
export const PERMANENT_BLOCK_STATUSES = Object.freeze(['failed', 'cancelled', 'expired', 'abandoned'])

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 工单投影 + 依赖声明 → orchestrator 的图形状。
 *
 * **纯函数**：不读盘、不取当前时间、不改入参；同一份入参连跑两次结果逐字相同。
 *
 * @param {Array<{ id?: string, status?: string, goal?: string }>} orders `store.list()` 的 `workOrders` 投影
 * @param {Record<string, string[]>} [deps] 派活侧依赖声明：`{ 工单id: [前置工单id…] }`
 * @returns {{ ok: true, graph: { tasks: object[] } }
 *   | { ok: false, code: string, message: string } & Record<string, unknown>}
 */
export function toGraph(orders, deps = {}) {
  if (!Array.isArray(orders)) {
    return fail(CODES.TASK_CONTRACT_INVALID, 'orders 必须是 store.list() 给出的数组。', {
      fields: [{ path: 'orders', problem: '必须是数组' }],
    })
  }
  if (!isPlainObject(deps)) {
    return fail(CODES.TASK_CONTRACT_INVALID, 'deps 必须是「工单id → 前置id数组」的对象。', {
      fields: [{ path: 'deps', problem: '必须是对象，不接受边列表等其他形状' }],
    })
  }

  // 按 id 排序再建图：store.list() 按 created_at 排，这里换 id 序，
  // 保证「同一批单不管以什么顺序读回来，图逐字相同」。
  const sorted = [...orders].sort((left, right) => {
    const a = String(left?.id ?? '')
    const b = String(right?.id ?? '')
    if (a === b) return 0
    return a < b ? -1 : 1
  })

  const known = new Set(sorted.map((order) => String(order?.id ?? '')))

  // 声明了依赖、但快照里没有这张单 —— 说明调用方拿的是子集，或者声明已过期。
  // 静默丢掉这条声明会造成「看板按 A 显示、派活按 B 执行」，所以这里必须响。
  const orphan = Object.keys(deps).filter((id) => !known.has(id)).sort()
  if (orphan.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '依赖声明里有工单不在本次快照里。', {
      fields: orphan.map((id) => ({ path: `${id}.dependsOn`, problem: '这张单不在 orders 里（快照不全或声明已过期）' })),
      orphanDeclarations: orphan,
      hint: '把完整的 store.list() 快照传进来；确实已删的单，把它的依赖声明一起删掉。',
    })
  }

  const tasks = sorted.map((order) => {
    const id = String(order?.id ?? '')
    const declared = deps[id]
    return {
      id,
      status: typeof order?.status === 'string' ? order.status : '',
      goal: typeof order?.goal === 'string' ? order.goal : '',
      dependsOn: Array.isArray(declared) ? declared.map(String) : [],
    }
  })

  const graph = { tasks }
  const validated = validateGraph(graph)
  if (!validated.ok) return validated

  return { ok: true, graph }
}

/**
 * 深度图：每个节点的「最长前置链长度」（叶子 = 1）。
 *
 * 为什么算这个：`orders.dag.maxDepth` 要求构建阶段就拒，不能等跑起来才发现链条太深。
 * 图已经过 `validateGraph`，可以确定无环，所以这里不需要再次判环；
 * `visiting` 只是防御性护栏（真出现回边就返回 null，由调用方报错，不死循环）。
 *
 * **导出**是为了让 fanout 也走同一份：两条派活路径（planDispatch / fanout）
 * 若各自校验一次深度，就会出现「批量派活放行了单张派活会拒的链」——
 * 那种不一致只在链条恰好跨过上限时暴露，而那时用户已经派出去了。
 *
 * @param {object[]} tasks
 * @returns {Map<string, number> | null}
 */
export function depthMap(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const memo = new Map()
  const visiting = new Set()

  const depthOf = (id) => {
    if (memo.has(id)) return memo.get(id)
    if (visiting.has(id)) return null
    visiting.add(id)
    let deepest = 0
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      const upstream = depthOf(dependency)
      if (upstream === null) return null
      if (upstream > deepest) deepest = upstream
    }
    visiting.delete(id)
    const depth = deepest + 1
    memo.set(id, depth)
    return depth
  }

  for (const task of tasks) {
    if (depthOf(task.id) === null) return null
  }
  return memo
}

/**
 * 深度上限校验：**唯一的实现**。`planDispatch` 与 `fanout` 都走这一份。
 *
 * 为什么必须抽出来（t35 finding）：原先只有 `planDispatch` 判深度，
 * `fanout` 自己拼 `toGraph + validateGraph` 就派活了 —— 于是同一条 4 层链，
 * 用 `planDispatch` 会因 `maxDepth=3` 被拒，用 `fanout` 却能派出去。
 * 这不是「少一个检查」，是**两条路给出相反结论**，而用户只看得到 fanout 那条。
 *
 * 调用时机：必须在 `validateGraph` 之后（深度图假定无环，有环时它返回 null）。
 * 前置条件：`tasks` 已通过 `validateGraph`。真遇到回边说明两份口径不一致，属 bug，要响。
 *
 * @param {object[]} tasks 已通过 validateGraph 的 tasks
 * @param {number} [maxDepth] 省略则取 `orders.dag.maxDepth`
 * @returns {{ ok: true, depths: Map<string, number> }
 *   | { ok: false, code: string, message: string } & Record<string, unknown>}
 */
export function assertDepth(tasks, maxDepth) {
  const limit = Number.isInteger(maxDepth) && maxDepth > 0 ? maxDepth : CONFIG_DEFAULTS.orders.dag.maxDepth
  const depths = depthMap(tasks)
  if (depths === null) {
    return fail(CODES.DEPENDENCY_CYCLE, '深度图里出现回边，与 validateGraph 的结论冲突。', {
      fields: [{ path: 'graph', problem: 'validateGraph 判无环，深度图却走回边' }],
    })
  }

  const tooDeep = [...depths.entries()]
    .filter(([, depth]) => depth > limit)
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
  if (tooDeep.length === 0) return { ok: true, depths }

  return fail(
    CODES.TASK_CONTRACT_INVALID,
    `${tooDeep.length} 张单的前置链超过 orders.dag.maxDepth=${limit}。`,
    {
      fields: tooDeep.map(([id, depth]) => ({
        path: `${id}.dependsOn`,
        problem: `前置链 ${depth} 层，上限 ${limit}`,
      })),
      maxDepth: limit,
      deepest: tooDeep.map(([id, depth]) => ({ id, depth })),
      hint: `把 orders.dag.maxDepth 调大（上限 32），或拆掉一条依赖让链变短。`,
    },
  )
}

/**
 * 某节点的全部上游（传递闭包），不含自身。
 * 这是一个回溯，不是排序：只回答「谁在它前面」，不回答「谁先谁后」。
 *
 * @param {string} id
 * @param {Map<string, object>} byId
 * @returns {string[]} 上游 id，按 id 排序
 */
function upstreamOf(id, byId) {
  const seen = new Set()
  const stack = [...(byId.get(id)?.dependsOn ?? [])]
  while (stack.length > 0) {
    const current = stack.pop()
    if (seen.has(current)) continue
    seen.add(current)
    for (const dependency of byId.get(current)?.dependsOn ?? []) {
      if (!seen.has(dependency)) stack.push(dependency)
    }
  }
  seen.delete(id)
  return [...seen].sort()
}

/**
 * 派活计划：算出「现在谁可以派、谁被挡着、谁永远派不了」。
 *
 * 调用方拿到结果后，对 `ready` 里每张单各调一次
 * `store.advance(id, 'dispatched', 'butler')` —— 那是 `butler` 唯一能推的边
 * （state-machine.js:68）。本文件不碰 store。
 *
 * @param {Array<object>} orders `store.list()` 的 `workOrders` 投影
 * @param {Record<string, string[]>} [deps] 派活侧依赖声明
 * @param {{ maxDepth?: number, enabled?: boolean }} [options]
 * @returns {object}
 */
export function planDispatch(orders, deps = {}, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth > 0
    ? options.maxDepth
    : CONFIG_DEFAULTS.orders.dag.maxDepth
  const enabled = options.enabled !== false

  const built = toGraph(orders, deps)
  if (!built.ok) return built

  const { graph } = built
  const byId = new Map(graph.tasks.map((task) => [task.id, task]))

  // 深度上限：构建阶段就拒。走 assertDepth —— 与 fanout 是同一份实现，
  // 不在这里内联一遍（内联就是第二份真源，两条路会给出相反结论）。
  //
  // 依赖图关掉（enabled:false）时不判深度：那是「不看依赖」的模式，
  // 链条多深都不该拦住派活。此时仍需要 depths 来定拓扑序，所以照算不判。
  const depthChecked = assertDepth(graph.tasks, maxDepth)
  if (depthChecked.ok !== true) {
    if (enabled) return depthChecked
    // 关掉深度上限但图里有回边（理论上 validateGraph 已拦）：仍要响。
    if (depthChecked.code === CODES.DEPENDENCY_CYCLE) return depthChecked
  }
  const depths = depthChecked.ok === true
    ? depthChecked.depths
    : depthMap(graph.tasks) ?? new Map(graph.tasks.map((task) => [task.id, 1]))

  // 拓扑序：按深度分层，层内按 id。层数来自上面那张深度图（maxDepth 本来就要算），
  // 不是另写一遍 Kahn / DFS —— 环检测在 orchestrator 的 findCycle 里，只此一份。
  const order = [...graph.tasks]
    .sort((left, right) => {
      const delta = depths.get(left.id) - depths.get(right.id)
      if (delta !== 0) return delta
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
    })
    .map((task) => task.id)

  const doneIds = graph.tasks
    .filter((task) => DONE_STATUSES.includes(task.status))
    .map((task) => task.id)

  // 依赖图关掉时回到「平铺」的老行为：只按本单状态筛，不看依赖。
  // 这是配置语义，不是静默降级 —— 结果里 enabled:false 明写出来。
  if (!enabled) {
    const flat = graph.tasks
      .filter((task) => READY_SELF_STATUSES.includes(task.status))
      .map((task) => ({ ...task }))
    return {
      ok: true,
      enabled: false,
      graph,
      order,
      done: doneIds,
      ready: flat,
      blocked: [],
      blockedPermanently: [],
      blockedRecoverable: [],
      skippedByStatus: [],
      note: 'orders.dag.enabled=false：依赖不参与判定，只按本单状态筛。',
    }
  }

  const judged = readyTasks(graph, doneIds)
  if (!judged.ok) return judged

  // 收窄 ready 的本单状态。readyTasks 只判前置，不看本单状态 ——
  // `reported`、`closed` 的单前置全兑现时它也会放进 ready，必须在这里筛掉。
  const ready = []
  const skippedByStatus = []
  for (const task of judged.ready) {
    if (READY_SELF_STATUSES.includes(task.status)) ready.push({ ...task })
    else {
      skippedByStatus.push({
        id: task.id,
        status: task.status,
        reason: `前置已兑现，但本单已是「${task.status}」，再派就是重复派`,
      })
    }
  }

  // 前置落到 failed 系 → 永久阻塞。orchestrator 不认这个语义（它只认 doneIds），
  // 扩展留在这里；`blockedBy` 给的是**根因**（真正失败的那几张），不是中间那张挡路的单。
  const blockedPermanently = []
  const blockedRecoverable = []
  for (const id of judged.blocked) {
    const reasons = upstreamOf(id, byId)
      .map((upstream) => byId.get(upstream))
      .filter((upstream) => PERMANENT_BLOCK_STATUSES.includes(upstream?.status))
      .map((upstream) => ({ id: upstream.id, status: upstream.status }))
    if (reasons.length > 0) blockedPermanently.push({ id, blockedBy: reasons.map((item) => item.id), reasons })
    else blockedRecoverable.push(id)
  }
  blockedPermanently.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  blockedRecoverable.sort()

  return {
    ok: true,
    enabled: true,
    graph,
    order,
    done: doneIds,
    ready,
    blocked: [...judged.blocked],
    blockedPermanently,
    blockedRecoverable,
    skippedByStatus,
  }
}

/**
 * 给报告用的一句话：这批单现在能不能派，卡在哪。
 * 只读 planDispatch 的结果，不重新算任何东西。
 *
 * @param {object} plan
 * @returns {string}
 */
export function describePlan(plan) {
  if (!plan || plan.ok !== true) return '派活计划算不出来。'
  if (plan.enabled === false) return `依赖图未启用：${plan.ready.length} 张单按状态可派。`
  const parts = [`可派 ${plan.ready.length} 张`]
  if (plan.blockedPermanently.length > 0) {
    const detail = plan.blockedPermanently
      .map((item) => `${item.id} 被 ${item.blockedBy.join('、')} 挡死`)
      .join('；')
    parts.push(`永久阻塞 ${plan.blockedPermanently.length} 张（${detail}）`)
  }
  if (plan.blockedRecoverable.length > 0) parts.push(`等前置 ${plan.blockedRecoverable.length} 张`)
  if (plan.skippedByStatus.length > 0) parts.push(`已做过 ${plan.skippedByStatus.length} 张`)
  return parts.join('，')
}
