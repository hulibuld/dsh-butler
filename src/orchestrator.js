/**
 * 编排器：只做三件事——任务图构建、依赖就绪判定、把任务交给宿主既有接口。
 *
 * 明确不做（captain 约束 2 / 任务书 §二.2）：
 *   - 不实现队列、不重试、定时器、子进程
 *   - 不自己轮询进度；进度只由宿主终态报告或用户提问触发读取
 */

import { CODES, fail } from './lib/errors.js'
import { membersFor } from './members.js'
import { STAGE_ARTIFACTS } from './stages.js'

/**
 * 标准 DAG 的依赖形状。assignee 由成员编制决定，不在这里写死人名。
 */
const DAG = Object.freeze([
  { id: 'T1', subject: '调研 GitHub 同类插件', stage: 'T1', dependsOn: [] },
  { id: 'T2', subject: '调研 npm 同类包与可复用实现', stage: 'T2', dependsOn: [] },
  { id: 'T3', subject: '定两插件架构与骨架文件', stage: 'T3', dependsOn: ['T1', 'T2'] },
  { id: 'T4', subject: '实现插件核心（service / tools / effects）', stage: 'T4', dependsOn: ['T3'] },
  { id: 'T5', subject: '实现命令、配置与装配', stage: 'T5', dependsOn: ['T3'] },
  { id: 'T6', subject: '契约合规审查', stage: 'T6', dependsOn: ['T4', 'T5'], kind: 'review' },
  { id: 'T7', subject: '代码质量审查', stage: 'T7', dependsOn: ['T4', 'T5'], kind: 'review' },
  { id: 'T8', subject: '文档与交付审查', stage: 'T8', dependsOn: ['T4', 'T5'], kind: 'review' },
  { id: 'T9', subject: '榨问审查', stage: 'T9', dependsOn: ['T6', 'T7', 'T8'], kind: 'review' },
  { id: 'T10', subject: '按 findings 修复', stage: 'T10', dependsOn: ['T9'], kind: 'repair' },
  { id: 'T11', subject: 'round 2 复审', stage: 'T11', dependsOn: ['T10'], kind: 'review' },
])

const STAGE_TO_OWNER = new Map(STAGE_ARTIFACTS.map((artifact) => [artifact.stage, artifact.owner]))

/**
 * 每档编制自己声明的角色归并。不是静默改派：哪一档缺哪个角色，在这里写明归到谁。
 * 精简档把三审与榨问都归到单一 reviewer，扩容档把四审归到 reviewer（第 7 人只管 client）。
 */
const OWNER_ALIASES = Object.freeze({
  standard: {},
  slim: {
    'recon-github': 'recon',
    'recon-npm': 'recon',
    'maker-core': 'maker',
    'maker-shell': 'maker',
    'contract-reviewer': 'reviewer',
    'quality-reviewer': 'reviewer',
    'doc-reviewer': 'reviewer',
    interrogator: 'reviewer',
  },
  scaled: {
    'contract-reviewer': 'reviewer',
    'quality-reviewer': 'reviewer',
    'doc-reviewer': 'reviewer',
    interrogator: 'reviewer',
  },
})

/**
 * 按档位解析某阶段的归属成员；解析不出来返回 undefined（由调用方报错，不猜）。
 *
 * @param {string} template
 * @param {string} stage
 * @param {{ members: Array<{name: string}> }} roster
 * @returns {string | undefined}
 */
function ownerFor(template, stage, roster) {
  const direct = STAGE_TO_OWNER.get(stage)
  const aliased = OWNER_ALIASES[template]?.[direct] ?? direct
  if (!aliased) return undefined
  const names = new Set(roster.members.map((member) => member.name))
  return names.has(aliased) ? aliased : undefined
}

/**
 * 建图。成员名取自编制，产物与验收取自阶段表——两处都不在这里重写。
 *
 * @param {'standard'|'slim'|'scaled'} template
 * @param {number} maxMembers
 * @returns {{ ok: true, graph: { template: string, tasks: object[] } } | { ok: false, code: string, message: string }}
 */
