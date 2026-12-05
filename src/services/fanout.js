/**
 * 批量派活 —— 按条件挑单、逐单派、逐单报成败。
 *
 * 这个文件只补既有能力够不着的三件事：
 *
 *   ① 多维筛选：按岗位 / 标题 / 状态 / 会话挑出要派的那几张。
 *      既有的 dispatch 只会从 ready 里取前 N 张，没有任何筛选 ——
 *      想「把这 30 张单里属于运营的都派下去」只能一张张点。
 *
 *   ② 并发上限：一次最多派 maxMembers 张，其余进队列（标 queued），
 *      不是一次性全发。全发会同时把宿主的团队槽位打满，而且失败时
 *      调用方拿不到「哪些没派」的清晰账。
 *
 *   ③ 逐单报错：3 张单里第 2 张失败，返回体要同时列 succeeded 与 failed，
 *      每张带自己的 code/message。既不「一张成功就整体成功」，
 *      也不让失败那张静默消失 —— 后者是最坏的，调用方会以为全派出去了。
 *
 * **不新建任何图能力。** 依赖关系一律走 `src/orchestrator.js` 的
 * `validateGraph` / `readyTasks`：那两份实现已经被 team-service 用着、
 * 被 suite-team 覆盖着，再造一份只会出现「两套算法结论不同」，
 * 而那种 bug 的现场是「看板说能派、派出去说依赖没满足」。
 */

import { validateGraph, readyTasks } from '../orchestrator.js'
// 依赖图投影全包只有一份实现（work-order-dag.js）。
// 这里**import 再 re-export**，不是只写 `export { toGraph } from ...` ——
// 后者只建立再导出，不在本模块作用域内产生绑定，下面 `fanout()` 里就要再 import 一次。
import { assertDepth, toGraph } from './work-order-dag.js'
import { CODES } from '../lib/errors.js'

/** 四个筛选维度。顺序即文档顺序，别重排。 */
export const FILTER_DIMENSIONS = Object.freeze(['byRole', 'byTitle', 'byStatus', 'bySession'])

/** 一次能被派活的工单状态。其余状态（reported / closed / abandoned）都算「已经做过或不用做」。 */
export const DISPATCHABLE_STATUSES = Object.freeze(['draft', 'confirmed'])

/**
 * 从一张工单上取「它属于哪个岗位」。
 *
 * ── 两种读取形状，必须都认（t52）────────────────────────────────────
 *
 * 同一张单有两条读回来的路，形状**不一样**：
 *
 *   `store.get(id).workOrder`      岗位在 `meta.roleId`（整单，含 meta 层）
 *   `store.list().workOrders[i]`   `list()` 把 `meta` 就地摊平到顶层，
 *                                  所以岗位在**顶层** `roleId`，没有 `meta` 层
 *   `store.list().workOrders[i]`   而且 `list()` 只投影九个字段，
 *                                  `write_scope` **不在里面** → 退路在 list 形状下也断
 *
 * 只读 `meta.roleId` 的后果（修前实测）：`roleOfOrder(get)='staff'`、
 * `roleOfOrder(list)=''`，于是 `selectTargets(store.list().workOrders, {byRole})`
 * **恒为 0 命中**。而批量派活的入参正是 `store.list()` 的投影 ——
 * 也就是说按岗位筛选在生产路径上从来就没生效过，同时单测用手写 fixture 看不出来。
 *
 * 修法：两种形状都读，**不挑边**。不去改投影（投影有多个消费方，
 * 动它会把风险摊给所有人），也不加 schema 字段（那要升版本、迁移老单）。
 *
 * ── 关于 `write_scope[].repo` 这条退路 ────────────────────────────────
 *
 * 保留，但要知道它**只在 get 形状下有效**：`list()` 不投影 `write_scope`，
 * 所以走 list 路径时它永远是空，等于没有。它仍然值得留 —— 整单读取的场景
 * （get / 看板详情）里，没显式写 roleId 的单还能从写面推一次。
 *
 * 但**不能指望它兜住 list 路径**。这也说明「岗位的权威来源」不是工单：
 * 派活时岗位由 `buildTaskRequest` 的 `role` 参数结构化传递
 * （t20 修 H1 时定的通道，不走自由文本）。工单上的 roleId 只是**筛选用的投影**，
 * 不是权限判据 —— 权限永远看派活那一刻传的 role。
 *
 * 两处都没有就返回空串。**不猜**：猜出来的岗位会让筛选结果看着对、实际错，
 * 而用户没法从界面上看出这是猜的。
 *
 * @param {object} order 工单，`get()` 形状或 `list()` 投影形状都接受
 * @returns {string}
 */
