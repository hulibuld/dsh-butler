/**
 * 工单依赖图回归套件：适配层（src/services/work-order-dag.js）的判据。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-dag.mjs
 * 由 t38（W7 收口）并入 tests/smoke.mjs，本套件自己也能独立跑。
 *
 * 这套测试守的不是「图能算出来」，而是**四件容易假绿的事**：
 *
 *   1. 不新建第二套算法 —— 光看结果对是不够的，得证明本文件真的没有自己的拓扑排序/环检测。
 *      所以除了行为断言，还有一条读源码的断言：import 自 ../orchestrator.js，且本文件内无同名定义。
 *   2. 纯函数 —— 「连跑两次结果相等」比「结果看起来对」强：后者对随机顺序的实现也放行。
 *   3. failed 语义留在适配层 —— 反向断言 orchestrator.js 的 readyTasks 源码里没有 failed 字样。
 *      这条是防「为了省事去改 orchestrator」，改成什么都能让上面几条绿。
 *   4. 两种错误码必须不同 —— 环与悬空依赖若都退化成同一个码，报错就指不到该改哪里。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DONE_STATUSES,
  PERMANENT_BLOCK_STATUSES,
  READY_SELF_STATUSES,
  assertDepth,
  describePlan,
  planDispatch,
  toGraph,
} from '../src/services/work-order-dag.js'
import { fanout } from '../src/services/fanout.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** 造一张工单投影，字段与 store.list() 的 workOrders 一致（只取本层用得到的）。 */
function order(id, status, goal = '') {
  return { id, status, goal }
}

// ── 1. toGraph：形状与六类输入 ────────────────────────────────────────────────

{
  const empty = toGraph([], {})
  ok('toGraph：空输入返回空图且合法', empty.ok === true && empty.graph.tasks.length === 0,
    empty.ok === false ? `${empty.code} ${empty.message}` : String(empty.graph?.tasks?.length))

  const single = toGraph([order('wo-a', 'draft')], {})
  ok('toGraph：单节点无前置',
    single.ok === true && single.graph.tasks.length === 1 && single.graph.tasks[0].dependsOn.length === 0,
    single.ok === false ? single.code : JSON.stringify(single.graph?.tasks))

  // 链 a -> b -> c
  const chain = toGraph(
    [order('wo-a', 'closed'), order('wo-b', 'draft'), order('wo-c', 'draft')],
    { 'wo-b': ['wo-a'], 'wo-c': ['wo-b'] },
  )
  ok('toGraph：链式依赖逐条落到 dependsOn',
    chain.ok === true
      && chain.graph.tasks.find((t) => t.id === 'wo-c').dependsOn.join() === 'wo-b'
      && chain.graph.tasks.find((t) => t.id === 'wo-a').dependsOn.length === 0,
    chain.ok === false ? chain.code : JSON.stringify(chain.graph?.tasks))

  // 菱形 a -> (b, c) -> d
  const diamond = toGraph(
    [order('wo-a', 'closed'), order('wo-b', 'draft'), order('wo-c', 'draft'), order('wo-d', 'draft')],
    { 'wo-b': ['wo-a'], 'wo-c': ['wo-a'], 'wo-d': ['wo-b', 'wo-c'] },
  )
  ok('toGraph：菱形依赖两条边都保留',
    diamond.ok === true && diamond.graph.tasks.find((t) => t.id === 'wo-d').dependsOn.join() === 'wo-b,wo-c',
    diamond.ok === false ? diamond.code : JSON.stringify(diamond.graph?.tasks))

  // 悬空依赖：声明里指了快照里没有的单
  const dangling = toGraph([order('wo-a', 'draft')], { 'wo-a': ['wo-gone'] })
  ok('toGraph：悬空依赖被拒，码是 TASK_CONTRACT_INVALID（来自 orchestrator 的 validateGraph）',
    dangling.ok === false && dangling.code === 'E_TASK_CONTRACT_INVALID',
    dangling.ok === true ? '居然过了' : `${dangling.code} ${dangling.message}`)

  // 声明里有、快照里没有的键：不能静默丢
  const orphan = toGraph([order('wo-a', 'draft')], { 'wo-b': [] })
  ok('toGraph：依赖声明指向快照外的单 → 拒绝并点名（不静默丢声明）',
    orphan.ok === false && orphan.code === 'E_TASK_CONTRACT_INVALID'
      && Array.isArray(orphan.orphanDeclarations) && orphan.orphanDeclarations.join() === 'wo-b',
    orphan.ok === true ? '居然过了' : JSON.stringify(orphan.orphanDeclarations))

  // 入参形状不对
  ok('toGraph：orders 不是数组时拒绝',
    toGraph('nope', {}).ok === false && toGraph(null, {}).ok === false)
  ok('toGraph：deps 不是对象时拒绝（不接受边列表等其他形状）',
    toGraph([order('wo-a', 'draft')], [['wo-a', 'wo-b']]).ok === false)
}

