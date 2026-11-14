/**
 * 派活请求的唯一适配器 —— 桥路径与非桥路径都必须从这里出。
 *
 * 宿主契约（取证：cordis_inspect_query({platform:"host",provider:"Service",
 * method:"listService",input:{service:"agentTeams"}})）：
 *
 *   createTask(caller: Agent, request: CreateTeamTaskRequest): Promise<TeamTaskView>
 *   interface CreateTeamTaskRequest {
 *     readonly subject: string
 *     readonly description: string
 *     readonly blockedBy?: readonly TeamTaskId[]
 *     readonly writeScopes?: readonly string[]
 *   }
 *
 * 只有这四个键。没有 assignee、没有 dependencies、没有 prompt ——
 * 旧实现往 createTask 里塞 `{id, subject, prompt, workOrderId}`，其中 prompt 恒 undefined，
 * 正文/依赖/写面全丢，任务发出去是一张空壳。这里把「本地任务 → 宿主请求」收成一份。
 *
 * 两个函数，职责不同，别混：
 *   buildTaskRequest()   → 严格四键 + 断言，给真宿主用
 *   toAgentTeamsRequest()→ 四键 + 本地调试用的 dependencies / assignee，给测试与诊断用
 */

import { CODES, fail } from '../lib/errors.js'

/** 宿主 `CreateTeamTaskRequest` 的全部键（多一个都不该发出去）。 */
export const TASK_REQUEST_KEYS = Object.freeze(['subject', 'description', 'blockedBy', 'writeScopes'])

/** 描述正文里必须出现的锚点：任务书号。对不上就说明拼装时把上下文丢了。 */
export const DESCRIPTION_ANCHOR = '任务书：'

/** 合法的 verifier：auto 可自动跑，human 要人看。 */
export const VERIFIERS = Object.freeze(['auto', 'human'])

/**
 * 把任务里的验收陈述归一成 done_when。
 *
 * 显式传了 context.doneWhen 就用它（那是任务书里逐条写好的）；没传时从
 * 任务的 acceptance 兜一条 human 项 —— 阶段表的 acceptance 本来就是给人看的，
 * 这样既不编造 auto 判据，也不让没有 done_when 的派活悄悄溜过去。
 *
 * @param {object} task
 * @param {{ doneWhen?: object[] }} context
 * @returns {object[]}
 */
export function normalizeDoneWhen(task, context = {}) {
  if (Array.isArray(context.doneWhen) && context.doneWhen.length > 0) return context.doneWhen
  const acceptance = String(task?.acceptance ?? '').trim()
  const subject = String(task?.subject ?? '').trim()
  const criterion = acceptance || subject || '（未写验收标准）'
  return [
    {
      criterion,
      verifier: 'human',
      where: String(task?.artifact ?? '').trim() || '（见阶段表）',
      check: acceptance || '人工确认产物存在且与目标一致',
    },
  ]
}

/**
 * 渲染 done_when：每条一行，criterion + verifier + where + check 都在。
 *
 * @param {object[]} doneWhen
 * @returns {string[]}
 */
export function renderDoneWhen(doneWhen) {
  if (!Array.isArray(doneWhen) || doneWhen.length === 0) return []
  return [
    '做到什么算完：',
    ...doneWhen.map((entry, index) => {
      const criterion = String(entry?.criterion ?? '').trim()
      const verifier = String(entry?.verifier ?? '').trim()
      const where = String(entry?.where ?? '').trim() || '—'
      const check = String(entry?.check ?? '').trim() || '—'
      return `  ${index + 1}. [${verifier}] ${criterion}（在哪：${where}；验什么：${check}）`
    }),
  ]
}

/**
 * 渲染 context_refs：每条一行，locator + digest 都在。
 *
 * @param {object[]} contextRefs
 * @returns {string[]}
 */
export function renderContextRefs(contextRefs) {
  if (!Array.isArray(contextRefs) || contextRefs.length === 0) return []
  return [
    '先看这些：',
    ...contextRefs.map((ref, index) => {
      const locator = String(ref?.locator ?? '').trim() || '（缺定位符）'
      const digest = String(ref?.digest ?? '').trim() || '（缺摘要）'
      return `  ${index + 1}. ${locator} —— ${digest}`
    }),
  ]
}

/**
 * 渲染 cancel_path：一行，只写 ref。
 *
 * @param {{ ref?: string } | null} cancelPath
 * @returns {string[]}
 */