export function roleOfOrder(order) {
  if (!order || typeof order !== 'object') return ''

  // ① get 形状：meta.roleId
  const fromMeta = order.meta && typeof order.meta.roleId === 'string' ? order.meta.roleId.trim() : ''
  if (fromMeta !== '') return fromMeta

  // ② list 形状：meta 被摊平，岗位落在顶层 roleId
  const fromTop = typeof order.roleId === 'string' ? order.roleId.trim() : ''
  if (fromTop !== '') return fromTop

  // ③ 退路：write_scope[].repo（只在 get 形状可用，见上面的说明）
  const scope = Array.isArray(order.write_scope) ? order.write_scope : []
  const first = scope.find((item) => item && typeof item.repo === 'string' && item.repo.trim() !== '')
  return first ? first.repo.trim() : ''
}

/**
 * 从一张工单上取「它属于哪个会话」。
 *
 * 与 `roleOfOrder` 同样的形状问题（t52）：`list()` 把 `meta.origin_session`
 * 摊平到顶层，所以两种形状都要认。修前只读 `meta.origin_session`，
 * 在 list 投影上同样恒为空 —— `bySession` 这一维与 `byRole` 一起失效，
 * 只是没人报过。
 *
 * @param {object} order
 * @returns {string}
 */
export function sessionOfOrder(order) {
  if (!order || typeof order !== 'object') return ''
  const fromMeta = order.meta && typeof order.meta.origin_session === 'string' ? order.meta.origin_session.trim() : ''
  if (fromMeta !== '') return fromMeta
  return typeof order.origin_session === 'string' ? order.origin_session.trim() : ''
}

/**
 * 判断一个筛选值是否「真的给了」。
 *
 * 空字符串与空数组都算没给（不过滤）。这一条是筛选语义的地基：
 * 若把空串当成「筛出 roleId 为空的单」，那么每次不带筛选的调用
 * 都会意外筛掉几乎所有单，而调用方以为自己什么都没筛。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function given(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

/**
 * 把一个维度归一成「待匹配的词集合」。
 * 支持单值字符串与数组（数组是 OR 内、AND 外 —— 见文件头的多维说明）。
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function termsOf(value) {
  if (typeof value === 'string') {
    const text = value.trim()
    return text === '' ? [] : [text]
  }
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter((item) => item !== '')
  }
  return []
}

/**
 * 多维筛选。**AND 跨维度，OR 维度内**。
 *
 * 为什么要写清 AND/OR：同时给 byRole=staff 与 byTitle='报表' 时，
 * 有人的直觉是「要么属于 staff、要么标题带报表」。那是 OR，
 * 而调用方要的是「属于 staff 且标题带报表」。两种理解都说得通，
 * 但结果差一个数量级 —— 所以这里固定成 AND，并在测试里钉一条反例。
 *
 * @param {object[]} orders
 * @param {{ byRole?: string|string[], byTitle?: string|string[], byStatus?: string|string[], bySession?: string|string[] }} [filter]
 * @returns {object[]}
 */
export function selectTargets(orders, filter = {}) {
  const list = Array.isArray(orders) ? orders.filter((item) => item && typeof item === 'object') : []
  const roleTerms = termsOf(filter.byRole)
  const titleTerms = termsOf(filter.byTitle)
  const statusTerms = termsOf(filter.byStatus)
  const sessionTerms = termsOf(filter.bySession)

  // 四个维度都没给 = 不过滤（返回全部）。这是「空即不过滤」的落点。
  if (roleTerms.length === 0 && titleTerms.length === 0 && statusTerms.length === 0 && sessionTerms.length === 0) {
    return list.slice()
  }

  return list.filter((order) => {
    if (roleTerms.length > 0) {
      const role = roleOfOrder(order)
      if (!roleTerms.includes(role)) return false
    }
    if (titleTerms.length > 0) {
      const goal = typeof order.goal === 'string' ? order.goal : ''
      if (!titleTerms.some((term) => goal.includes(term))) return false
    }
    if (statusTerms.length > 0) {
      const status = typeof order.status === 'string' ? order.status : ''
      if (!statusTerms.includes(status)) return false
    }
    if (sessionTerms.length > 0) {
      const session = sessionOfOrder(order)
      if (!sessionTerms.includes(session)) return false
    }
    return true
  })
}