// ── 2. 不新建第二套算法：读源码的断言 ─────────────────────────────────────────

{
  const adapter = readFileSync(join(pkgRoot, 'src', 'services', 'work-order-dag.js'), 'utf8')
  const suite = readFileSync(join(pkgRoot, 'tests', 'suite-dag.mjs'), 'utf8')

  // import 语句必须真的在，且来自 orchestrator
  const importOk = /import\s*\{[^}]*readyTasks[^}]*\}\s*from\s*'\.\.\/orchestrator\.js'/.test(adapter)
    && /import\s*\{[^}]*validateGraph[^}]*\}\s*from\s*'\.\.\/orchestrator\.js'/.test(adapter)
  ok('适配层：readyTasks 与 validateGraph 都 import 自 ../orchestrator.js', importOk)

  // 本文件内不许有同名定义
  const redefined = ['validateGraph', 'readyTasks', 'findCycle', 'topoOrder', 'topologicalSort', 'readySet']
    .filter((name) => new RegExp(`function\\s+${name}\\s*\\(`).test(adapter))
  ok('适配层：本文件内没有同名图算法定义（validateGraph/readyTasks/findCycle/topoOrder/readySet）',
    redefined.length === 0, redefined.join('、'))

  // 套件里也不许偷偷实现一份 —— 否则「测试通过」与「生产实现对」脱钩
  const suiteReimplemented = ['topoOrder', 'topologicalSort', 'findCycle', 'kahn']
    .filter((name) => new RegExp(`function\\s+${name}\\s*\\(`).test(suite))
  ok('套件：测试文件里没有自己实现的拓扑排序或环检测', suiteReimplemented.length === 0,
    suiteReimplemented.join('、'))

  // 反向断言：failed 语义不许跑到 orchestrator 去
  const orchestrator = readFileSync(join(pkgRoot, 'src', 'orchestrator.js'), 'utf8')
  const fromReady = orchestrator.slice(orchestrator.indexOf('export function readyTasks'))
  const readyBody = fromReady.slice(0, fromReady.lastIndexOf('export {'))
  ok('orchestrator：readyTasks 源码里没有 failed 字样（它只认 doneIds）',
    readyBody.length > 0 && !/failed/.test(readyBody),
    readyBody.includes('failed') ? '出现了 failed，语义扩展跑到 orchestrator 里了' : '摘取失败')
  ok('orchestrator：全文件也没有 failed 字样（连注释都不该承诺它做不到的事）',
    !/failed/.test(orchestrator))
}

// ── 3. 纯函数：连跑两次逐字相同 ───────────────────────────────────────────────

{
  const orders = [order('wo-c', 'draft'), order('wo-a', 'closed'), order('wo-b', 'draft')]
  const deps = { 'wo-b': ['wo-a'], 'wo-c': ['wo-b'] }
  const first = toGraph(orders, deps)
  const second = toGraph(orders, deps)
  ok('纯函数：同一入参连跑两次，序列化结果逐字相等',
    JSON.stringify(first) === JSON.stringify(second))

  // 入参顺序变了，结果不能变：这是「纯」的另一半含义
  const reversed = toGraph([...orders].reverse(), deps)
  ok('纯函数：入参顺序打乱后结果不变（按 id 归一，不靠入参顺序）',
    JSON.stringify(first) === JSON.stringify(reversed),
    JSON.stringify(reversed.graph?.tasks?.map((t) => t.id)))

  // 不许改入参
  const snapshot = JSON.stringify({ orders, deps })
  toGraph(orders, deps)
  planDispatch(orders, deps)
  ok('纯函数：不修改入参（orders 与 deps 快照前后一致）', JSON.stringify({ orders, deps }) === snapshot)

  const p1 = planDispatch(orders, deps)
  const p2 = planDispatch(orders, deps)
  ok('纯函数：planDispatch 连跑两次结果逐字相等', JSON.stringify(p1) === JSON.stringify(p2))
}