export function renderCancelPath(cancelPath) {
  if (!cancelPath || typeof cancelPath !== 'object') return []
  const ref = String(cancelPath.ref ?? '').trim()
  return [`撤销：${ref || '（未给撤销路径）'}`]
}

/**
 * 以 `<task id> ` 开头的 subject 是回传任务号（`taskIdFromSubject`）的唯一依据，
 * 别改成纯标题，否则终态报告对不上账。
 */
export function subjectFor(task) {
  return `${task.id} ${task.subject}`
}

/**
 * 把一条本地任务翻成宿主请求体，并在发出前做断言。
 *
 * @param {object} task `{ id, subject, stage, kind, artifact, acceptance, dependsOn, assignee }`
 * @param {{ workOrderId: string, objective: string, writeScopes?: string[],
 *           doneWhen?: object[], contextRefs?: object[], cancelPath?: { kind?: string, ref?: string } }} context
 * @returns {{ ok: true, taskId: string, assignee: string, dependencies: string[],
 *             doneWhen: object[], contextRefs: object[], cancelPath: object | null, request: object }
 *          | { ok: false, code: string, message: string, fields?: object[] }}
 */
export function buildTaskRequest(task, context = {}) {
  const workOrderId = String(context.workOrderId ?? '').trim()
  const objective = String(context.objective ?? '').trim()

  const fields = []
  if (workOrderId === '') fields.push({ path: 'context.workOrderId', problem: '必须非空，任务的回程靠它' })
  if (objective === '') fields.push({ path: 'context.objective', problem: '必须非空，否则接活的人不知道要做什么' })
  if (!task || typeof task !== 'object') fields.push({ path: 'task', problem: '必须是任务对象' })
  else {
    if (String(task.id ?? '').trim() === '') fields.push({ path: 'task.id', problem: '必须非空' })
    if (String(task.subject ?? '').trim() === '') fields.push({ path: 'task.subject', problem: '必须非空' })
  }
  if (fields.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '派活请求的上下文不全，发出去别人也开不了工。', { fields })
  }

  const doneWhen = normalizeDoneWhen(task, context)
  const contextRefs = Array.isArray(context.contextRefs) ? context.contextRefs : []
  const cancelPath = context.cancelPath ?? null

  const description = describeTask(task, {
    workOrderId,
    objective,
    assignee: task.assignee,
    doneWhen,
    contextRefs,
    cancelPath,
  })
  const request = {
    subject: subjectFor(task),
    description,
    blockedBy: [...(task.dependsOn ?? [])].map(String),
    writeScopes: Array.isArray(context.writeScopes) ? context.writeScopes.map(String) : [],
  }

  const problems = assertTaskRequest(request, { doneWhen, writeScopes: context.writeScopes })
  if (problems.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '派活请求没通过自检，不发出去。', { fields: problems })
  }

  return {
    ok: true,
    taskId: String(task.id),
    assignee: String(task.assignee ?? ''),
    dependencies: [...(task.dependsOn ?? [])].map(String),
    doneWhen,
    contextRefs,
    cancelPath,
    request,
  }
}

/**
 * 任务正文。固定七行在前，验收/参考/撤销三段按需追加；`任务书：` 锚点必须在第一行。
 *
 * 为什么 assignee 要写进正文而不是请求键：宿主 `CreateTeamTaskRequest` 只有
 * subject / description / blockedBy / writeScopes 四个键，没有 assignee。
 * 但「谁接哪一片」不能丢 —— 丢了派出去的人不知道自己该干什么，队长也核对不了编制。
 * 所以它在正文里作为一行，同时仍以 `assignee` 字段返回给调用方做诊断。
 *
 * done_when / context_refs / cancel_path 同理：宿主请求没有这三个键，
 * 但它们正是「接活的人凭什么算做完」的依据，只能进正文，不能丢。
 *
 * @param {object} task
 * @param {{ workOrderId: string, objective: string, assignee?: string,
 *           doneWhen?: object[], contextRefs?: object[], cancelPath?: object | null }} context
 * @returns {string}
 */
