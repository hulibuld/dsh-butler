#!/usr/bin/env node
/**
 * 状态机「表」的内容级判据 —— 只看结构，不看格式。
 *
 * 出自 t35 的 F3：t28 声称「store 与状态机零改动」，但支撑它的是**文件级 sha256**，
 * 而验收要的是**内容级 hash**。结论对、证据形状不对，两者要分开报。
 * 详细判据形状与回归矩阵见 `插件对标研究/dsh-butler-v2/TRANSITIONS-内容级判据.md`。
 *
 * ══ 为什么需要它 ══
 *
 * 要回答的问题是：**状态机有没有被悄悄加了一条边？**
 * 状态机加一条边 = 多出一条依赖路径，而这个后果在测试里几乎不会露头
 * （新增边通常只表示「以前拒绝的迁移现在允许了」，没有任何断言会红）。
 *
 * 三种判据的强弱：
 *
 *   文件级 sha256      注释改一个标点就红；把表拆到别的文件就漏。
 *                      它证明的是「这个文件没变」，不是「这张表没变」。
 *   内容级 hash        「变了」，但不告诉你哪里变。等于只说「有问题」。
 *   逐键逐边 diff      「哪个状态的哪条边多了/少了」。这是唯一能修的那种。
 *
 * 所以本脚本的核心不是 hash，是 `diffEdges()` —— hash 只用来做一次快速相等判断。
 *
 * ══ 用法 ══
 *
 *   # 1. 动手之前：建立基线（事后补记的基线不算证据，脚本不阻止你，但要知道它无效）
 *   node check-transitions-diff.mjs --write ../../插件对标研究/dsh-butler-v2/transitions-baseline.json
 *
 *   # 2. 任意时刻：比对
 *   node check-transitions-diff.mjs --baseline ../../插件对标研究/.../transitions-baseline.json
 *   # exit 0 = 逐条相等 / exit 1 = 有差异（会逐条列出）/ exit 2 = 基线缺失或不可读
 *
 *   # 3. 只看当前值
 *   node check-transitions-diff.mjs
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 脚本所在目录 —— 默认基线放在它旁边。 */
const HERE_DIR = dirname(fileURLToPath(import.meta.url))
const HERE_DEFAULT_BASELINE = resolve(HERE_DIR, 'transitions-baseline.json')

/**
 * 哪些表是「集合语义」——它们的数组顺序没有意义，比对前要排序。
 *
 * 为什么必须单列：`STATUSES` 是 `Object.keys(TRANSITIONS)` 派生出来的。
 * 有人把两行状态的书写顺序换一下（语义零变化），`STATUSES` 的数组顺序就会跟着变。
 * 不排序的话，一个纯格式改动会报成「契约被改」，而那正是本仓吃过亏的假警报。
 *
 * 反过来 `TRANSITIONS` / `PROMOTERS` 的**值**（出边数组）不能排序：
 * 出边顺序被改动虽然是语义无差别，但值得单独报（见 `movedEdges`），不该被吃掉。
 */
export const SET_SEMANTIC_TABLES = Object.freeze([
  'STATUSES',
  'TERMINAL_STATUSES',
  'PROMOTER_IDENTITIES',
])

/**
 * 规范化：对象键排序；集合语义的表排序；其余数组保持顺序。
 * @param {unknown} value
 * @param {boolean} [sortArrays]
 * @returns {unknown}
 */
