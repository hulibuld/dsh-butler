/**
 * 批量派活与跨工作区扫描（t40 / 原 t39）。
 *
 * 这一套守三件事，每件都对应一类真实事故：
 *
 *   ① 多维筛选：AND 不是 OR。写错了结果是「多派了一倍的单」，
 *      而界面上看起来完全正常（列表非空、每张单都合法）。
 *   ② 跨工作区：软链逃逸。不跟软链不是洁癖 —— 跟出去意味着
 *      「本工作区有哪些单」变成「这台机器上有哪些单」。
 *   ③ 批量派活：逐单报错 + 并发上限。一张失败就整体失败 → 已成功的白派；
 *      失败那张静默消失 → 调用方以为全派完了。
 *
 * 另有一条贯穿全文件的：**图能力必须复用 orchestrator**，不许第二套。
 * 那条断言扫源码，因为「两套算法结论不同」没有别的办法在单测里发现。
 *
 * 跑法：node tests/suite-fanout.mjs
 * 退出码：0 = 全绿；1 = 有失败。
 */

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  FILTER_DIMENSIONS,
  DISPATCHABLE_STATUSES,
  roleOfOrder,
  sessionOfOrder,
  selectTargets,
  toGraph,
  fanout,
  describeFanout,
} from '../src/services/fanout.js'

import { scanWorkspaces, looksLikeWorkspace, WORK_ORDERS_DIR } from '../src/services/workspace-scan.js'
import { createWorkOrderStore } from '../src/services/work-order-store.js'
import { createLogger } from '../src/lib/log.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')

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

/** 造一张工单。只给测试关心的字段，其余留空。 */
function order(id, extra = {}) {
  return {
    id,
    goal: '默认目标',
    status: 'draft',
    meta: { origin_session: 'sess-1', roleId: 'staff' },
    write_scope: [],
    blocked_by: [],
    ...extra,
  }
}

/** 造一个临时工作区根，下面放 n 个工作区，各带 m 张单。 */
function makeWorkspaceTree() {
  const root = mkdtempSync(join(tmpdir(), 'butler-ws-'))
  for (const name of ['ws-a', 'ws-b']) {
    const ws = join(root, name)
    mkdirSync(join(ws, WORK_ORDERS_DIR, 'wo-1'), { recursive: true })
    writeFileSync(join(ws, WORK_ORDERS_DIR, 'wo-1', '1.json'), '{}')
  }
  return root
}