/**
 * 依赖图投影：**不在这里实现，从 work-order-dag.js 取**。
 *
 * 这里原本自己写过一个 `toGraph(orders)`，读单上的 `order.blocked_by`。
 * 那是错的，而且错得很隐蔽 —— 实测 `store.list()` 的投影只有九个字段：
 *   completeness / created_at / goal / id / origin_session / rev / schema_version / status / updated_at
 * **没有 `blocked_by`。** 所以那个 `Array.isArray(order.blocked_by)` 恒为 false，
 * `dependsOn` 恒为 `[]`，产出的是一张没有边的图。
 *
 * 后果：`validateGraph` 对空边集永远判合法、`readyTasks` 把所有单都当「无前置」，
 * 于是「前置已 failed 的 B」照样被派出去。图能力确实调了，但喂进去的是空图 ——
 * 这是本仓反复出现的那一族：**调用了正确的函数，喂了错误的输入**。
 * 看代码像接上了，跑起来语义全丢，而 `suite-fanout` 54/54 全绿抓不到，
 * 因为它的用例喂的是手写的 `blocked_by` 订单，不是真实投影。
 *
 * 所以依赖声明只能从**显式入参** `deps` 来（「工单id → 前置id数组」），
 * 并且全包只有一份投影实现，就是 work-order-dag.js 那份。
 */
export { toGraph }

/**
 * 批量派活。
 *
 * 调用方的 dispatch 是**注入**的（指向 team-service 的 dispatchWorkOrder），
 * 本文件不实现任何派活动作 —— 那样会出现第二份派活逻辑，
 * 而两份的表现差异只会在「某一张单的边界条件」上暴露。
 *
 * @param {{
 *   orders: object[],
 *   filter?: object,
 *   dispatch: (input: { workOrderId: string }) => Promise<object>,
 *   maxConcurrent?: number,
 *   maxDepth?: number,
 *   doneIds?: string[],
 * }} input
 * @returns {Promise<{
 *   ok: boolean,
 *   selected: number,
 *   dispatched: number,
 *   succeeded: Array<{ workOrderId: string }>,
 *   failed: Array<{ workOrderId: string, code: string, message: string }>,
 *   queued: string[],
 *   blockedByGraph: string[],
 *   graphError: { code: string, message: string } | null,
 * }>}
 */