export function normalize(value, sortArrays = false) {
  if (Array.isArray(value)) {
    const items = value.map((item) => normalize(item, sortArrays))
    return sortArrays ? [...items].sort() : items
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = normalize(value[key], sortArrays)
    return out
  }
  return value
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function contentHash(value, sortArrays = false) {
  return createHash('sha256').update(JSON.stringify(normalize(value, sortArrays))).digest('hex')
}

/**
 * 一把「边」摊平成可比较的字符串集合。
 *
 * `TRANSITIONS` 的形状是 `{ from: [to, ...] }`，它的每条边天然是 `"from->to"`。
 * 摊平之后 diff 就是两个集合的差，能精确说出「多了哪条」。
 *
 * @param {Record<string, string[]>} transitions
 * @returns {Set<string>}
 */
export function edgeSet(transitions) {
  const edges = new Set()
  for (const [from, targets] of Object.entries(transitions ?? {})) {
    for (const to of targets ?? []) edges.add(`${from}->${to}`)
  }
  return edges
}

/**
 * 逐条比对两张表，返回人能直接照修的结果。
 *
 * 这是本脚本存在的理由（队长要求第 4 条）：**不能只报 hash 不同**。
 *
 * @param {Record<string, string[]>} before
 * @param {Record<string, string[]>} after
 * @returns {{ same: boolean, addedEdges: string[], removedEdges: string[], addedStates: string[], removedStates: string[], movedEdges: {edge: string, fromIndex: number, toIndex: number}[] }}
 */
export function diffEdges(before, after) {
  const beforeStates = new Set(Object.keys(before ?? {}))
  const afterStates = new Set(Object.keys(after ?? {}))

  const addedStates = [...afterStates].filter((state) => !beforeStates.has(state)).sort()
  const removedStates = [...beforeStates].filter((state) => !afterStates.has(state)).sort()

  const beforeEdges = edgeSet(before)
  const afterEdges = edgeSet(after)
  const addedEdges = [...afterEdges].filter((edge) => !beforeEdges.has(edge)).sort()
  const removedEdges = [...beforeEdges].filter((edge) => !afterEdges.has(edge)).sort()

  // 出边集合相同但**顺序**变了：语义上无差别，但可能是有人在复制粘贴时动了顺序，
  // 值得报出来但不该判失败。单独一栏。
  const movedEdges = []
  for (const state of beforeStates) {
    if (!afterStates.has(state)) continue
    const a = before[state] ?? []
    const b = after[state] ?? []
    if (a.length !== b.length) continue
    if (a.join('\u0000') === b.join('\u0000')) continue
    if ([...a].sort().join('\u0000') !== [...b].sort().join('\u0000')) continue
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        movedEdges.push({ edge: `${state}->${a[i]}`, fromIndex: i, toIndex: b.indexOf(a[i]) })
        break
      }
    }
  }

  return {
    same: addedStates.length === 0 && removedStates.length === 0
      && addedEdges.length === 0 && removedEdges.length === 0,
    addedEdges,
    removedEdges,
    addedStates,
    removedStates,
    movedEdges,
  }
}

/**
 * 差异 → 人话。一句话能说清「该去改哪里」。
 * @param {ReturnType<typeof diffEdges>} diff
 * @returns {string}
 */
export function describeDiff(diff) {
  if (diff.same) {
    return diff.movedEdges.length === 0
      ? '逐条相等：状态集合与每条出边都没变。'
      : `边集合相等，但 ${diff.movedEdges.length} 个状态的出边顺序变了（语义无差别，可能是复制粘贴所致）。`
  }
  const parts = []
  if (diff.addedStates.length > 0) parts.push(`新增状态 ${diff.addedStates.join('、')}`)
  if (diff.removedStates.length > 0) parts.push(`删掉状态 ${diff.removedStates.join('、')}`)
  if (diff.addedEdges.length > 0) parts.push(`新增 ${diff.addedEdges.length} 条边：${diff.addedEdges.join('、')}`)
  if (diff.removedEdges.length > 0) parts.push(`删掉 ${diff.removedEdges.length} 条边：${diff.removedEdges.join('、')}`)
  return parts.join('；')
}

/**
 * 从状态机模块取要盯的表。加表就加一行；改名字等于让旧基线失效。
 * @param {string} pkgRoot
 */
async function loadSnapshot(pkgRoot) {
  const mod = await import(resolve(pkgRoot, 'src/core/state-machine.js'))
  return {
    STATE_MACHINE_VERSION: mod.STATE_MACHINE_VERSION,
    TRANSITIONS: mod.TRANSITIONS,
    PROMOTERS: mod.PROMOTERS,
    STATUSES: mod.STATUSES,
    TERMINAL_STATUSES: mod.TERMINAL_STATUSES,
    PROMOTER_IDENTITIES: mod.PROMOTER_IDENTITIES,
    TIME_THRESHOLDS: mod.TIME_THRESHOLDS,
  }
}

/**
 * 库入口：给 `run-acceptance.mjs` 调。
 *
 * 与 `main()` 的分工：`main()` 管命令行参数、退出码与人话输出；
 * 这个函数只回答「有没有变」并给出可直接进验收报告的一句证据。
 *
 * **没有基线时判失败，不判跳过。** 理由：基线不在盘上意味着这条判据
 * 无法判断「状态机有没有被悄悄加边」，而这正是它存在的唯一目的。
 * 判跳过会让人以为「验过了」，那是本仓反复出现的缺陷形态
 * （跳过与通过与不合格同形）。
 *
 * @param {string} pkgRoot 被测包根目录
 * @param {string} baselinePath 基线 JSON 的绝对路径
 * @returns {Promise<{ok: boolean, evidence: string}>}
 */