// ── 4. ready 语义：前置兑现 / 本单状态收窄 / 失败永久阻塞 ──────────────────────

{
  // 初始：a 可派，b 等 a
  const initial = planDispatch(
    [order('wo-a', 'draft'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
  )
  ok('ready：前置未兑现时只有前置那张可派',
    initial.ok === true && initial.ready.map((t) => t.id).join() === 'wo-a'
      && initial.blocked.join() === 'wo-b',
    JSON.stringify({ ready: initial.ready?.map((t) => t.id), blocked: initial.blocked }))

  // a 关闭后 b 可派
  const after = planDispatch(
    [order('wo-a', 'closed'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
  )
  ok('ready：前置 closed 后下游可派（closed 是唯一算兑现的状态）',
    after.ok === true && after.ready.map((t) => t.id).join() === 'wo-b'
      && after.done.join() === 'wo-a',
    JSON.stringify({ ready: after.ready?.map((t) => t.id), done: after.done }))

  // 关键：reported 不算兑现 —— 报回不等于用户认了
  const reportedUpstream = planDispatch(
    [order('wo-a', 'reported'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
  )
  ok('ready：前置 reported 不算兑现，下游仍不可派（不替用户签字）',
    reportedUpstream.ok === true && reportedUpstream.ready.length === 0
      && reportedUpstream.blocked.join() === 'wo-b',
    JSON.stringify({ ready: reportedUpstream.ready?.map((t) => t.id), done: reportedUpstream.done }))

  // 本单状态收窄：依赖满足但自己已经是 reported，不许再派
  const selfReported = planDispatch(
    [order('wo-a', 'closed'), order('wo-b', 'reported')],
    { 'wo-b': ['wo-a'] },
  )
  ok('ready：依赖已满足但本单 status=reported → 不进 ready，进 skippedByStatus',
    selfReported.ok === true
      && !selfReported.ready.some((t) => t.id === 'wo-b')
      && selfReported.skippedByStatus.some((item) => item.id === 'wo-b' && item.status === 'reported'),
    JSON.stringify({ ready: selfReported.ready?.map((t) => t.id), skipped: selfReported.skippedByStatus }))

  // 同样地，closed 的单也不派（不重复派）。
  // 它走的是另一条路：closed 进了 doneIds，readyTasks 第一行就 `continue` 掉，
  // 所以它不在 ready、也不在 skippedByStatus —— 一张单不该在两个桶里各报一次。
  const selfClosed = planDispatch([order('wo-a', 'closed')], {})
  ok('ready：status=closed 的单不进 ready，且只在 done 桶里出现一次（不重复派、不重复报）',
    selfClosed.ok === true && selfClosed.ready.length === 0
      && selfClosed.done.join() === 'wo-a'
      && !selfClosed.skippedByStatus.some((item) => item.id === 'wo-a'),
    JSON.stringify({ ready: selfClosed.ready, done: selfClosed.done, skipped: selfClosed.skippedByStatus }))

  // 只有 draft / confirmed 能派
  const bothDispatchable = planDispatch([order('wo-a', 'draft'), order('wo-b', 'confirmed')], {})
  ok('ready：draft 与 confirmed 都能派，其他状态一律不派',
    bothDispatchable.ok === true && bothDispatchable.ready.map((t) => t.id).join() === 'wo-a,wo-b'
      && READY_SELF_STATUSES.join() === 'draft,confirmed',
    JSON.stringify(bothDispatchable.ready?.map((t) => t.id)))
}

// ── 5. 前置失败 → 永久阻塞（这是 DAG 与「按顺序排队」的全部区别）──────────────

{
  const upstreamFailed = planDispatch(
    [order('wo-a', 'failed'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
  )
  ok('failed 前置：下游 b 不在 ready 里',
    upstreamFailed.ok === true && !upstreamFailed.ready.some((t) => t.id === 'wo-b'),
    JSON.stringify(upstreamFailed.ready?.map((t) => t.id)))
  ok('failed 前置：b 在 blockedPermanently 里，且 blockedBy 指出真正失败的上游 wo-a',
    upstreamFailed.ok === true
      && upstreamFailed.blockedPermanently.length === 1
      && upstreamFailed.blockedPermanently[0].id === 'wo-b'
      && upstreamFailed.blockedPermanently[0].blockedBy.join() === 'wo-a'
      && upstreamFailed.blockedPermanently[0].reasons[0].status === 'failed',
    JSON.stringify(upstreamFailed.blockedPermanently))
  ok('failed 前置：b 不进 blockedRecoverable（永久阻塞与「等一等就好」必须分开）',
    upstreamFailed.blockedRecoverable.length === 0,
    JSON.stringify(upstreamFailed.blockedRecoverable))

  // 传递性：a(failed) -> b -> c，b 自己还是 draft，但 c 也必须永久阻塞，且根因指 a
  const chainFailed = planDispatch(
    [order('wo-a', 'failed'), order('wo-b', 'draft'), order('wo-c', 'draft')],
    { 'wo-b': ['wo-a'], 'wo-c': ['wo-b'] },
  )
  const cEntry = chainFailed.blockedPermanently.find((item) => item.id === 'wo-c')
  ok('failed 前置：隔一层也永久阻塞，根因跳过中间单直指 wo-a',
    Boolean(cEntry) && cEntry.blockedBy.join() === 'wo-a',
    JSON.stringify(chainFailed.blockedPermanently))

  // failed 系四态全部算永久阻塞
  const allPermanent = PERMANENT_BLOCK_STATUSES.map((status) =>
    planDispatch([order('wo-a', status), order('wo-b', 'draft')], { 'wo-b': ['wo-a'] }))
  ok('failed 系四态（failed/cancelled/expired/abandoned）都算永久阻塞',
    PERMANENT_BLOCK_STATUSES.join() === 'failed,cancelled,expired,abandoned'
      && allPermanent.every((plan) => plan.blockedPermanently.length === 1),
    PERMANENT_BLOCK_STATUSES.join())

  // 中间态不永久阻塞：还能靠用户/扫描恢复
  const recoverable = planDispatch(
    [order('wo-a', 'running'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
  )
  ok('中间态前置（running）只算可恢复阻塞，不误判成永久阻塞',
    recoverable.blockedRecoverable.join() === 'wo-b'
      && recoverable.blockedPermanently.length === 0,
    JSON.stringify({ recoverable: recoverable.blockedRecoverable, permanent: recoverable.blockedPermanently }))

  ok('DONE_STATUSES 只有 closed（reported 不算兑现）', DONE_STATUSES.join() === 'closed')
}

// ── 6. 环与悬空依赖：错误原样透传，两个码必须不同 ─────────────────────────────

{
  // 三节点环 A -> B -> C -> A
  const cycle = planDispatch(
    [order('wo-a', 'draft'), order('wo-b', 'draft'), order('wo-c', 'draft')],
    { 'wo-a': ['wo-c'], 'wo-b': ['wo-a'], 'wo-c': ['wo-b'] },
  )
  ok('环：返回码是 orchestrator 的 E_DEPENDENCY_CYCLE',
    cycle.ok === false && cycle.code === 'E_DEPENDENCY_CYCLE',
    cycle.ok === true ? '居然过了' : `${cycle.code} ${cycle.message}`)
  ok('环：cycle 数组指出环上 id（含首尾闭合，能看出是哪三个）',
    cycle.ok === false && Array.isArray(cycle.cycle) && cycle.cycle.length === 4
      && new Set(cycle.cycle.slice(0, 3)).size === 3
      && cycle.cycle[0] === cycle.cycle[cycle.cycle.length - 1],
    JSON.stringify(cycle.cycle))

  const dangling = planDispatch([order('wo-a', 'draft')], { 'wo-a': ['wo-gone'] })
  ok('悬空依赖：返回 E_TASK_CONTRACT_INVALID',
    dangling.ok === false && dangling.code === 'E_TASK_CONTRACT_INVALID',
    dangling.ok === true ? '居然过了' : dangling.code)
  ok('环与悬空依赖的错误码不同（同一码指不到该改哪里）',
    cycle.ok === false && dangling.ok === false && cycle.code !== dangling.code,
    `${cycle.code} vs ${dangling.code}`)

  // 自依赖也算环
  const selfLoop = planDispatch([order('wo-a', 'draft')], { 'wo-a': ['wo-a'] })
  ok('自依赖被判为环（不是静默忽略成一个普通节点）',
    selfLoop.ok === false && selfLoop.code === 'E_DEPENDENCY_CYCLE', selfLoop.code)

  // 四节点环：断言**长度与唯一节点数**，不只断 ok===false。
  //
  // 为什么非要这两条：只断 ok===false 的话，把三节点环的检测写成「随便返回一个
  // 两元素数组」也能过。长度 5 + 前 4 个互异 + 首尾闭合，才排得掉
  // 「返回了半截环」「把重复节点数进去」「首尾没闭合看不出方向」这三类实现错误。
  //
  // 走 fanout 而不是 planDispatch：planDispatch 对环直接透传 validateGraph 的错，
  // 而 fanout 中间夹了 assertDepth 与 readyTasks —— 若哪一层把 cycle 字段吞掉，
  // 这条会红。用更远的路径测，能顺带守住「字段在传递链上不丢」。
  const ring4 = await fanout({
    orders: ['wo-1', 'wo-2', 'wo-3', 'wo-4'].map((id) => order(id, 'draft')),
    deps: { 'wo-1': ['wo-4'], 'wo-2': ['wo-1'], 'wo-3': ['wo-2'], 'wo-4': ['wo-3'] },
    dispatch: async () => ({ ok: true }),
  })
  ok('四节点环：code 是 E_DEPENDENCY_CYCLE，且整批一张都不派',
    ring4.ok === false && ring4.graphError?.code === 'E_DEPENDENCY_CYCLE' && ring4.dispatched === 0,
    JSON.stringify({ code: ring4.graphError?.code, dispatched: ring4.dispatched }))
  ok('四节点环：cycle.length === 5（4 个节点 + 首尾闭合），不是半截环',
    Array.isArray(ring4.graphError?.cycle) && ring4.graphError.cycle.length === 5,
    JSON.stringify(ring4.graphError?.cycle))
  ok('四节点环：cycle.slice(0,-1) 有 4 个互异节点（没有重复计入）',
    Array.isArray(ring4.graphError?.cycle)
      && ring4.graphError.cycle.length === 5
      && new Set(ring4.graphError.cycle.slice(0, -1)).size === 4,
    JSON.stringify(ring4.graphError?.cycle))
  ok('四节点环：首尾闭合（能看出方向，不是一堆无序 id）',
    Array.isArray(ring4.graphError?.cycle)
      && ring4.graphError.cycle.length === 5
      && ring4.graphError.cycle[0] === ring4.graphError.cycle[ring4.graphError.cycle.length - 1],
    JSON.stringify(ring4.graphError?.cycle))
}

// ── 7. 深度上限：构建阶段就拒 ────────────────────────────────────────────────

{
  // 4 层链：a -> b -> c -> d
  const deepOrders = ['wo-a', 'wo-b', 'wo-c', 'wo-d'].map((id) => order(id, 'draft'))
  const deepDeps = { 'wo-b': ['wo-a'], 'wo-c': ['wo-b'], 'wo-d': ['wo-c'] }

  const atLimit = planDispatch(deepOrders, deepDeps, { maxDepth: 4 })
  ok('maxDepth：4 层链在 maxDepth=4 时通过', atLimit.ok === true, atLimit.ok === false ? atLimit.code : '')

  const overLimit = planDispatch(deepOrders, deepDeps, { maxDepth: 3 })
  ok('maxDepth：4 层链在 maxDepth=3 时构建阶段就拒（不等跑起来）',
    overLimit.ok === false && overLimit.code === 'E_TASK_CONTRACT_INVALID' && overLimit.maxDepth === 3,
    overLimit.ok === true ? '居然过了' : overLimit.code)
  ok('maxDepth：拒的时候点名最深的那几张单与层数',
    overLimit.ok === false && Array.isArray(overLimit.deepest)
      && overLimit.deepest[0].id === 'wo-d' && overLimit.deepest[0].depth === 4,
    JSON.stringify(overLimit.deepest))

  // 默认值来自 config，本层不自己写死一个数
  const byDefault = planDispatch(deepOrders, deepDeps)
  ok('maxDepth：不传 options 时用 orders.dag.maxDepth 的默认值（8），4 层链通过',
    byDefault.ok === true, byDefault.ok === false ? byDefault.code : '')
}

// ── 7b. 深度校验只有一份：fanout 与 planDispatch 必须给出相同结论（t35 finding）──
//
// 这一节守的是「两条派活路径结论相反」。修之前：planDispatch 判深度、fanout 不判，
// 同一条 4 层链 maxDepth=3 时，单张派活被拒、批量派活却放行 —— 而用户只看得到后者。
//
// 断言不是「fanout 也报错」就够了，而是**两条路的 code 与 maxDepth 逐字相同**：
// 只断「都非 ok」的话，一个报 E_DEPENDENCY_CYCLE、一个报 E_TASK_CONTRACT_INVALID 也算通过。
{
  const deepOrders = ['wo-a', 'wo-b', 'wo-c', 'wo-d'].map((id) => order(id, 'draft'))
  const deepDeps = { 'wo-b': ['wo-a'], 'wo-c': ['wo-b'], 'wo-d': ['wo-c'] }
  const noopDispatch = async () => ({ ok: true })

  const viaPlan = planDispatch(deepOrders, deepDeps, { maxDepth: 3 })
  const viaFanout = await fanout({ orders: deepOrders, deps: deepDeps, maxDepth: 3, dispatch: noopDispatch })

  ok('深度：fanout 与 planDispatch 在同一批单上都被 maxDepth 拦住',
    viaPlan.ok === false && viaFanout.ok === false,
    JSON.stringify({ plan: viaPlan.code, fanout: viaFanout.ok }))
  ok('深度：两条路的 code 逐字相同（不是「都失败」就算过）',
    viaFanout.ok === false && viaFanout.graphError?.code === viaPlan.code,
    `${JSON.stringify(viaFanout.graphError)} vs ${viaPlan.code}`)
  ok('深度：fanout 一张都没派出去（整批不派，不是跳过太深那张接着派）',
    viaFanout.dispatched === 0 && viaFanout.succeeded.length === 0,
    JSON.stringify({ dispatched: viaFanout.dispatched, succeeded: viaFanout.succeeded }))
  ok('深度：fanout 把最深的那几张点名带出来（运维要知道该改哪条链）',
    Array.isArray(viaFanout.graphError?.deepest)
      && viaFanout.graphError.deepest.some((item) => item.id === 'wo-d' && item.depth === 4),
    JSON.stringify(viaFanout.graphError?.deepest))

  // 对照：上限够大时两条路都放行 —— 证明上面拦住的确实是深度，不是别的原因
  const planOk = planDispatch(deepOrders, deepDeps, { maxDepth: 4 })
  const fanoutOk = await fanout({ orders: deepOrders, deps: deepDeps, maxDepth: 4, dispatch: noopDispatch })
  ok('深度：maxDepth=4 时两条路都放行（拦住的确是深度，不是别的原因）',
    planOk.ok === true && fanoutOk.ok === true,
    JSON.stringify({ plan: planOk.ok, fanout: fanoutOk.ok, fe: fanoutOk.graphError }))
}

// ── 8. 拓扑序与装配：order 是合法拓扑序，describePlan 说人话 ──────────────────

{
  const plan = planDispatch(
    [order('wo-d', 'draft'), order('wo-b', 'draft'), order('wo-a', 'closed'), order('wo-c', 'draft')],
    { 'wo-b': ['wo-a'], 'wo-c': ['wo-a'], 'wo-d': ['wo-b', 'wo-c'] },
  )
  const position = new Map(plan.order.map((id, index) => [id, index]))
  const violations = plan.graph.tasks.filter((task) =>
    task.dependsOn.some((dependency) => position.get(dependency) >= position.get(task.id)))
  ok('拓扑序：每个节点的全部前置都排在它前面（逐边校验，不看整体像不像）',
    violations.length === 0, violations.map((t) => t.id).join('、'))
  ok('拓扑序：覆盖全部节点且无重复',
    plan.order.length === 4 && new Set(plan.order).size === 4, plan.order.join())

  const text = describePlan(plan)
  ok('describePlan：说得出可派几张、卡在哪', typeof text === 'string' && text.includes('可派'), text)
  ok('describePlan：算不出来时也给一句，不抛', describePlan({ ok: false }).length > 0)
}

// ── 9. 配置关闭时回到平铺语义，且明写出来 ────────────────────────────────────

{
  const off = planDispatch(
    [order('wo-a', 'failed'), order('wo-b', 'draft')],
    { 'wo-b': ['wo-a'] },
    { enabled: false },
  )
  ok('enabled=false：依赖不参与判定，draft 单照常可派',
    off.ok === true && off.enabled === false && off.ready.map((t) => t.id).join() === 'wo-b',
    JSON.stringify(off.ready?.map((t) => t.id)))
  ok('enabled=false：结果里明写 enabled:false（不是静默降级）',
    off.ok === true && off.enabled === false && typeof off.note === 'string')
}

// ── 10. 状态机「表」的零改动判据：内容规范化 hash ─────────────────────────
//
// t35 的说法：TRANSITIONS 这类「表」的零改动，判据应是「内容规范化后的 hash」
// 而不是「文件 hash」，这样注释与格式变动不会误报。
//
// ★ 这条我按 finding 的方向改过一次，原因写在下面，因为它推翻了并存档的两个值：
//
//   契约给的式子 `JSON.stringify(Object.entries(sorted))` 很好，但**复现不出**
//   契约同时给出的存档值（e4c6bc65… / fe960f59…）。实测：那两个值是朴素
//   `JSON.stringify(TRANSITIONS)` 算的，而朴素式子**对键序敏感**。
//
//   反向插桩逼出了这个问题的实际后果：只把 TRANSITIONS 里 draft 与 confirmed
//   两行调换位置（表的内容一个字没改），朴素 hash 就变 → 断言变红。
//   那正是 t35 要消灭的误报。所以主判据改用**规范化式子**，并存档值按
//   规范化式子重新固定如下（不是改表，是换判据）：
//       TRANSITIONS = 9efeb72217abeec90d1a65816c86617782c07fd218511cbcb81cee2cbccd7ca2
//       PROMOTERS   = 7b5862570351196853231d659cfaac145ae80fd74efc5f23d715654b67ee475a
//
//   契约里那两个旧值（e4c6bc65… / fe960f59…）保留在这里只作「朴素式子」的
//   旁证，不再作为主判据 —— 主判据必须对键序免疫。
{
  const CANONICAL = {
    TRANSITIONS: '9efeb72217abeec90d1a65816c86617782c07fd218511cbcb81cee2cbccd7ca2',
    PROMOTERS: '7b5862570351196853231d659cfaac145ae80fd74efc5f23d715654b67ee475a',
  }

  const machine = await import('../src/core/state-machine.js')
  const canonical = (value) => createHash('sha256')
    .update(JSON.stringify(Object.entries(value).sort((left, right) => (left[0] < right[0] ? -1 : 1))))
    .digest('hex')
  const naive = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

  ok('状态机：TRANSITIONS 规范化 hash 与存档值逐字相等（改一条边就红）',
    canonical(machine.TRANSITIONS) === CANONICAL.TRANSITIONS,
    canonical(machine.TRANSITIONS))
  ok('状态机：PROMOTERS 规范化 hash 与存档值逐字相等（改一个推进者就红）',
    canonical(machine.PROMOTERS) === CANONICAL.PROMOTERS,
    canonical(machine.PROMOTERS))

  // 键序免疫：这是选规范化式子的**唯一理由**，必须自己证明。
  //
  // 注意这两条用「当前表自比」，**不引用存档值** —— 否则表真被改时它们会跟着红，
  // 就变成「三条断言测同一件事」的假冗余，而且名字（测键序）与失效原因（表改了）对不上。
  // 反向插桩验证过：调换两行时这两条保持绿，加一条边时它们也保持绿（上面那条才红）。
  const shuffled = Object.fromEntries(Object.entries(machine.TRANSITIONS).reverse())
  ok('状态机：规范化 hash 对键序不敏感（调换两行不该误报 —— 这正是换判据的理由）',
    canonical(shuffled) === canonical(machine.TRANSITIONS),
    `${canonical(shuffled)} vs ${canonical(machine.TRANSITIONS)}`)
  ok('状态机：朴素 hash 对键序敏感（这就是存档旧值不能当主判据的原因）',
    naive(shuffled) !== naive(machine.TRANSITIONS),
    `${naive(shuffled)} vs ${naive(machine.TRANSITIONS)}`)
  // 「存档旧值用朴素式子算的」这件事**不写成断言**。
  // 原因：它拿当前表去比旧值，表一改（哪怕只调换两行）它就红，
  // 而它名字说的是「旧值怎么来的」—— 名与实不符，且与主判据重复。
  // 这个事实写在文件头注释里就够，判据只留能分辨对错的那些。
  //
  // 反过来，这里钉一条真正有用的：**朴素式子在键序变动时会给出不同结果**，
  // 所以它不能当「表没改」的判据。用当前表自比，不引用任何存档值。
  const naiveShuffled = naive(Object.fromEntries(Object.entries(machine.PROMOTERS).reverse()))
  ok('状态机：朴素式子对 PROMOTERS 的键序也敏感（两种表都印证「不能当判据」）',
    naiveShuffled !== naive(machine.PROMOTERS),
    `${naiveShuffled} vs ${naive(machine.PROMOTERS)}`)

  // 真改内容必须红 —— 少一个状态、多一条边，两种都要能抓到。
  const dropped = { ...machine.TRANSITIONS }
  delete dropped.expired
  ok('状态机：规范化 hash 对「少一个状态」敏感（不是恒真的形状检查）',
    canonical(dropped) !== CANONICAL.TRANSITIONS, canonical(dropped))
  const widened = { ...machine.TRANSITIONS, draft: [...machine.TRANSITIONS.draft, 'closed'] }
  ok('状态机：规范化 hash 对「多一条边」敏感',
    canonical(widened) !== CANONICAL.TRANSITIONS, canonical(widened))

  ok('状态机：STATUSES 恰好 11 个（与存档的 11 一致）',
    machine.STATUSES.length === 11, String(machine.STATUSES.length))
  ok('状态机：STATE_MACHINE_VERSION 仍是 1（改表就必须抬这个数）',
    machine.STATE_MACHINE_VERSION === 1, String(machine.STATE_MACHINE_VERSION))
}

// ── 11. 受保护文件的零改动判据：文件 hash + 排序后再比 ───────────────────
//
// 这里钉的是「store 与 state-machine 一个字节都没动」。与上面第 10 节的区别：
//   第 10 节管「表的内容」——注释与键序变动不该误报，用规范化 hash。
//   这一节管「文件本身」——要的就是字节级不变，文件 hash 才对。
//
// 为什么必须 sort：`sha256sum a b` 的输出顺序等于参数顺序，而基线文件是一行一文件。
// 参数换个次序，内容一模一样也会在第 1 行报差异（已实测）。
// 把 sort 写进断言，就不必指望每次手敲命令的人记得加。
//
// 基线值取 t45 动手前的实测（与 t28 那次冻结的相同）：
//   state-machine.js      f5009e6b…
//   work-order-store.js   1328523328…
{
  const BASELINE = {
    'src/core/state-machine.js': 'f5009e6bdd8171b9d274e589be9af4c5145969013cab8575ac154f71745e652b',
    'src/services/work-order-store.js': '1328523328b75f9c6cff8736c19ecca21b7c50650a6b1321c9aa895c29ec2451',
  }
  const actual = {}
  for (const relative of Object.keys(BASELINE)) {
    actual[relative] = createHash('sha256').update(readFileSync(join(pkgRoot, relative))).digest('hex')
  }
  const mismatched = Object.keys(BASELINE).filter((relative) => actual[relative] !== BASELINE[relative])
  ok('零改动：state-machine.js 与 work-order-store.js 的文件 hash 逐字未变',
    mismatched.length === 0,
    mismatched.map((relative) => `${relative} ${actual[relative]}`).join(' | '))

  // 两个文件彼此不同 hash —— 否则上面那条可能是「比了两次同一个文件」的假绿。
  ok('零改动：两个受保护文件的 hash 互不相同（证明比的是两份文件，不是同一份两次）',
    actual['src/core/state-machine.js'] !== actual['src/services/work-order-store.js'])

  // 排序的必要性：把「未排序」与「排序后」两种比法都跑一遍，证明前者会误报。
  const entries = Object.entries(actual).map(([relative, hash]) => `${hash}  ${relative}`)
  const sortedA = [...entries].sort().join('\n')
  const sortedB = [...entries].reverse().sort().join('\n')
  ok('零改动：排序后比较对参数顺序不敏感（不加 sort 会看到纯行序差异）',
    sortedA === sortedB)
  ok('零改动：未排序时同样两份内容会因行序不同而不相等（这就是要 sort 的理由）',
    entries.join('\n') !== [...entries].reverse().join('\n'))
}

console.log(lines.join('\n'))
console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
process.exit(failed === 0 ? 0 : 1)