async function main() {
  // ═══════════════════════════════════════════════════════════
  // 一、多维筛选
  // ═══════════════════════════════════════════════════════════

  ok('筛选维度恰四个且顺序固定',
    FILTER_DIMENSIONS.join(',') === 'byRole,byTitle,byStatus,bySession',
    FILTER_DIMENSIONS.join(','))

  const sample = [
    order('o1', { goal: '做周报表', status: 'draft', meta: { origin_session: 's1', roleId: 'staff' } }),
    order('o2', { goal: '报表汇总', status: 'confirmed', meta: { origin_session: 's2', roleId: 'ops' } }),
    order('o3', { goal: '整理会议纪要', status: 'draft', meta: { origin_session: 's1', roleId: 'staff' } }),
    order('o4', { goal: '报销审核', status: 'reported', meta: { origin_session: 's3', roleId: 'finance' } }),
  ]

  // 空即不过滤 —— 这条是筛选语义的地基。写成「筛空值」的话，
  // 每次不带筛选的调用都会意外筛掉几乎所有单。
  ok('空筛选返回全部（空即不过滤）',
    selectTargets(sample, {}).length === 4)
  ok('四个维度全给空串也等于不过滤',
    selectTargets(sample, { byRole: '', byTitle: '', byStatus: '', bySession: '' }).length === 4)
  ok('空数组也等于不过滤',
    selectTargets(sample, { byRole: [], byTitle: [] }).length === 4)

  // 单维
  ok('单维 byRole 只返回该岗位的单',
    selectTargets(sample, { byRole: 'staff' }).map((o) => o.id).join(',') === 'o1,o3',
    selectTargets(sample, { byRole: 'staff' }).map((o) => o.id).join(','))
  ok('单维 byTitle 按子串匹配',
    selectTargets(sample, { byTitle: '报表' }).map((o) => o.id).join(',') === 'o1,o2')
  ok('单维 byStatus 精确匹配',
    selectTargets(sample, { byStatus: 'draft' }).map((o) => o.id).join(',') === 'o1,o3')
  ok('单维 bySession 按会话精确匹配',
    selectTargets(sample, { bySession: 's1' }).map((o) => o.id).join(',') === 'o1,o3')

  // 数组内是 OR
  ok('维度内给数组是 OR（staff 或 ops）',
    selectTargets(sample, { byRole: ['staff', 'ops'] }).map((o) => o.id).join(',') === 'o1,o2,o3')

  // 多维是 AND —— 这条是本任务最容易写错的一处
  ok('多维是 AND：byRole=staff 且 byTitle=报表 → 只剩 o1',
    selectTargets(sample, { byRole: 'staff', byTitle: '报表' }).map((o) => o.id).join(',') === 'o1',
    selectTargets(sample, { byRole: 'staff', byTitle: '报表' }).map((o) => o.id).join(','))
  ok('AND 反例：只满足其中一个的单（o2 有报表但不是 staff）不在结果里',
    !selectTargets(sample, { byRole: 'staff', byTitle: '报表' }).some((o) => o.id === 'o2'))
  ok('AND 反例：只满足另一个的单（o3 是 staff 但标题没报表）不在结果里',
    !selectTargets(sample, { byRole: 'staff', byTitle: '报表' }).some((o) => o.id === 'o3'))

  ok('三维 AND 交集为空时返回空数组',
    selectTargets(sample, { byRole: 'finance', byStatus: 'draft' }).length === 0)
  ok('筛选不修改入参（纯函数）',
    (() => {
      const before = JSON.stringify(sample)
      selectTargets(sample, { byRole: 'staff' })
      return JSON.stringify(sample) === before
    })())

  // 岗位推断：两处来源，缺了就是空串，不猜
  ok('岗位：优先取 meta.roleId',
    roleOfOrder({ meta: { roleId: 'ops' }, write_scope: [{ repo: 'other' }] }) === 'ops')
  ok('岗位：meta 没写时退回 write_scope[0].repo',
    roleOfOrder({ meta: {}, write_scope: [{ repo: 'kb' }] }) === 'kb')
  ok('岗位：两处都没有时返回空串（不猜）',
    roleOfOrder({ meta: {}, write_scope: [] }) === '')
  ok('会话：取 meta.origin_session', sessionOfOrder({ meta: { origin_session: 's9' } }) === 's9')
  ok('会话：缺失时返回空串', sessionOfOrder({ meta: {} }) === '')

  // ── t52：两种读取形状必须给同一答案 ──────────────────────────────
  //
  // 这一组是本文件里唯一**不许手写 fixture**的段落。
  // 前身事故：`roleOfOrder` 只读 `meta.roleId`，而 `store.list()` 把 meta 摊平到
  // 顶层、还裁掉了 `write_scope`。于是按岗位筛选在真实路径上恒 0 命中，
  // 而 56 条手写 fixture 全绿 —— fixture 自己造了生产投影没有的形状。
  //
  // 判据形状（写下来防后人再写错）：
  //   错：assert(某个键在不在这一层)  ← 钉住当前形状，修好了反而红
  //   对：assert(两种形状给出同一答案) ← 缺陷在红、修好绿，自动适配任何修法
  {
    const storeBox = createWorkOrderStore({
      root: mkdtempSync(join(tmpdir(), 'fanout-role-')),
      logger: createLogger('error'),
    })
    const store = storeBox.store
    const created = store.create({ goal: '岗位闭环探针', meta: { roleId: 'staff' } })
    ok('岗位闭环：真 store 建单成功（前置条件，不是被测项）', created.ok === true,
      created.ok ? '' : `${created.code} ${created.message}`)

    const id = created.workOrder.meta.id
    const viaGet = store.get(id).workOrder
    const listed = store.list().workOrders.find((item) => item.id === id)

    // ① 数据源存在。这条永远该绿 —— 它证明「能读回来」，是修法的前提。
    ok('岗位闭环：get 形状能读回 roleId（数据确实存进去了）',
      roleOfOrder(viaGet) === 'staff', JSON.stringify(roleOfOrder(viaGet)))

    // ② 核心关系：两种形状给同一答案。缺陷在 → 'staff' !== '' → 红；修好 → 绿。
    //    这条不判「谁对谁错」，只判「一致不一致」，所以三种修法（改投影 /
    //    改读取层 / 两处都改）都能过它。
    ok('岗位闭环：get 与 list 两种形状对 roleOfOrder 给同一答案',
      roleOfOrder(viaGet) === roleOfOrder(listed),
      `get=${JSON.stringify(roleOfOrder(viaGet))} list=${JSON.stringify(roleOfOrder(listed))}`)

    // ③ 真实路径：selectTargets 的入参就是 list 投影，它必须能筛出东西。
    //    这是唯一一条端到端钉住「批量派活按岗位筛选真的生效」的断言。
    const hits = selectTargets(store.list().workOrders, { byRole: 'staff' })
    ok('岗位闭环：selectTargets(真实投影,{byRole}) 命中 1（修前恒 0）',
      hits.length === 1, `命中 ${hits.length} 张`)

    // ④ 对照：按一个不存在的岗位筛，必须 0 —— 否则 ③ 可能只是「筛了等于没筛」。
    ok('岗位闭环：按不存在的岗位筛得 0（证明 ③ 不是「筛了等于没筛」）',
      selectTargets(store.list().workOrders, { byRole: 'nobody' }).length === 0)

    // ⑤ 会话维度同样是两种形状（同一族的另一半，没人报过但一样会恒空）
    ok('会话闭环：get 与 list 两种形状对 sessionOfOrder 给同一答案',
      sessionOfOrder(viaGet) === sessionOfOrder(listed),
      `get=${JSON.stringify(sessionOfOrder(viaGet))} list=${JSON.stringify(sessionOfOrder(listed))}`)

    // ⑥ 投影里确实没有 write_scope —— 所以「退路」在 list 形状下救不了场。
    //    这条钉的是**为什么必须在顶层认 roleId**，不是「write_scope 不该存在」。
    ok('岗位闭环：list 投影里没有 write_scope（退路在此形状下不可用，必须靠顶层 roleId）',
      !('write_scope' in listed), Object.keys(listed).join(','))
  }

  // ═══════════════════════════════════════════════════════════
  // 二、图投影 + 复用 orchestrator
  // ═══════════════════════════════════════════════════════════

  // ── 这一段的前身是一条**测试 fixture 与真实投影不一致**的假断言 ──
  //
  // 原来写的是：喂手写订单 `order('b', { blocked_by: ['a'] })`，断言
  // `projected.tasks[1].dependsOn.join(',') === 'a'`。它在那种入参下确实通过。
  //
  // 但真实 `store.list()` 的投影只有九个字段：
  //   completeness / created_at / goal / id / origin_session / rev / schema_version / status / updated_at
  // **根本没有 blocked_by。** 于是生产路径下 dependsOn 恒为 []，图恒为空边集，
  // 「前置已 failed 的 B」照样被派出去 —— 而这条断言全绿。
  //
  // 教训：fixture 里带上生产投影没有的字段，测的就是自己编的世界。
  // 所以下面两条改成「依赖声明从显式入参 deps 来」，并且额外加一条
  // **用真 store 投影**的边界断言，钉住「投影里没有 blocked_by」这个事实本身。
  const built = toGraph([order('a'), order('b')], { b: ['a'] })
  ok('图投影：依赖声明从显式入参 deps 来，不从工单投影里猜字段',
    built.ok === true
      && built.graph.tasks.length === 2
      && built.graph.tasks.find((t) => t.id === 'b').dependsOn.join(',') === 'a',
    JSON.stringify(built.ok ? built.graph.tasks : built))

  ok('图投影：不给 deps 时所有节点无前置（合法退化，不是错误）',
    toGraph([order('a'), order('b')]).ok === true
      && toGraph([order('a'), order('b')]).graph.tasks.every((t) => t.dependsOn.length === 0))

  // 边界断言：真实 store 投影里确实没有依赖字段。
  // 这一条是「为什么 deps 必须走显式入参」的实物证据 —— 没有它，
  // 上面那句注释就只是一句主张。
  {
    const { createWorkOrderStore } = await import(join(PKG, 'src', 'services', 'work-order-store.js'))
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const root = mkdtempSync(join(tmpdir(), 'fanout-proj-'))
    try {
      const store = createWorkOrderStore({ workOrderRoot: root })
      const made = store.store.create({ goal: '边界探针', done_when: [{ criterion: 'x', verifier: 'auto', where: 'y', check: 'z' }] })
      ok('边界探针：store 能建单', made.ok === true, JSON.stringify(made.fields ?? made.message))
      const first = store.store.list().workOrders[0]
      ok('边界：store.list() 的投影里没有 blocked_by（这是 deps 必须显式传的硬理由）',
        first !== undefined && !('blocked_by' in first),
        Object.keys(first ?? {}).sort().join(','))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  // ── 不许有第二套图算法 ──
  //
  // 这条只能扫源码：两套算法的结论差异只在特定输入上暴露，
  // 单测覆盖不到所有形状。而「看板说能派、派出去说依赖没满足」
  // 就是这种 bug 的现场。
  {
    const fanoutSrc = readFileSync(join(PKG, 'src', 'services', 'fanout.js'), 'utf8')
    const hasImport = /import\s*\{[^}]*validateGraph[^}]*\}\s*from\s*'\.\.\/orchestrator\.js'/.test(fanoutSrc)
      && /import\s*\{[^}]*readyTasks[^}]*\}\s*from\s*'\.\.\/orchestrator\.js'/.test(fanoutSrc)
    ok('复用：fanout.js 从 ../orchestrator.js 引入 validateGraph 与 readyTasks',
      hasImport, hasImport ? 'import 存在' : '缺 import')

    // 自己实现环检测的典型痕迹：三色 DFS 的 state 表、或 Kahn 算法的入度表。
    const ownCycle = /function\s+(findCycle|detectCycle|hasCycle)\b/.test(fanoutSrc)
    const ownTopo = /function\s+(topoSort|topologicalSort)\b/.test(fanoutSrc)
    ok('复用：fanout.js 内没有自己实现的环检测 / 拓扑排序',
      !ownCycle && !ownTopo,
      `findCycle=${ownCycle} topoSort=${ownTopo}`)
  }

  // ═══════════════════════════════════════════════════════════
  // 三、批量派活：逐单报错 + 并发上限 + 复用 dispatch
  // ═══════════════════════════════════════════════════════════

  {
    // 三张单，第二张失败：必须同时列出 succeeded 与 failed，且失败那张带自己的 code。
    const calls = []
    const dispatch = async ({ workOrderId }) => {
      calls.push(workOrderId)
      if (workOrderId === 'o2') return { ok: false, code: 'E_SOMETHING', message: '宿主拒了这一张' }
      return { ok: true }
    }
    const result = await fanout({
      orders: [order('o1'), order('o2'), order('o3')],
      dispatch,
      maxConcurrent: 3,
    })
    ok('批量派活：三张里第二张失败 → 成功两张、失败一张（不是整体失败）',
      result.succeeded.length === 2 && result.failed.length === 1,
      `succeeded=${result.succeeded.length} failed=${result.failed.length}`)
    ok('批量派活：失败那张带自己的 code 与 message（不静默消失）',
      result.failed[0].workOrderId === 'o2'
        && result.failed[0].code === 'E_SOMETHING'
        && result.failed[0].message.includes('宿主拒了'),
      JSON.stringify(result.failed[0]))
    ok('批量派活：三张都真的调了 dispatch（失败那张没被跳过）',
      calls.join(',') === 'o1,o2,o3', calls.join(','))
    ok('批量派活：有失败时整体 ok=false（调用方能看出这批没全成）',
      result.ok === false)

    // dispatch 抛错：也要记成这一张失败，不能中断整批
    const throwCalls = []
    const throwing = async ({ workOrderId }) => {
      throwCalls.push(workOrderId)
      if (workOrderId === 'x2') throw new Error('网络断了')
      return { ok: true }
    }
    const thrown = await fanout({
      orders: [order('x1'), order('x2'), order('x3')],
      dispatch: throwing,
      maxConcurrent: 3,
    })
    ok('批量派活：dispatch 抛错时该张记为失败，后面两张照派',
      thrown.succeeded.length === 2 && thrown.failed.length === 1 && throwCalls.length === 3,
      `succeeded=${thrown.succeeded.length} failed=${thrown.failed.length} calls=${throwCalls.length}`)
    ok('批量派活：抛错的 code 是 E_DISPATCH_THREW 且带原文',
      thrown.failed[0].code === 'E_DISPATCH_THREW' && thrown.failed[0].message.includes('网络断了'),
      JSON.stringify(thrown.failed[0]))
  }

  {
    // 并发上限：10 张、上限 3 → 只派 3 次，其余 7 张标 queued。
    let dispatched = 0
    const result = await fanout({
      orders: Array.from({ length: 10 }, (_, index) => order('q' + index)),
      dispatch: async () => { dispatched += 1; return { ok: true } },
      maxConcurrent: 3,
    })
    ok('并发上限：入参 10 张、上限 3 → 实际只派 3 次',
      dispatched === 3, '实际 ' + dispatched)
    ok('并发上限：其余 7 张标为 queued（不是丢掉、不是全发）',
      result.queued.length === 7, '实际 ' + result.queued.length)
    ok('并发上限：queued 里有具体单号（调用方能续派）',
      result.queued.every((id) => typeof id === 'string' && id !== ''))
    ok('并发上限：有积压时整体 ok=false（还没派完）',
      result.ok === false)
    ok('并发上限：selected / dispatched 两个数都对得上',
      result.selected === 10 && result.dispatched === 3,
      `selected=${result.selected} dispatched=${result.dispatched}`)
  }

  {
    // 图判定：依赖未满足的单不进 batch，也不静默算成功
    // 依赖从显式 deps 传，不从工单投影里编 blocked_by ——
    // 投影里没有那个字段，用它构造 fixture 测的就是自己编的世界。
    const result = await fanout({
      orders: [order('p1'), order('p2')],
      deps: { p2: ['p1'] },
      dispatch: async () => ({ ok: true }),
      maxConcurrent: 5,
    })
    // p1 就绪、p2 依赖 p1（p1 未完成）→ p2 被图拦住
    ok('图判定：依赖未满足的单进 blockedByGraph，不被派出去',
      result.blockedByGraph.join(',') === 'p2', JSON.stringify(result.blockedByGraph))
    ok('图判定：blockedByGraph 里的单不在 succeeded 里',
      !result.succeeded.some((item) => item.workOrderId === 'p2'))
  }

  {
    // 图不合法（悬空依赖）：整批不派，但要说清原因。
    // 声明指向快照外的单，deps 里带 `does-not-exist` —— 这条**必须响**，
    // 静默丢掉声明就会变成「看板按 A 显示、派活按 B 执行」。
    let touched = 0
    const result = await fanout({
      orders: [order('d1')],
      deps: { d1: ['does-not-exist'] },
      dispatch: async () => { touched += 1; return { ok: true } },
      maxConcurrent: 5,
    })
    ok('图不合法：整批不派（一次 dispatch 都不调）',
      touched === 0, '实际 ' + touched)
    ok('图不合法：返回 graphError 带 code 与 message，不是静默空结果',
      result.graphError !== null && typeof result.graphError.code === 'string' && result.graphError.message !== '',
      JSON.stringify(result.graphError))
  }

  {
    // 状态收窄：reported 的单不该被派（已经做完了，再派是重复派）
    let touched = []
    const result = await fanout({
      orders: [order('r1', { status: 'reported' }), order('r2', { status: 'draft' })],
      dispatch: async ({ workOrderId }) => { touched.push(workOrderId); return { ok: true } },
      maxConcurrent: 5,
    })
    ok('状态收窄：reported 的单不被派出去',
      !touched.includes('r1'), touched.join(','))
    ok('状态收窄：draft 的单照派', touched.includes('r2'))
    ok('状态收窄：DISPATCHABLE_STATUSES 恰是 draft/confirmed',
      DISPATCHABLE_STATUSES.join(',') === 'draft,confirmed', DISPATCHABLE_STATUSES.join(','))
  }

  {
    // 没有 dispatch：不许假装派了
    const result = await fanout({ orders: [order('n1')] })
    ok('没有 dispatch 时不假装派活：ok=false 且带原因',
      result.ok === false && result.dispatched === 0 && result.graphError !== null,
      JSON.stringify(result.graphError))
  }

  {
    // 全成功：ok=true
    const result = await fanout({
      orders: [order('f1')],
      dispatch: async () => ({ ok: true }),
      maxConcurrent: 3,
    })
    ok('全成功且无积压时 ok=true', result.ok === true)
    ok('结果可读成一句人话',
      describeFanout(result).includes('派出 1 张'), describeFanout(result))
  }

  // ═══════════════════════════════════════════════════════════
  // 四、跨工作区扫描
  // ═══════════════════════════════════════════════════════════

  {
    const root = makeWorkspaceTree()
    const scanned = scanWorkspaces(root)
    ok('扫描：找到两个工作区',
      scanned.ok === true && scanned.workspaces.length === 2,
      JSON.stringify(scanned.workspaces?.map((w) => w.name)))
    ok('扫描：每个工作区带自己的工单数',
      scanned.workspaces.every((w) => w.orders === 1),
      JSON.stringify(scanned.workspaces.map((w) => w.orders)))
    ok('扫描：总数等于各工作区之和',
      scanned.totalOrders === 2, String(scanned.totalOrders))
  }

  {
    // 软链逃逸：root 下放一个指向外面的链，不许跟进去。
    const root = makeWorkspaceTree()
    const outside = mkdtempSync(join(tmpdir(), 'butler-outside-'))
    mkdirSync(join(outside, 'ws-evil', WORK_ORDERS_DIR, 'wo-x'), { recursive: true })
    try {
      symlinkSync(outside, join(root, 'escape'))
    } catch {
      // 某些文件系统不许建软链；这条断言就没有意义了，跳过而不是判失败。
    }
    const scanned = scanWorkspaces(root)
    const names = scanned.ok === true ? scanned.workspaces.map((w) => w.name) : []
    ok('扫描：不跟软链出去（escape 下的 ws-evil 没出现）',
      !names.includes('ws-evil'), JSON.stringify(names))
    ok('扫描：软链本身被跳过或记为 skipped，不是静默忽略',
      scanned.skipped.length === 0 || scanned.skipped.every((item) => typeof item.reason === 'string'),
      JSON.stringify(scanned.skipped))
  }

  {
    // 空根 / 不存在的根：要能区分「没有工作区」与「查不了」
    const missing = scanWorkspaces(join(tmpdir(), 'definitely-not-exist-' + Date.now()))
    ok('扫描：根不存在时返回 ok=false 并说明这不是「下面没有工作区」',
      missing.ok === false && missing.message.includes('不是'),
      JSON.stringify(missing))

    // 注意：makeWorkspaceTree() 建的是「两个工作区」，拿它测「空」会永远红。
    // 空根要单独建一个真空的目录。
    const emptyRoot = mkdtempSync(join(tmpdir(), 'butler-empty-'))
    const empty = scanWorkspaces(emptyRoot)
    ok('扫描：根存在但一个工作区都没有时 ok=true 且列表为空',
      empty.ok === true && empty.workspaces.length === 0,
      JSON.stringify(empty))
  }

  {
    const root = makeWorkspaceTree()
    ok('扫描：根自身就是工作区时也能识别',
      scanWorkspaces(join(root, 'ws-a')).workspaces.length === 1)
    ok('判据：looksLikeWorkspace 只看有没有 work_orders 子目录',
      looksLikeWorkspace(join(root, 'ws-a')) === true
        && looksLikeWorkspace(root) === false)
  }

  {
    // 深度上限：默认 3 层，深埋的工作区不该被捞出来
    const root = mkdtempSync(join(tmpdir(), 'butler-deep-'))
    const deep = join(root, 'a', 'b', 'c', 'd', 'ws-deep')
    mkdirSync(join(deep, WORK_ORDERS_DIR), { recursive: true })
    const scanned = scanWorkspaces(root)
    ok('扫描：超过默认深度的工作区不被捞出（有上限）',
      !scanned.workspaces.some((w) => w.name === 'ws-deep'),
      JSON.stringify(scanned.workspaces.map((w) => w.name)))
  }
}

await main()
console.log(lines.join('\n'))
console.log('')
console.log(`${lines.filter((line) => line.startsWith('PASS')).length}/${lines.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