export async function checkTransitions(pkgRoot, baselinePath) {
  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      evidence: '基线缺失：' + baselinePath + '（判据无法判断有没有被加边，按失败计，不判跳过）',
    }
  }
  let baseline
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
  } catch (error) {
    return { ok: false, evidence: '基线不可解析：' + (error && error.message ? error.message : String(error)) }
  }

  const snapshot = await loadSnapshot(pkgRoot)
  const diff = diffEdges(baseline.tables && baseline.tables.TRANSITIONS, snapshot.TRANSITIONS)
  const promotersBefore = baseline.tables && baseline.tables.PROMOTERS ? baseline.tables.PROMOTERS : {}
  const promoterEdgesBefore = new Set(Object.keys(promotersBefore))
  const promoterEdgesAfter = new Set(Object.keys(snapshot.PROMOTERS))
  const addedPromoters = [...promoterEdgesAfter].filter((edge) => !promoterEdgesBefore.has(edge))
  const removedPromoters = [...promoterEdgesBefore].filter((edge) => !promoterEdgesAfter.has(edge))
  const changedPromoters = []
  for (const edge of promoterEdgesBefore) {
    if (!promoterEdgesAfter.has(edge)) continue
    const a = [...(promotersBefore[edge] || [])].sort().join(',')
    const b = [...(snapshot.PROMOTERS[edge] || [])].sort().join(',')
    if (a !== b) changedPromoters.push(edge)
  }

  const edgeCount = edgeSet(snapshot.TRANSITIONS).size
  const stateCount = Object.keys(snapshot.TRANSITIONS || {}).length

  const problems = []
  if (!diff.same) problems.push(describeDiff(diff))
  if (addedPromoters.length > 0) problems.push('PROMOTERS 新增 ' + addedPromoters.length + ' 条：' + addedPromoters.join('、'))
  if (removedPromoters.length > 0) problems.push('PROMOTERS 删除 ' + removedPromoters.length + ' 条：' + removedPromoters.join('、'))
  if (changedPromoters.length > 0) problems.push('PROMOTERS 身份变更 ' + changedPromoters.length + ' 条：' + changedPromoters.join('、'))

  if (problems.length > 0) {
    return {
      ok: false,
      evidence: '状态机契约被改动：' + problems.join('；') + '（如属有意改动，重建基线并写明理由）',
    }
  }
  const moved = diff.movedEdges.length > 0 ? '；' + diff.movedEdges.length + ' 个状态出边顺序变了（语义无差别）' : ''
  return {
    ok: true,
    evidence: stateCount + ' 态 / ' + edgeCount + ' 条边 / PROMOTERS ' + promoterEdgesAfter.size + ' 条，与基线逐条相等' + moved,
  }
}