export async function fanout(input = {}) {
  const orders = Array.isArray(input.orders) ? input.orders : []
  const dispatch = input.dispatch
  const maxConcurrent = Number.isInteger(input.maxConcurrent) && input.maxConcurrent >= 1 ? input.maxConcurrent : 1
  const doneIds = Array.isArray(input.doneIds) ? input.doneIds : []

  if (typeof dispatch !== 'function') {
    return {
      ok: false,
      selected: 0,
      dispatched: 0,
      succeeded: [],
      failed: [],
      queued: [],
      blockedByGraph: [],
      graphError: { code: CODES.HOST_API_MISSING, message: '批量派活需要一个 dispatch 函数；没给就派不出去，也不会假装派了。' },
    }
  }

  // ① 筛选
  const selected = selectTargets(orders, input.filter ?? {})

  // ② 图判定：用 orchestrator 的两份实现，判「选出来的这些里哪些真能派」。
  //
  // 为什么这一步不能省：筛选只看字段，不看依赖。一张 draft 单的 blocked_by
  // 指向前置单时，它现在派出去就会撞上「依赖没满足」。
  // 图判定的结论必须与 team-service 的 dispatch 一致 —— 所以两边调同一个函数。
  // 依赖声明从**显式入参**来。工单投影里没有依赖字段（实测 store.list() 只给九个字段），
  // 所以「不给 deps」是合法的退化（等于「这批单之间没有声明依赖」），但必须显式写在调用处，
  // 而不是从投影里猜一个不存在的键。
  const deps = input.deps && typeof input.deps === 'object' && !Array.isArray(input.deps) ? input.deps : {}
  const built = toGraph(orders, deps)
  if (built.ok !== true) {
    return {
      ok: false,
      selected: selected.length,
      dispatched: 0,
      succeeded: [],
      failed: [],
      queued: [],
      blockedByGraph: [],
      graphError: {
        code: built.code ?? CODES.TASK_CONTRACT_INVALID,
        message: built.message ?? '任务图不合法。',
        ...(Array.isArray(built.cycle) ? { cycle: built.cycle } : {}),
      },
    }
  }
  const graph = built.graph
  const validated = validateGraph(graph)
  let readySet = null
  let blockedByGraph = []
  let graphError = null

  if (validated.ok !== true) {
    // 图本身不合法（重复 id / 悬空依赖 / 有环）：整批不派，但要说清为什么。
    // 不是「跳过坏的那张接着派」—— 图不合法时「哪张坏」本身就不可信。
    // cycle 必须原样带出去：调用方要能看出是哪几个节点成环。
    // 只带 code/message 的话，运维知道「有环」却不知道「哪一圈」，只能自己重算。
    graphError = {
      code: validated.code ?? CODES.TASK_CONTRACT_INVALID,
      message: validated.message ?? '任务图不合法。',
      ...(Array.isArray(validated.cycle) ? { cycle: validated.cycle } : {}),
    }
    return {
      ok: false,
      selected: selected.length,
      dispatched: 0,
      succeeded: [],
      failed: [],
      queued: [],
      blockedByGraph: [],
      graphError,
    }
  }

  const ready = readyTasks(graph, doneIds)
  if (ready.ok !== true) {
    graphError = {
      code: ready.code ?? CODES.TASK_CONTRACT_INVALID,
      message: ready.message ?? '就绪判定失败。',
      ...(Array.isArray(ready.cycle) ? { cycle: ready.cycle } : {}),
    }
    return {
      ok: false,
      selected: selected.length,
      dispatched: 0,
      succeeded: [],
      failed: [],
      queued: [],
      blockedByGraph: [],
      graphError,
    }
  }

  // 深度上限：与 planDispatch 走**同一份** assertDepth（t35 finding）。
  // 之前 fanout 自己拼 toGraph + validateGraph 就直接派活，不判深度 ——
  // 于是同一条 4 层链，planDispatch 会因 maxDepth=3 拒掉，fanout 却能派出去。
  // 两条路结论相反，而用户只看得到 fanout 那条。
  // 位置：必须在 validateGraph 之后（深度图假定无环）、dispatch 之前。
  const depthChecked = assertDepth(graph.tasks, Number.isInteger(input.maxDepth) && input.maxDepth > 0 ? input.maxDepth : undefined)
  if (depthChecked.ok !== true) {
    return {
      ok: false,
      selected: selected.length,
      dispatched: 0,
      succeeded: [],
      failed: [],
      queued: [],
      blockedByGraph: [],
      graphError: {
        code: depthChecked.code,
        message: depthChecked.message,
        deepest: depthChecked.deepest ?? null,
        ...(Array.isArray(depthChecked.cycle) ? { cycle: depthChecked.cycle } : {}),
      },
    }
  }

  readySet = new Set(ready.ready.map((task) => task.id))
  blockedByGraph = selected
    .map((order) => order.id)
    .filter((id) => !readySet.has(id))

  // 只派「被选中 且 图判定就绪 且 状态可派」的。三者都满足才算真的该派。
  const dispatchable = selected.filter((order) => {
    if (!readySet.has(order.id)) return false
    const status = typeof order.status === 'string' ? order.status : ''
    return DISPATCHABLE_STATUSES.includes(status)
  })

  // ③ 并发上限：先到 maxConcurrent 的真派，其余标 queued（不是丢掉、不是全发）。
  const batch = dispatchable.slice(0, maxConcurrent)
  const queued = dispatchable.slice(maxConcurrent).map((order) => order.id)

  const succeeded = []
  const failed = []
  for (const order of batch) {
    let result
    try {
      result = await dispatch({ workOrderId: order.id })
    } catch (error) {
      // dispatch 自己抛了：记成这一张失败，继续派下一张。
      // 整批中断会让「已经成功的」与「还没试的」混在一起，调用方无从续派。
      failed.push({
        workOrderId: order.id,
        code: 'E_DISPATCH_THREW',
        message: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    if (result && result.ok === true) {
      succeeded.push({ workOrderId: order.id })
    } else {
      failed.push({
        workOrderId: order.id,
        code: result && result.code ? String(result.code) : 'E_DISPATCH_FAILED',
        message: result && result.message ? String(result.message) : '派活失败，但没有给出原因。',
      })
    }
  }

  return {
    ok: failed.length === 0 && queued.length === 0,
    selected: selected.length,
    dispatched: batch.length,
    succeeded,
    failed,
    queued,
    blockedByGraph,
    graphError,
  }
}

/**
 * 把 fanout 的结果写成一句人话（命令输出用）。
 *
 * 为什么单写一个：界面上要能一眼看出「派了几张、失败几张、还剩几张没派」。
 * 只回一个 ok:false 而不说数量，用户会以为整批都没动。
 *
 * @param {object} result fanout() 的返回
 * @returns {string}
 */
export function describeFanout(result) {
  if (!result || typeof result !== 'object') return '批量派活没有返回结果。'
  if (result.graphError) {
    return `这批单没有派：任务图不合法（${result.graphError.code}）—— ${result.graphError.message}`
  }
  const parts = [`选中 ${result.selected} 张，派出 ${result.dispatched} 张`]
  if (result.succeeded.length > 0) parts.push(`成功 ${result.succeeded.length} 张`)
  if (result.failed.length > 0) {
    const detail = result.failed.map((item) => `${item.workOrderId}（${item.code}）`).join('、')
    parts.push(`失败 ${result.failed.length} 张：${detail}`)
  }
  if (result.queued.length > 0) parts.push(`进队列 ${result.queued.length} 张（并发上限）`)
  if (result.blockedByGraph.length > 0) parts.push(`依赖未满足 ${result.blockedByGraph.length} 张`)
  return parts.join('；') + '。'
}