export function buildTaskGraph(template = 'standard', maxMembers = 3) {
  const roster = membersFor(template, maxMembers)
  if (!roster.ok) return roster

  const names = new Set(roster.members.map((member) => member.name))
  const tasks = DAG.map((task) => {
    const artifact = STAGE_ARTIFACTS.find((entry) => entry.stage === task.stage)
    const assignee = ownerFor(template, task.stage, roster) ?? ''
    return {
      id: task.id,
      subject: task.subject,
      stage: task.stage,
      assignee,
      dependsOn: [...task.dependsOn],
      kind: task.kind ?? 'work',
      artifact: artifact?.file ?? '',
      acceptance: artifact?.acceptance ?? '',
    }
  })

  const graph = { template, tasks }
  const validated = validateGraph(graph)
  if (!validated.ok) return validated

  // 编制里没有这个成员名时，不静默改派：报出来让人改编制或改阶段表。
  const unknown = tasks.filter((task) => !names.has(task.assignee))
  if (unknown.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '任务图的 assignee 不在成员编制里。', {
      fields: unknown.map((task) => ({ path: `${task.id}.assignee`, problem: `编制里没有 ${task.assignee}` })),
    })
  }

  return { ok: true, graph }
}

/**
 * 图自检：id 唯一、依赖存在、无环。
 *
 * @param {{ tasks: object[] }} graph
 * @returns {{ ok: true } | { ok: false, code: string, message: string, fields?: object[], cycle?: string[] }}
 */
export function validateGraph(graph) {
  const tasks = graph?.tasks ?? []
  const ids = new Set()
  const problems = []

  for (const task of tasks) {
    if (!task.id) problems.push({ path: 'task.id', problem: '缺 id' })
    else if (ids.has(task.id)) problems.push({ path: task.id, problem: 'id 重复' })
    ids.add(task.id)
  }

  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!ids.has(dependency)) problems.push({ path: `${task.id}.dependsOn`, problem: `依赖不存在：${dependency}` })
    }
  }

  if (problems.length > 0) return fail(CODES.TASK_CONTRACT_INVALID, '任务图不合法。', { fields: problems })

  const cycle = findCycle(tasks)
  if (cycle) return fail(CODES.DEPENDENCY_CYCLE, `任务图有环：${cycle.join(' → ')}`, { cycle })

  return { ok: true }
}

/**
 * 三色 DFS 找环，返回环上的 id 序列。
 *
 * @param {object[]} tasks
 * @returns {string[] | undefined}
 */
function findCycle(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const state = new Map()
  const stack = []

  const visit = (id) => {
    const current = state.get(id) ?? 0
    if (current === 1) return [...stack.slice(stack.indexOf(id)), id]
    if (current === 2) return undefined
    state.set(id, 1)
    stack.push(id)
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      const found = visit(dependency)
      if (found) return found
    }
    stack.pop()
    state.set(id, 2)
    return undefined
  }

  for (const task of tasks) {
    const found = visit(task.id)
    if (found) return found
  }
  return undefined
}

/**
 * 依赖就绪判定：依赖全部完成、自己尚未完成的那些任务。
 *
 * 只做判定，不执行、不排队、不重试。
 *
 * @param {{ tasks: object[] }} graph
 * @param {Iterable<string>} [doneIds]
 * @returns {{ ok: true, ready: object[], blocked: string[] } | { ok: false, code: string, message: string, fields?: object[] }}
 */
export function readyTasks(graph, doneIds = []) {
  const done = new Set(doneIds)
  const tasks = graph?.tasks ?? []
  const problems = []
  const ready = []
  const blocked = []

  for (const task of tasks) {
    if (done.has(task.id)) continue
    const missing = (task.dependsOn ?? []).filter((dependency) => !done.has(dependency))
    if (missing.length === 0) ready.push(task)
    else blocked.push(task.id)
    const unknown = missing.filter((dependency) => !tasks.some((candidate) => candidate.id === dependency))
    if (unknown.length > 0) problems.push({ path: `${task.id}.dependsOn`, problem: `依赖不存在：${unknown.join('、')}` })
  }

  if (problems.length > 0) return fail(CODES.TASK_CONTRACT_INVALID, '就绪判定发现悬空依赖。', { fields: problems })
  return { ok: true, ready, blocked }
}

/**
 * 派活请求的唯一适配器在 `src/host/task-request.js`（四键 CreateTeamTaskRequest + 断言）。
 *
 * 这里只做 re-export，不保留第二份实现：桥路径、非桥路径、测试与诊断都拿同一份，
 * 否则「两边字段不一致」这类问题会随副本数量一起长回来。
 *
 * `toAgentTeamsRequest` 保留原名与 `dependencies` / `assignee` 两个本地字段，
 * 给测试与诊断用；**真派活用 `buildTaskRequest().request`（严格四键）**。
 */
export { buildTaskRequest, toAgentTeamsRequest, describeTask, assertTaskRequest, subjectFor } from './host/task-request.js'