async function main() {
  const args = process.argv.slice(2)
  const argv = (flag) => {
    const index = args.indexOf(flag)
    return index === -1 ? undefined : args[index + 1]
  }

  const pkgRoot = argv('--pkg') ? resolve(argv('--pkg')) : process.cwd()
  if (!existsSync(resolve(pkgRoot, 'src/core/state-machine.js'))) {
    console.error(`不像 dsh-butler 的仓库根：${pkgRoot}`)
    console.error('请在 plugins/dsh-butler 下跑，或用 --pkg 指定。')
    process.exit(2)
  }

  const snapshot = await loadSnapshot(pkgRoot)
  const hashes = {}
  for (const [name, value] of Object.entries(snapshot)) {
    hashes[name] = contentHash(value, SET_SEMANTIC_TABLES.includes(name))
  }

  const writeTo = argv('--write')
  if (writeTo !== undefined) {
    const payload = {
      _note: '零改动判据的基线。必须在被审的改动**之前**生成；事后补记不算证据。',
      _capturedFrom: pkgRoot,
      hashes,
      // 逐表按各自语义规范化后再存，保证「基线」与「比对」用同一口径。
      tables: Object.fromEntries(
        Object.entries(snapshot).map(([name, value]) => [name, normalize(value, SET_SEMANTIC_TABLES.includes(name))]),
      ),
    }
    writeFileSync(resolve(writeTo), JSON.stringify(payload, null, 2) + '\n')
    console.log(`已写入基线：${resolve(writeTo)}`)
    console.log('接下来任何时候都可以用 --baseline 指回它。')
    return
  }

  // 默认基线就在脚本旁边：让「不带参数跑一次」也有意义，
  // 否则没人记得传 --baseline，等于这条判据不存在。
  const baselinePath = argv('--baseline') !== undefined
    ? argv('--baseline')
    : resolve(HERE_DEFAULT_BASELINE)
  if (argv('--baseline') === undefined && !existsSync(resolve(HERE_DEFAULT_BASELINE))) {
    for (const [name, hash] of Object.entries(hashes).sort()) {
      console.log(`${hash}  ${name}`)
    }
    console.log('')
    console.log('（没给 --baseline，只打印当前值。要比对请看 --help 或文件头。）')
    return
  }

  const resolved = resolve(baselinePath)
  if (!existsSync(resolved)) {
    console.error(`基线文件不存在：${resolved}`)
    console.error('零改动的判据必须在动手之前建立。事后补记的基线不算证据。')
    process.exit(2)
  }

  const baseline = JSON.parse(readFileSync(resolved, 'utf8'))
  let changed = false

  // 1. TRANSITIONS 逐边 diff —— 核心
  const transitionsDiff = diffEdges(baseline.tables?.TRANSITIONS, snapshot.TRANSITIONS)
  if (!transitionsDiff.same) {
    changed = true
    console.error('TRANSITIONS 变了：')
    console.error(`  ${describeDiff(transitionsDiff)}`)
  }

  // 2. PROMOTERS 逐边 diff —— 同一条道理，它的键形如 "from->to"
  const promotersBefore = Object.fromEntries(
    Object.entries(baseline.tables?.PROMOTERS ?? {}).map(([edge, identities]) => [edge, identities]),
  )
  const promotersAfter = snapshot.PROMOTERS
  const promoterEdgesBefore = new Set(Object.keys(promotersBefore))
  const promoterEdgesAfter = new Set(Object.keys(promotersAfter))
  const addedPromoters = [...promoterEdgesAfter].filter((edge) => !promoterEdgesBefore.has(edge)).sort()
  const removedPromoters = [...promoterEdgesBefore].filter((edge) => !promoterEdgesAfter.has(edge)).sort()
  const changedPromoters = []
  for (const edge of promoterEdgesBefore) {
    if (!promoterEdgesAfter.has(edge)) continue
    const a = [...(promotersBefore[edge] ?? [])].sort().join(',')
    const b = [...(promotersAfter[edge] ?? [])].sort().join(',')
    if (a !== b) changedPromoters.push(`${edge}（${a || '空'} → ${b || '空'}）`)
  }
  if (addedPromoters.length > 0 || removedPromoters.length > 0 || changedPromoters.length > 0) {
    changed = true
    console.error('PROMOTERS 变了：')
    if (addedPromoters.length > 0) console.error(`  新增可推进的边 ${addedPromoters.length} 条：${addedPromoters.join('、')}`)
    if (removedPromoters.length > 0) console.error(`  删掉可推进的边 ${removedPromoters.length} 条：${removedPromoters.join('、')}`)
    if (changedPromoters.length > 0) console.error(`  推进者身份变了 ${changedPromoters.length} 条：${changedPromoters.join('；')}`)
  }

  // 3. 其余标量表：只说变了哪个，逐值比对
  for (const name of Object.keys(hashes).sort()) {
    if (name === 'TRANSITIONS' || name === 'PROMOTERS') continue
    const before = baseline.hashes?.[name]
    if (before === undefined) {
      changed = true
      console.error(`${name}：基线里没有这一项（新加的表？）`)
      continue
    }
    if (before !== hashes[name]) {
      changed = true
      console.error(`${name} 变了：${before.slice(0, 12)} → ${hashes[name].slice(0, 12)}`)
      console.error(`  基线值：${JSON.stringify(baseline.tables?.[name])}`)
      console.error(`  当前值：${JSON.stringify(snapshot[name])}`)
    }
  }

  if (changed) {
    console.error('')
    console.error('结论：状态机契约被改动过。逐条看上面对比，确认是有意的再更新基线。')
    process.exit(1)
  }

  if (transitionsDiff.movedEdges.length > 0) {
    console.log(`SAME（出边集合逐条相等；${transitionsDiff.movedEdges.length} 个状态的出边顺序变了，语义无差别）`)
    return
  }
  console.log('SAME：所有表逐条相等（状态集合、每条出边、序列化后 hash 全部一致）')
}

/**
 * 是否「被直接运行」而不是「被 import」。
 * 为什么需要：本脚本同时是命令（`node scripts/verify/check-transitions-diff.mjs`）
 * 与库（`run-acceptance.mjs` 里 `import` 它取 `checkTransitions`）。
 * 不区分的话，一次 import 就会跑一遍 main 并 process.exit，把验收进程带走。
 */
const invokedDirectly = process.argv[1] !== undefined
  && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)

if (invokedDirectly) {
  main().catch((error) => {
    console.error(error)
    process.exit(3)
  })
}