export function describeTask(task, context) {
  const assignee = String(context.assignee ?? task?.assignee ?? '').trim()
  const extra = [
    ...renderDoneWhen(context.doneWhen),
    ...renderContextRefs(context.contextRefs),
    ...renderCancelPath(context.cancelPath),
  ]
  return [
    `${DESCRIPTION_ANCHOR}${context.workOrderId}`,
    `目标：${context.objective}`,
    `承接：${assignee === '' ? '（未指派）' : assignee}`,
    `阶段：${task.stage}（${task.kind}）`,
    `产物：${task.artifact || '（无固定产物）'}`,
    `验收：${task.acceptance || '（见阶段表）'}`,
    `写面：由成员契约约束，见 docs/交接.md §11`,
    ...extra,
  ].join('\n')
}

/**
 * 发出前的断言：正文非空、subject 带任务号、键不多不少、done_when 至少一条且带 verifier。
 *
 * @param {object} request
 * @param {{ doneWhen?: object[] }} [context]
 * @returns {object[]} 问题清单（空数组 = 通过）
 */
export function assertTaskRequest(request, context = {}) {
  const problems = []
  if (!request || typeof request !== 'object') return [{ path: 'request', problem: '必须是对象' }]

  const subject = String(request.subject ?? '').trim()
  const description = String(request.description ?? '').trim()

  if (subject === '') problems.push({ path: 'subject', problem: '必须非空' })
  if (description === '') problems.push({ path: 'description', problem: '必须非空，空正文等于没派活' })
  else if (!description.includes(DESCRIPTION_ANCHOR)) {
    problems.push({ path: 'description', problem: `必须含「${DESCRIPTION_ANCHOR}」锚点，否则对不上账` })
  }
  if (!Array.isArray(request.blockedBy)) problems.push({ path: 'blockedBy', problem: '必须是数组（可为空）' })
  if (!Array.isArray(request.writeScopes)) problems.push({ path: 'writeScopes', problem: '必须是数组（可为空）' })

  // 写面断言：调用方给了写面，请求里就必须有。空数组只在「本来就没写面」时合法。
  const expectedScopes = Array.isArray(context.writeScopes) ? context.writeScopes : null
  if (expectedScopes !== null && expectedScopes.length > 0 && Array.isArray(request.writeScopes) && request.writeScopes.length === 0) {
    problems.push({ path: 'writeScopes', problem: '调用方给了写面但请求里是空数组，写面约束会静默丢失' })
  }

  const doneWhen = Array.isArray(context.doneWhen) ? context.doneWhen : []
  if (doneWhen.length === 0) {
    problems.push({ path: 'context.doneWhen', problem: '至少要有 1 条 done_when，否则接活的人不知道做到什么算完' })
  } else {
    doneWhen.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') {
        problems.push({ path: `context.doneWhen[${index}]`, problem: '必须是对象' })
        return
      }
      if (String(entry.criterion ?? '').trim() === '') {
        problems.push({ path: `context.doneWhen[${index}].criterion`, problem: 'criterion 必须非空' })
      }
      const verifier = String(entry.verifier ?? '').trim()
      if (!VERIFIERS.includes(verifier)) {
        problems.push({ path: `context.doneWhen[${index}].verifier`, problem: `只接受 ${VERIFIERS.join(' / ')}` })
      }
      if (String(entry.where ?? '').trim() === '') {
        problems.push({ path: `context.doneWhen[${index}].where`, problem: 'where 必须非空（在哪验）' })
      }
      if (String(entry.check ?? '').trim() === '') {
        problems.push({ path: `context.doneWhen[${index}].check`, problem: 'check 必须非空（验什么）' })
      }
    })
  }

  const extra = Object.keys(request).filter((key) => !TASK_REQUEST_KEYS.includes(key))
  if (extra.length > 0) {
    problems.push({ path: 'request', problem: `宿主只认 ${TASK_REQUEST_KEYS.join(' / ')}，多了：${extra.join('、')}` })
  }

  return problems
}

/**
 * 兼容入口：四键之上再带 `dependencies` / `assignee`，给测试与诊断用。
 *
 * **不要拿它去调 createTask** —— 多出来的两个键宿主不认。派活用 `buildTaskRequest().request`。
 *
 * @param {object} task
 * @param {{ workOrderId: string, objective: string }} context
 * @returns {{ subject: string, description: string, dependencies: string[], assignee: string }}
 */
export function toAgentTeamsRequest(task, context = {}) {
  return {
    subject: subjectFor(task),
    description: describeTask(task, {
      workOrderId: String(context.workOrderId ?? ''),
      objective: String(context.objective ?? ''),
      assignee: task?.assignee,
    }),
    dependencies: [...(task.dependsOn ?? [])].map(String),
    assignee: String(task.assignee ?? ''),
  }
}
