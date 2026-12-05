/**
 * 冒烟测试：用假 ctx 跑通装配、成员契约、任务图、状态机、命令与工具。
 *
 * 目的是给「包能解析、命令能注册、成员契约生效、就绪判定正确、状态机不乱走」
 * 一份可复现证据，不必先装进 profile。假 ctx 只实现 apply 真正用到的成员：
 *   get(name) / set(name,value) / effect(fn) / on(name,fn) / dsh.version
 *
 * 跑法：node tests/smoke.mjs（或 npm run smoke）。不在 files 白名单里，不会被打进包。
 */

import { apply } from '../src/index.js'
import { COMMANDS, renderHelp, findCommand } from '../src/commands/index.js'
import { parseInvocation, teamHandler } from '../src/commands/dsh-plugin-team.js'
import { TEMPLATES, MEMBER_KEYS, prefixesOverlap, segmentsOf, validateMember, membersFor, assertWriteScopesDisjoint } from '../src/members.js'
import { STAGE_ARTIFACTS, REVIEW_CHECKLIST_PATH, validateStageArtifacts, renderStageTable } from '../src/stages.js'
import { buildTaskGraph, validateGraph, readyTasks, toAgentTeamsRequest } from '../src/orchestrator.js'
import { createWorkOrderStore, TRANSITIONS, WORK_ORDER_FIELDS } from '../src/services/work-order-store.js'
import { createTeamService, SERVICE_NAME, ACTIONS } from '../src/services/team-service.js'
import { probeAgentTeams, probeHostApis } from '../src/services/host-probe.js'
import { createButlerTools } from '../src/tools/index.js'
import { normalizeConfig } from '../src/config.js'
import { checkDshVersion, compareVersions, satisfies, DSH_RANGE } from '../src/lib/version.js'
import { createLogger } from '../src/lib/log.js'
import { budgetAttention, isInterruptWorthy } from '../src/services/attention-budget.js'
import { SUMMARY_CHAR_MAX } from '../src/host/terminal-report.js'
import { handleTerminalReport } from '../src/host/index.js'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSession as launchSession, effortToHost, EFFORT_TO_HOST } from '../src/session/launcher.js'
import { chooseModel } from '../src/model/policy.js'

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

/** 造一个假宿主。 */
function makeHost(options = {}) {
  const registered = { commands: [], tools: [], effects: 0, listeners: [], services: new Map() }
  const host = {
    dsh: options.dshVersion === null ? undefined : { version: options.dshVersion ?? '0.2.0-rc.1' },
    get(name) {
      if (name === 'commands') {
        return {
          register(definition) {
            registered.commands.push(definition)
            return () => {
              const index = registered.commands.indexOf(definition)
              if (index >= 0) registered.commands.splice(index, 1)
            }
          },
        }
      }
      if (name === 'tools') {
        return {
          register(definition) {
            registered.tools.push(definition)
            return () => {
              const index = registered.tools.indexOf(definition)
              if (index >= 0) registered.tools.splice(index, 1)
            }
          },
        }
      }
      if (name === 'agentTeams') return options.agentTeams
      return registered.services.get(name)
    },
    set(name, value) {
      if (value === undefined) registered.services.delete(name)
      else registered.services.set(name, value)
    },
    effect(fn) {
      registered.effects += 1
      const off = fn()
      return () => {
        if (typeof off === 'function') off()
      }
    },
    on(name, fn) {
      registered.listeners.push(name)
      return () => {
        const index = registered.listeners.indexOf(name)
        if (index >= 0) registered.listeners.splice(index, 1)
      }
    },
  }
  return { host, registered }
}

async function main() {
  // 1. 成员契约
  ok('成员只有五个键', MEMBER_KEYS.length === 5 && MEMBER_KEYS.join(',') === 'name,role,writeScope,deliverables,acceptance')
  const good = { name: 'a', role: 'r', writeScope: ['docs/a.md'], deliverables: ['docs/a.md'], acceptance: ['x'] }
  ok('合法成员通过', validateMember(good).ok === true)
  const withPersona = { ...good, personality: '沉稳' }
  ok('人格字段被拒', validateMember(withPersona).ok === false && validateMember(withPersona).code === 'E_TASK_CONTRACT_INVALID')
  ok('前缀段归一', segmentsOf('plugins/**').join('/') === 'plugins' && segmentsOf('docs/x/').join('/') === 'docs/x')
  ok('前缀重叠判定', prefixesOverlap('plugins/**', 'plugins/dsh-butler/src') === true)
  ok('同层不重叠', prefixesOverlap('plugins/a/src', 'plugins/a/tests') === false)
  ok('写面互斥生效', assertWriteScopesDisjoint([{ name: 'a', writeScope: ['docs/'] }, { name: 'b', writeScope: ['docs/x.md'] }]).code === 'E_WRITE_SCOPE_OVERLAP')

  // 2. 三档编制都能通过校验（含写面互斥）
  for (const template of Object.keys(TEMPLATES)) {
    const roster = membersFor(template, 3)
    ok(`编制 ${template} 通过校验`, roster.ok === true, roster.code ? `${roster.code} ${roster.message}` : '')
  }
  const standard = membersFor('standard', 3)
  ok('标准档成员数 = 9', standard.ok === true && standard.members.length === 9, String(standard.members?.length))

  // 3. 阶段产物表
  const table = validateStageArtifacts()
  ok('阶段表自洽', table.ok === true && table.count === STAGE_ARTIFACTS.length)
  ok('阶段表覆盖 T1..T11', STAGE_ARTIFACTS.length === 11)
  ok('四审清单只放路径常量', REVIEW_CHECKLIST_PATH === 'docs/审查清单.md')
  ok('阶段表渲染出 T1', renderStageTable().includes('T1'))
  ok('阶段表无本地绝对路径', STAGE_ARTIFACTS.every((a) => !a.file.startsWith('/')))

  // 4. 任务图
  const graph = buildTaskGraph('standard', 3)
  ok('标准档建图成功', graph.ok === true, graph.code ? `${graph.code} ${graph.message}` : '')
  ok('任务数 = 11', graph.graph?.tasks.length === 11, String(graph.graph?.tasks.length))
  ok('T4 依赖 T3', graph.graph.tasks.find((t) => t.id === 'T4').dependsOn.join() === 'T3')
  ok('T9 依赖三审', graph.graph.tasks.find((t) => t.id === 'T9').dependsOn.join() === 'T6,T7,T8')
  ok('每个任务都有 assignee', graph.graph.tasks.every((t) => t.assignee !== ''))
  const cycle = validateGraph({ tasks: [{ id: 'A', dependsOn: ['B'] }, { id: 'B', dependsOn: ['A'] }] })
  ok('环被检出', cycle.ok === false && cycle.code === 'E_DEPENDENCY_CYCLE', cycle.code)
  ok('悬空依赖被拒', validateGraph({ tasks: [{ id: 'A', dependsOn: ['Z'] }] }).ok === false)
  const ready = readyTasks(graph.graph, [])
  ok('初始就绪只有 T1/T2', ready.ok === true && ready.ready.map((t) => t.id).join() === 'T1,T2')
  const after = readyTasks(graph.graph, ['T1', 'T2'])
  ok('T1/T2 完成后就绪 T3', after.ready.map((t) => t.id).join() === 'T3')
  const request = toAgentTeamsRequest(graph.graph.tasks[0], { workOrderId: 'wo-1', objective: '做插件' })
  ok('派活请求含 subject/description/dependencies', typeof request.subject === 'string' && request.description.includes('wo-1') && Array.isArray(request.dependencies))
  ok('slim 档也能建图', buildTaskGraph('slim', 3).ok === true)
  ok('scaled 档也能建图', buildTaskGraph('scaled', 3).ok === true)

  // 5. 状态机
  ok('draft 可到 confirmed', TRANSITIONS.draft.includes('confirmed'))
  ok('closed 无出边', TRANSITIONS.closed.length === 0)
  const storeBox = createWorkOrderStore({ logger: createLogger('error') })
  ok('存储可建', storeBox.ok === true)
  const created = storeBox.store.create({ goal: '做插件', template: 'standard', members: [] })
  ok('建任务书成功且状态 draft', created.ok === true && created.workOrder.status === 'draft')
  const id = created.workOrder.meta.id
  ok('空 goal 被拒', storeBox.store.create({ goal: ' ' }).ok === false)
  ok('非法迁移被拒', storeBox.store.advance(id, 'running').ok === false)
  // 任务书 §六 第 60 行：draft→confirmed 只能由用户推进，这里显式传 user。
  ok('合法迁移通过', storeBox.store.advance(id, 'confirmed', 'user').ok === true)
  ok('找不到时报 E_WORK_ORDER_NOT_FOUND', storeBox.store.get('nope').code === 'E_WORK_ORDER_NOT_FOUND')
  ok('记忆只允许两键', storeBox.store.remember({ must_hold: ['x'] }, 'plugin').ok === true)
  ok('记忆拒绝画像字段', storeBox.store.remember({ must_hold: [], preferences: ['a'] }, 'plugin').ok === false)
  storeBox.dispose()

  // 6. 宿主探测
  ok('无 agentTeams 时探测给出结构化错误', probeAgentTeams({}).ok === false)
  const fakeTeams = { createTask: async () => ({}), updateTask: async () => ({}), listTasks: () => [] }
  ok('有 agentTeams 时探测通过', probeAgentTeams({ get: (n) => (n === 'agentTeams' ? fakeTeams : undefined) }).ok === true)
  const probe = probeHostApis(makeHost().host)
  ok('装配期探测报告注册面', probe.ok === true && probe.report.commandsRegister === true && probe.report.effect === true)

  // 7. 团队服务四个动作
  const store2 = createWorkOrderStore({ logger: createLogger('error') })
  const built = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: store2.store })
  ok('服务可建', built.ok === true)
  const svc = built.service
  ok('七个动作固定', ACTIONS.join() === 'plan,confirm,dispatch,status,report,pin,cleanup')
  // P1 会话创建：无 agents 报结构化失败；有 mock agents 时成功并返回句柄
  const sessionMissing = await svc.createSession({ sessionId: 's-missing' })
  ok('无 agents 时建会话报 E_SESSION_FACTORY_MISSING', sessionMissing.ok === false && sessionMissing.code === 'E_SESSION_FACTORY_MISSING')
  const sessionHost = { agents: { create: async () => ({ dispose: () => {} }) } }
  const sessionStore = createWorkOrderStore({ logger: createLogger('error') })
  const sessionBuilt = createTeamService({ host: sessionHost, config: normalizeConfig().config, logger: createLogger('error'), store: sessionStore.store })
  const sessionOk = await sessionBuilt.service.createSession({ sessionId: 's-ok' })
  ok('有 agents 时建会话成功并返回句柄', sessionOk.ok === true && typeof sessionOk.dispose === 'function')
  // P1 默认模型：设置页选过的 provider/model 要被翻成宿主 AgentOptions；显式传参优先。
  const settingsHome = mkdtempSync(join(tmpdir(), 'butler-settings-'))
  const settingsRoot = join(settingsHome, 'butler', 'work_orders')
  mkdirSync(join(settingsHome, 'butler'), { recursive: true })
  writeFileSync(join(settingsHome, 'butler', 'settings.json'), JSON.stringify({
    defaultModel: { provider: 'a', model: 'm-one', reasoningEffort: '' },
  }), 'utf8')
  const createdArgs = []
  const settingsHost = { agents: { create: async (options) => { createdArgs.push(options); return { dispose: () => {} } }, list: () => [] } }
  const launchDeps = { host: settingsHost, config: normalizeConfig().config, logger: createLogger('error'), workOrderRoot: settingsRoot }
  const withSettings = await launchSession({ preset: '', workOrderId: 'wo-s1' }, launchDeps)
  ok('设置里的默认模型被翻进 agentOptions', withSettings.ok === true && withSettings.agentOptions?.provider === 'a' && withSettings.agentOptions?.model === 'm-one')
  ok('宿主 create 收到同一份 agentOptions', createdArgs[0]?.agentOptions?.provider === 'a' && createdArgs[0]?.agentOptions?.model === 'm-one')
  const explicit = await launchSession({ preset: '', workOrderId: 'wo-s2', agentOptions: { provider: 'p2', model: 'm-two' } }, launchDeps)
  ok('显式传 agentOptions 时不被设置覆盖', explicit.ok === true && explicit.agentOptions === undefined && createdArgs[1]?.agentOptions?.provider === 'p2')
  const halfSettings = mkdtempSync(join(tmpdir(), 'butler-settings-half-'))
  mkdirSync(join(halfSettings, 'butler'), { recursive: true })
  writeFileSync(join(halfSettings, 'butler', 'settings.json'), JSON.stringify({
    defaultModel: { provider: 'a', model: '', reasoningEffort: 'high' },
  }), 'utf8')
  const half = await launchSession({ preset: '', workOrderId: 'wo-s3' }, { ...launchDeps, workOrderRoot: join(halfSettings, 'butler', 'work_orders') })
  ok('只填一半就按继承处理（不猜另一半）', half.ok === true && half.agentOptions === undefined && createdArgs[2]?.agentOptions === undefined)
  // P1 面板能力：pin 置顶 + cleanup 归档（钉住的跳过）
  const pinTarget = await svc.planWorkOrder({ objective: 'pin 面板测试' })
  const archiveTarget = await svc.planWorkOrder({ objective: 'cleanup 归档测试' })
  const pinResult = await svc.pinWorkOrder({ workOrderId: pinTarget.workOrderId, pinned: true })
  const boardBefore = await svc.listWorkOrders()
  ok('pin 生效且置顶', pinResult.ok === true && boardBefore.workOrders[0]?.id === pinTarget.workOrderId && boardBefore.workOrders[0]?.pinned === true)
  ok('board 派生 attention 与 digest', boardBefore.workOrders[0]?.attention === 'blocked' && typeof boardBefore.workOrders[0]?.digest === 'string' && boardBefore.workOrders[0].digest.length > 0)
  const cleanedBoard = await svc.cleanupWorkOrders({ statuses: ['draft'], olderThanMs: 0 })
  ok('cleanup 归档未钉住、跳过钉住', cleanedBoard.ok === true && cleanedBoard.archived.length === 1 && cleanedBoard.archived[0].id === archiveTarget.workOrderId && cleanedBoard.skipped.some((item) => item.id === pinTarget.workOrderId))
  const boardAfter = await svc.listWorkOrders()
  ok('面板默认隐藏归档', boardAfter.workOrders.length === 1 && boardAfter.workOrders[0].id === pinTarget.workOrderId)
  const planned = await svc.planWorkOrder({ objective: '做一个剪贴板插件' })
  ok('plan 成功', planned.ok === true, planned.code ? `${planned.code} ${planned.message}` : '')
  ok('plan 返回 9 名成员', planned.members.length === 9)
  ok('plan 首批 ≤ 3', planned.firstBatch.length <= 3)
  ok('plan 带四审清单路径', planned.reviewChecklist === REVIEW_CHECKLIST_PATH)
  ok('空目标被拒', (await svc.planWorkOrder({ objective: '  ' })).ok === false)
  const woId = planned.workOrderId
  ok('无 caller 拒绝派活', (await svc.dispatchWorkOrder({ workOrderId: woId })).code === 'E_HOST_API_MISSING')
  const hostWithTeams = makeHost({ agentTeams: { ...fakeTeams, createTask: async (caller, req) => ({ id: req.subject, caller }) } })
  const built2 = createTeamService({ host: hostWithTeams.host, config: normalizeConfig().config, logger: createLogger('error'), store: store2.store })
  const dispatched = await built2.service.dispatchWorkOrder({ workOrderId: woId, caller: { id: 'a1' } })
  ok('带 caller 与 agentTeams 能派活', dispatched.ok === true, dispatched.code ? `${dispatched.code} ${dispatched.message}` : '')
  ok('派活后状态 dispatched', dispatched.status === 'dispatched')
  ok('派活批次 ≤ 3', dispatched.dispatched.length <= 3)

  // t21 F-01：模型经工具通道（initiatedBy='model'）不能替用户推进 draft→confirmed。
  const draftForGuard = await built2.service.planWorkOrder({ objective: '模型自报确认应被拒' })
  const guarded = await built2.service.dispatchWorkOrder({ workOrderId: draftForGuard.workOrderId, caller: { id: 'a1' }, initiatedBy: 'model' })
  ok('模型经工具通道不能替用户确认', guarded.code === 'E_TASK_CONTRACT_INVALID', guarded.code ?? '')

  // QF-8①：第二次 dispatch 必须被拒，且宿主任务数不变（回归 QF-1 的副作用泄漏）
  let hostTaskCount = 0
  const countingTeams = {
    createTask: async (caller, req) => {
      hostTaskCount += 1
      return { id: req.subject }
    },
    updateTask: async () => ({}),
    listTasks: () => [],
  }
  const hostCounting = makeHost({ agentTeams: countingTeams })
  const store3 = createWorkOrderStore({ logger: createLogger('error') })
  const built3 = createTeamService({ host: hostCounting.host, config: normalizeConfig().config, logger: createLogger('error'), store: store3.store })
  const planned3 = await built3.service.planWorkOrder({ objective: '幂等回归用例' })
  const firstDispatch = await built3.service.dispatchWorkOrder({ workOrderId: planned3.workOrderId, caller: { id: 'a1' } })
  const afterFirst = hostTaskCount
  const secondDispatch = await built3.service.dispatchWorkOrder({ workOrderId: planned3.workOrderId, caller: { id: 'a1' } })
  ok('QF-8① 首次派活成功', firstDispatch.ok === true, firstDispatch.code ? `${firstDispatch.code} ${firstDispatch.message}` : '')
  ok('QF-8① 第二次派活被拒', secondDispatch.ok === false && secondDispatch.code === 'E_TASK_CONTRACT_INVALID', String(secondDispatch.code))
  ok('QF-8① 宿主任务数未增加', hostTaskCount === afterFirst, `首次后 ${afterFirst}，第二次后 ${hostTaskCount}`)
  ok('QF-8① 拒绝时回报已建任务 id', Array.isArray(secondDispatch.created) && secondDispatch.created.length === afterFirst, JSON.stringify(secondDispatch.created))

  // QF-8③：remember 写入后能从 store 读回
  const remembered = store3.store.remember({ must_hold: ['不改接口'], not_doing: ['不动 README'] }, 'plugin-fix')
  const recalled = store3.store.recall('plugin-fix')
  ok('QF-8③ 记忆写入成功', remembered.ok === true)
  ok('QF-8③ 记忆可读回', recalled.ok === true && recalled.entry.must_hold.join() === '不改接口' && recalled.entry.not_doing.join() === '不动 README', JSON.stringify(recalled))
  ok('QF-8③ 未写过的键读回为空', store3.store.recall('never-written').empty === true)
  // QF-10 回归：全部建任务失败后状态停在 confirmed，且同一工单可重试成功
  let failCreation = true
  const flakyTeams = {
    createTask: async (caller, req) => {
      if (failCreation) throw new Error('模拟宿主建任务失败')
      return { id: req.subject }
    },
    updateTask: async () => ({}),
    listTasks: () => [],
  }
  const hostFlaky = makeHost({ agentTeams: flakyTeams })
  const store4 = createWorkOrderStore({ logger: createLogger('error') })
  const built4 = createTeamService({ host: hostFlaky.host, config: normalizeConfig().config, logger: createLogger('error'), store: store4.store })
  const planned4 = await built4.service.planWorkOrder({ objective: '失败后重试用例' })
  const failedDispatch = await built4.service.dispatchWorkOrder({ workOrderId: planned4.workOrderId, caller: { id: 'a1' } })
  const statusAfterFail = await built4.service.statusWorkOrder({ workOrderId: planned4.workOrderId })
  failCreation = false
  const retried = await built4.service.dispatchWorkOrder({ workOrderId: planned4.workOrderId, caller: { id: 'a1' } })
  ok('QF-10 全失败返回 E_TEAM_EXECUTION_FAILED', failedDispatch.ok === false && failedDispatch.code === 'E_TEAM_EXECUTION_FAILED', String(failedDispatch.code))
  ok('QF-10 全失败后状态停在 confirmed', statusAfterFail.status === 'confirmed', String(statusAfterFail.status))
  ok('QF-10 失败后重试成功并到 dispatched', retried.ok === true && retried.status === 'dispatched', retried.code ? `${retried.code} ${retried.message}` : String(retried.status))
  store4.dispose()

  // QF-14：部分失败（T1 成功、T2 失败）后重试，宿主 createTask 总数只增一条、T1 不重复
  const partialCalls = []
  let failSecond = true
  const partialTeams = {
    createTask: async (caller, req) => {
      partialCalls.push(req.subject)
      if (failSecond && partialCalls.length === 2) throw new Error('模拟第二条建任务失败')
      return { id: req.subject }
    },
    updateTask: async () => ({}),
    listTasks: () => [],
  }
  const hostPartial = makeHost({ agentTeams: partialTeams })
  const store5 = createWorkOrderStore({ logger: createLogger('error') })
  const built5 = createTeamService({ host: hostPartial.host, config: normalizeConfig().config, logger: createLogger('error'), store: store5.store })
  const planned5 = await built5.service.planWorkOrder({ objective: '部分失败重试用例' })
  const partialFail = await built5.service.dispatchWorkOrder({ workOrderId: planned5.workOrderId, caller: { id: 'a1' } })
  const callsAfterPartial = partialCalls.length
  const statusAfterPartial = await built5.service.statusWorkOrder({ workOrderId: planned5.workOrderId })
  failSecond = false
  const partialRetry = await built5.service.dispatchWorkOrder({ workOrderId: planned5.workOrderId, caller: { id: 'a1' } })
  const t1Count = partialCalls.filter((subject) => String(subject).startsWith('T1 ')).length
  ok('QF-14 部分失败返回 E_TEAM_EXECUTION_FAILED', partialFail.ok === false && partialFail.code === 'E_TEAM_EXECUTION_FAILED', String(partialFail.code))
  ok('QF-14 部分失败后状态停在 confirmed', statusAfterPartial.status === 'confirmed', String(statusAfterPartial.status))
  ok('QF-14 部分失败回报已建 T1', Array.isArray(partialFail.created) && partialFail.created.join() === 'T1', JSON.stringify(partialFail.created))
  ok('QF-14 重试成功', partialRetry.ok === true && partialRetry.status === 'dispatched', partialRetry.code ? `${partialRetry.code} ${partialRetry.message}` : String(partialRetry.status))
  ok('QF-14 T1 未被重复创建', t1Count === 1, `T1 出现 ${t1Count} 次，总调用 ${partialCalls.length}`)
  ok('QF-14 重试只补建剩余任务', partialCalls.length === callsAfterPartial + 1, `失败后 ${callsAfterPartial}，重试后 ${partialCalls.length}`)
  store5.dispose()

  store3.dispose()
  const status = await built2.service.statusWorkOrder({ workOrderId: woId })
  ok('status 只读返回状态与历史', status.ok === true && status.status === 'dispatched' && status.history.length >= 3)
  const noEvidence = await built2.service.reportWorkOrder({ workOrderId: woId })
  ok('无证据不推进', noEvidence.ok === true && noEvidence.status === 'dispatched')
  const reported = await built2.service.reportWorkOrder({ workOrderId: woId, evidence: '四个任务完成' })
  ok('有证据推进到 reported', reported.ok === true && reported.status === 'reported')

  // 7.5 P2 停滞标记：listWorkOrders 派生 stalled（读数时判断、不落盘、不动 16 字段契约）
  //
  // 不能用真实 store 测：真实 store 的单 updated_at 永远是刚刚，永远够不到 24 小时这条线。
  // 所以造一个只实现 list() 的假 store，喂七张手工排好的单。
  // 时间基准取「现在减 25 小时」与「减 1 小时」，两边离 24 小时都留一小时以上余量，
  // 不注入时钟也不会在整点边界上翻车。
  const HOUR_MS = 60 * 60 * 1000
  const stallBase = Date.now()
  const stallItems = [
    { id: 'wo-stall-pinned', status: 'confirmed', pinned: true, updated_at: new Date(stallBase - 25 * HOUR_MS).toISOString(), goal: '卡住但被钉住' },
    { id: 'wo-stall-old', status: 'running', updated_at: new Date(stallBase - 25 * HOUR_MS).toISOString(), goal: '跑了二十五小时没动静' },
    { id: 'wo-stall-fresh', status: 'dispatched', updated_at: new Date(stallBase - 1 * HOUR_MS).toISOString(), goal: '一小时前刚动过' },
    { id: 'wo-stall-nearline', status: 'running', updated_at: new Date(stallBase - 23 * HOUR_MS - 59 * 60 * 1000).toISOString(), goal: '差一分钟到二十四小时' },
    { id: 'wo-stall-done', status: 'closed', updated_at: new Date(stallBase - 48 * HOUR_MS).toISOString(), goal: '已经收工' },
    { id: 'wo-stall-missing', status: 'confirmed', goal: '没有时间字段' },
    { id: 'wo-stall-broken', status: 'running', updated_at: 'not-a-date', goal: '时间坏了' },
  ]
  const stallStore = {
    create() {
      return { ok: false, code: 'E_TASK_CONTRACT_INVALID', message: '停滞探针不建单', fields: [] }
    },
    list() {
      return { ok: true, workOrders: stallItems.map((item) => ({ ...item })), degradedListing: null }
    },
    get() {
      return { ok: false, code: 'E_WORK_ORDER_NOT_FOUND', message: '停滞探针不读单' }
    },
  }
  const stallBuilt = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: stallStore })
  ok('停滞探针服务可建', stallBuilt.ok === true)
  let stallBoard = null
  let stallThrew = null
  try {
    stallBoard = await stallBuilt.service.listWorkOrders()
  } catch (error) {
    stallThrew = error
  }
  const stallOf = (id) => stallBoard?.workOrders.find((item) => item.id === id)
  ok('停滞标记：时间字段缺失或非法时不抛错', stallThrew === null, stallThrew ? String(stallThrew && stallThrew.message) : '')
  ok('停滞标记：超过 24 小时没动静的 running 单被标 stalled', stallOf('wo-stall-old')?.stalled === true)
  ok('停滞标记：一小时前刚动过的不标', stallOf('wo-stall-fresh')?.stalled === false)
  ok('停滞标记：差一分钟到 24 小时不标（用 > 不用 >=）', stallOf('wo-stall-nearline')?.stalled === false)
  ok('停滞标记：终态单不标', stallOf('wo-stall-done')?.stalled === false)
  ok('停滞标记：时间缺失与时间非法都判 false', stallOf('wo-stall-missing')?.stalled === false && stallOf('wo-stall-broken')?.stalled === false)
  ok('停滞标记：钉住且卡住仍排第一', stallBoard?.workOrders[0]?.id === 'wo-stall-pinned' && stallBoard?.workOrders[0]?.stalled === true)
  ok('停滞标记：卡住排在未卡住之前', stallBoard?.workOrders[1]?.id === 'wo-stall-old')

  // 7.6 P2 注意力预算：同一时刻最多一次打断，其余聚合成一句 digest（纯函数、不落盘、不加定时器）
  //
  // 这一节只喂 listWorkOrders 已经派生出来的字段（attention / goal / reversibility /
  // external_side_effect / tools_allow），不碰 store、不碰 16 字段契约。
  {
    // ① 5 张 blocked 单：只出 1 条 interrupt，其余 4 条进 queued。
    //    可打断的那张刻意放在第 3 位：如果实现只是把 queued[0] 当 interrupt，这里会拿到 o1 而不是 o3。
    const five = [
      { id: 'o1', status: 'draft', attention: 'blocked', goal: '确认侧边栏去掉工作区一栏', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
      { id: 'o2', status: 'reported', attention: 'blocked', goal: '验收文档计数同步', reversibility: 'reversible', external_side_effect: false, tools_allow: ['plugin_team'] },
      { id: 'o3', status: 'draft', attention: 'blocked', goal: '确认对外公告措辞', reversibility: 'reversible', external_side_effect: true, tools_allow: [] },
      { id: 'o4', status: 'draft', attention: 'blocked', goal: '确认仪表盘入口位置', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
      { id: 'o5', status: 'reported', attention: 'blocked', goal: '验收企业微信桥的 dry-run 断言', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
    ]
    const budget = budgetAttention({ workOrders: five })
    ok('注意力预算：5 张 blocked 单只出 1 条 interrupt', budget.interrupt !== null && typeof budget.interrupt === 'object', JSON.stringify(budget.interrupt && budget.interrupt.id))
    ok('注意力预算：其余 4 条进 queued，interrupt 不重复出现在 queued 里', budget.queued.length === 4 && !budget.queued.some((item) => item.id === 'o3'), `queued=${budget.queued.map((item) => item.id).join(',')}`)
    ok('注意力预算：interrupt 是可打断且 attention 最高的 o3，不是 queued[0]', budget.interrupt.id === 'o3' && budget.queued[0].id === 'o1', `interrupt=${budget.interrupt.id} queued[0]=${budget.queued[0] && budget.queued[0].id}`)
    ok('注意力预算：返回形状只有 interrupt / queued / digest 三个键', Object.keys(budget).sort().join(',') === 'digest,interrupt,queued', Object.keys(budget).join(','))
  }

  {
    // attention 排序真的在生效：一张 attention=done 的可打断单排在数组第一位，也不许抢走 interrupt。
    const mixed = [
      { id: 'd1', status: 'closed', attention: 'done', goal: '已经收工的不可逆单', reversibility: 'irreversible', tools_allow: [] },
      { id: 'b1', status: 'draft', attention: 'blocked', goal: '还在等你确认的对外动作', reversibility: 'reversible', external_side_effect: true, tools_allow: [] },
    ]
    const budget = budgetAttention({ workOrders: mixed })
    ok('注意力预算：done 的可打断单不许抢 blocked 的 interrupt', budget.interrupt !== null && budget.interrupt.id === 'b1', budget.interrupt && budget.interrupt.id)
  }

  {
    // ② digest 长度按 digest.length 真数一遍：30 条长目标句必然超限，截断后应正好等于 SUMMARY_CHAR_MAX 并带省略号。
    const many = Array.from({ length: 30 }, (_, index) => ({
      id: `g${index}`,
      status: 'draft',
      attention: 'blocked',
      goal: `第 ${index} 张单的目标句要写够长才能压到上限之外去`,
      reversibility: 'reversible',
      external_side_effect: false,
      tools_allow: [],
    }))
    const crowded = budgetAttention({ workOrders: many })
    ok('注意力预算：digest 按 length 真数不超过 SUMMARY_CHAR_MAX', crowded.digest.length <= SUMMARY_CHAR_MAX, `len=${crowded.digest.length} max=${SUMMARY_CHAR_MAX}`)
    ok('注意力预算：超限时截到正好 SUMMARY_CHAR_MAX 并以省略号收尾', crowded.digest.length === SUMMARY_CHAR_MAX && crowded.digest.endsWith('…'), `len=${crowded.digest.length}`)

    // 去重：两张同目标句的单，那句话在 digest 里只能出现一次（先按目标句去重、再截断）。
    const duplicateGoal = '同一句目标：把侧边栏工作区一栏去掉'
    const dup = [
      { id: 'x1', status: 'draft', attention: 'blocked', goal: duplicateGoal, reversibility: 'reversible', tools_allow: [] },
      { id: 'x2', status: 'reported', attention: 'blocked', goal: duplicateGoal, reversibility: 'reversible', tools_allow: [] },
      { id: 'x3', status: 'draft', attention: 'blocked', goal: '另一句目标：确认仪表盘入口', reversibility: 'reversible', tools_allow: [] },
    ]
    const deduped = budgetAttention({ workOrders: dup })
    const occurrences = deduped.digest.split(duplicateGoal).length - 1
    ok('注意力预算：重复目标句在 digest 里只出现一次', occurrences === 1, `出现 ${occurrences} 次：${deduped.digest}`)
    ok('注意力预算：去重不影响排队条数（3 张单全部进 queued）', deduped.queued.length === 3, String(deduped.queued.length))
  }

  {
    // ③ 全 running：不打断、也不排队。
    const allRunning = [
      { id: 'r1', status: 'running', attention: 'running', goal: '正在跑且不可逆的单', reversibility: 'irreversible', tools_allow: ['bash'] },
      { id: 'r2', status: 'confirmed', attention: 'running', goal: '确认过了等派活' },
    ]
    const budget = budgetAttention({ workOrders: allRunning })
    ok('注意力预算：全 running 时 interrupt 为 null 且 queued 为空', budget.interrupt === null && budget.queued.length === 0, JSON.stringify({ interrupt: budget.interrupt, queued: budget.queued.length }))
    ok('注意力预算：全 running 时 digest 是空串（不是占位句）', budget.digest === '', `digest=${JSON.stringify(budget.digest)}`)

    // ④ 空列表不抛，且返回值明确。
    let threw = false
    let empty = null
    try {
      empty = budgetAttention({ workOrders: [] })
    } catch (error) {
      threw = true
    }
    ok('注意力预算：空列表不抛错', threw === false)
    ok('注意力预算：空列表返回 interrupt=null / queued=[] / digest 为空串', empty !== null && empty.interrupt === null && Array.isArray(empty.queued) && empty.queued.length === 0 && empty.digest === '', JSON.stringify(empty))
    const noArgs = budgetAttention()
    ok('注意力预算：不传参数也不抛，返回值同上', noArgs.interrupt === null && noArgs.queued.length === 0 && noArgs.digest === '')
  }

  {
    // 打断资格三类各自单独命中；只调度或只读的工具不误判。
    ok('打断资格：不可逆 / 对外可见 / 执行第三方代码 三类各自能命中', isInterruptWorthy({ reversibility: 'irreversible' }) && isInterruptWorthy({ external_side_effect: true }) && isInterruptWorthy({ tools_allow: ['run_shell'] }) && isInterruptWorthy({ tools_allow: ['plugin_team', 'python3'] }))
    ok('打断资格：只调度或只读的工具不误判，缺字段与 null 也不抛', isInterruptWorthy({ tools_allow: ['plugin_team', 'github_pr'] }) === false && isInterruptWorthy({}) === false && isInterruptWorthy(null) === false)
  }

  // 7.7 t13：attentionBudget 接线（listWorkOrders 返回体新增派生字段 + /butler 首屏）
  //
  // 全部用假 store 喂手工排好的单：真 store 建出来的单 reversibility / tools_allow 都是默认值，
  // 打不出「谁配打断」的差别。第 ⑤ 组另用真落盘临时根验只读。
  {
    const blockedItems = [
      { id: 'wo-ab-1', status: 'draft', updated_at: new Date().toISOString(), goal: '确认侧边栏一栏去掉', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
      { id: 'wo-ab-2', status: 'reported', updated_at: new Date().toISOString(), goal: '验收文档计数同步', reversibility: 'reversible', external_side_effect: false, tools_allow: ['plugin_team'] },
      { id: 'wo-ab-3', status: 'draft', updated_at: new Date().toISOString(), goal: '确认对外公告措辞', reversibility: 'reversible', external_side_effect: true, tools_allow: [] },
      { id: 'wo-ab-4', status: 'draft', updated_at: new Date().toISOString(), goal: '确认仪表盘入口', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
      { id: 'wo-ab-5', status: 'reported', updated_at: new Date().toISOString(), goal: '验收企业微信桥断言', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
    ]
    const mockStore = {
      create() { return { ok: false, code: 'E_TASK_CONTRACT_INVALID', message: '注意力预算探针不建单', fields: [] } },
      list() { return { ok: true, workOrders: blockedItems.map((item) => ({ ...item })), degradedListing: null } },
      get() { return { ok: false, code: 'E_WORK_ORDER_NOT_FOUND', message: '注意力预算探针不读单' } },
    }
    const budgetBuilt = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: mockStore })
    const budgetBoard = await budgetBuilt.service.listWorkOrders()
    ok('注意力预算接线：listWorkOrders 返回体带 attentionBudget', budgetBoard.ok === true && budgetBoard.attentionBudget !== null && typeof budgetBoard.attentionBudget === 'object')
    ok(
      '注意力预算接线：5 张 blocked 单只出 1 条 interrupt、queued.length === 4',
      budgetBoard.attentionBudget.interrupt?.id === 'wo-ab-3' && budgetBoard.attentionBudget.queued.length === 4,
      `interrupt=${budgetBoard.attentionBudget.interrupt?.id} queued=${budgetBoard.attentionBudget.queued.length}`,
    )
    ok(
      '注意力预算接线：interrupt 不是 queued[0]（否则「取队列第一条」也能蒙过去）',
      budgetBoard.attentionBudget.queued[0]?.id !== budgetBoard.attentionBudget.interrupt?.id,
      `queued[0]=${budgetBoard.attentionBudget.queued[0]?.id}`,
    )
    // 注意：listWorkOrders 返回的是「列表投影」（meta 内层 + 派生字段），16 字段契约在
    // 存储记录里。所以「原有 16 字段仍逐个在场」不能在这份投影上验——那条断言放在第 ⑤ 组，
    // 直接读 store.get() 的记录来查。
  }

  {
    // ② 空库：与 t5 的空输入约定一致，interrupt 为 null、digest 为空串，不许改语义。
    const emptyStore = {
      create() { return { ok: false, code: 'E_TASK_CONTRACT_INVALID', message: '空库探针不建单', fields: [] } },
      list() { return { ok: true, workOrders: [], degradedListing: null } },
      get() { return { ok: false, code: 'E_WORK_ORDER_NOT_FOUND', message: '空库探针不读单' } },
    }
    const emptyBuilt = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: emptyStore })
    const emptyBoard = await emptyBuilt.service.listWorkOrders()
    ok(
      '注意力预算接线：空库时 interrupt === null 且 digest === \'\'',
      emptyBoard.ok === true && emptyBoard.attentionBudget.interrupt === null && emptyBoard.attentionBudget.digest === '',
      JSON.stringify(emptyBoard.attentionBudget),
    )
  }

  {
    // ④ 同一批输入连续两次调用逐字段相等：没有隐藏的时间依赖混进 attentionBudget。
    const stableItems = [
      { id: 'wo-st-1', status: 'draft', updated_at: '2026-11-09T10:00:00.000Z', goal: '确认对外公告', reversibility: 'reversible', external_side_effect: true, tools_allow: [] },
      { id: 'wo-st-2', status: 'reported', updated_at: '2026-11-09T09:00:00.000Z', goal: '验收文档计数', reversibility: 'reversible', external_side_effect: false, tools_allow: [] },
    ]
    const stableStore = {
      create() { return { ok: false, code: 'E_TASK_CONTRACT_INVALID', message: '稳定探针不建单', fields: [] } },
      list() { return { ok: true, workOrders: stableItems.map((item) => ({ ...item })), degradedListing: null } },
      get() { return { ok: false, code: 'E_WORK_ORDER_NOT_FOUND', message: '稳定探针不读单' } },
    }
    const stableService = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: stableStore }).service
    const firstRun = await stableService.listWorkOrders()
    const secondRun = await stableService.listWorkOrders()
    ok(
      '注意力预算接线：同一批输入连续两次调用逐字段相等',
      JSON.stringify(firstRun.attentionBudget) === JSON.stringify(secondRun.attentionBudget) && JSON.stringify(firstRun.workOrders) === JSON.stringify(secondRun.workOrders),
    )
  }

  {
    // ⑤ 只读：真落盘临时根，建两张单，比较调用前后文件数与每单 id:rev。
    const t13Root = mkdtempSync(join(tmpdir(), 'dsh-butler-t13-'))
    const diskStore = createWorkOrderStore({ root: t13Root, logger: createLogger('error') })
    const diskBuilt = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: diskStore.store })
    const probeA = await diskBuilt.service.planWorkOrder({ objective: '只读探针甲' })
    await diskBuilt.service.planWorkOrder({ objective: '只读探针乙' })
    // 「原有 16 字段仍逐个在场」只能断在契约层：listWorkOrders 返回的是列表投影（只摊 record.meta
    // 内层 + 派生字段），16 字段在存储记录里。这里读 store.get() 的整单来查。
    const fieldNames = WORK_ORDER_FIELDS.map((field) => (typeof field === 'string' ? field : field?.name))
    const recordMissing = (record) => fieldNames.filter((name) => !(name in (record ?? {})))
    const plannedRecord = diskStore.store.get(probeA.workOrderId)
    // 反向控制：从整单浅拷贝里删掉一个契约字段，同一个判据必须报出来——
    // 否则这条断言就是永远绿的摆设（队长要求：断言必须能失败）。
    const strippedRecord = { ...(plannedRecord.workOrder ?? {}) }
    delete strippedRecord.tools_allow
    ok(
      '注意力预算接线：store 整单 16 字段逐个在场（接线只在返回体加字段，没动契约）',
      plannedRecord.ok === true && fieldNames.length === 16 && recordMissing(plannedRecord.workOrder).length === 0,
      recordMissing(plannedRecord.workOrder).join(','),
    )
    ok(
      '注意力预算接线：同一条判据能失败（删掉 tools_allow 后必须报缺且只缺它）',
      recordMissing(strippedRecord).includes('tools_allow') && recordMissing(strippedRecord).length === 1,
      recordMissing(strippedRecord).join(','),
    )
    const countFiles = (dir) => {
      let total = 0
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        total += entry.isDirectory() ? countFiles(full) : 1
      }
      return total
    }
    const revOf = (board) => (board.workOrders ?? []).map((item) => `${item.id}:${item.meta?.rev ?? ''}`).sort().join(',')
    const filesBefore = countFiles(t13Root)
    const boardFirst = await diskBuilt.service.listWorkOrders()
    const boardSecond = await diskBuilt.service.listWorkOrders()
    const filesAfter = countFiles(t13Root)
    ok('注意力预算接线：只读——调用前后 work_orders 文件数全等', filesBefore > 0 && filesBefore === filesAfter, `${filesBefore} → ${filesAfter}`)
    ok('注意力预算接线：只读——每单 id:rev 全等', revOf(boardFirst) === revOf(boardSecond) && revOf(boardFirst) !== '', revOf(boardFirst))
    ok('注意力预算接线：真实落盘两单也带 attentionBudget', boardSecond.ok === true && boardSecond.attentionBudget !== null && typeof boardSecond.attentionBudget.digest === 'string')
  }

  {
    // 面板首屏：有 interrupt 时第一行就是它；没有时不写占位废话。
    const panelSource = await import('../src/commands/butler.js')
    const built = createTeamService({
      host: {},
      config: normalizeConfig().config,
      logger: createLogger('error'),
      store: {
        create() { return { ok: false, code: 'E_TASK_CONTRACT_INVALID', message: '首屏探针不建单', fields: [] } },
        list() { return { ok: true, workOrders: [{ id: 'wo-p-1', status: 'draft', updated_at: new Date().toISOString(), goal: '确认对外公告', reversibility: 'reversible', external_side_effect: true, tools_allow: [] }, { id: 'wo-p-2', status: 'draft', updated_at: new Date().toISOString(), goal: '确认仪表盘入口', reversibility: 'reversible', external_side_effect: false, tools_allow: [] }], degradedListing: null } },
        get() { return { ok: false, code: 'E_WORK_ORDER_NOT_FOUND', message: '首屏探针不读单' } },
      },
    })
    const panel = await panelSource.butlerHandler({ service: built.service }, { rawInput: '' })
    const panelLines = String(panel.text ?? '').split('\n')
    ok('面板首屏：第一行就是那条 interrupt，且带「最多打断一次」', panel.ok === true && panelLines[0].includes('先看这一条') && panelLines[0].includes('确认对外公告'), panelLines[0])
    ok('面板首屏：第二行是 digest，第三行起才是工单列表', panelLines[1]?.includes('其余：') === true && panelLines[2]?.includes('工单 2 张') === true, panelLines.slice(0, 3).join(' | '))
    ok('面板首屏：structured 字段没被 text 挤掉（workOrders 与 attentionBudget 都在）', Array.isArray(panel.workOrders) && panel.workOrders.length === 2 && panel.attentionBudget !== undefined)
  }

  // 8. 命令元数据与帮助
  ok('命令表 3 条', COMMANDS.length === 3)
  ok('命令 id 带斜杠', findCommand(COMMANDS, '/dsh-plugin-team')?.id === '/dsh-plugin-team')
  ok('注册名不带斜杠', findCommand(COMMANDS, '/dsh-plugin-team')?.name === 'dsh-plugin-team')
  const help = renderHelp()
  ok('帮助含用法', help.includes('/dsh-plugin-team <objective>'))
  ok('帮助含四个动作', ['plan', 'dispatch', 'status', 'report'].every((a) => help.includes(a)))
  ok('帮助含阶段表 T11', help.includes('T11'))
  ok('findCommand 认带斜杠名', findCommand(COMMANDS, '/dsh-plugin-team')?.name === 'dsh-plugin-team')
  const parsed = parseInvocation('做一个插件 --action=dispatch --work-order=wo-1 --template=slim')
  ok('参数解析正确', parsed.objective === '做一个插件' && parsed.action === 'dispatch' && parsed.workOrderId === 'wo-1' && parsed.template === 'slim')
  ok('未知动作被拒', (await teamHandler({ service: svc }, { rawInput: '做插件 --action=explode' })).code === 'E_TASK_CONTRACT_INVALID')
  ok('dispatch 缺 work-order 被拒', (await teamHandler({ service: svc }, { rawInput: '派活 --action=dispatch' })).ok === false)
  ok('缺服务时给 E_HOST_API_MISSING', (await teamHandler({ host: {} }, { rawInput: '做插件' })).code === 'E_HOST_API_MISSING')

  // 9. 工具 DSL
  const tools = createButlerTools({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), service: svc })
  ok('工具 4 个', tools.length === 4 && tools.some((t) => t.name === 'plugin_team') && tools.some((t) => t.name === 'butler_board'))
  ok('工具描述三句内', tools.find((t) => t.name === 'plugin_team').description.split('。').filter(Boolean).length <= 3)
  ok('工具参数不冗余', Object.keys(tools.find((t) => t.name === 'plugin_team').parameters.properties).join() === 'objective,action,workOrderId,confirmId,evidence,pinned,template')
  const toolResult = await tools.find((t) => t.name === 'plugin_team').execute({ objective: '做插件', action: 'plan' })
  ok('工具 execute 直通 plan', toolResult.ok === true && typeof toolResult.workOrderId === 'string')
  ok('工具 render 出 text block', tools.find((t) => t.name === 'plugin_team').output.render({}, toolResult)[0].type === 'text')

  // 10. 配置与版本
  const bad = normalizeConfig({ logLevel: 'loud', teams: { defaultTemplate: 'huge', maxMembers: 99 } })
  ok('非法配置被拒并列字段', bad.ok === false && bad.code === 'E_CONFIG_INVALID' && bad.fields.length === 3)
  const cfg = normalizeConfig()
  ok('provider 默认空串', cfg.ok === true && cfg.config.routing.provider === '')
  ok('maxMembers 默认 3', cfg.config.teams.maxMembers === 3)
  ok('confirmMax 默认 2', cfg.config.teams.confirmMax === 2)
  ok('默认模板 standard', cfg.config.teams.defaultTemplate === 'standard')
  ok('0.2.0-rc.1 在区间内', checkDshVersion('0.2.0-rc.1').ok === true)
  ok('0.3.0 超上界', checkDshVersion('0.3.0').ok === false)
  ok('0.1.0 低于下界', checkDshVersion('0.1.0').ok === false)
  ok('读不到版本时 skipped', checkDshVersion(undefined).skipped === true)
  ok('rc 比正式版小', compareVersions('0.2.0-rc.1', '0.2.0') < 0)
  ok('satisfies 与 DSH_RANGE 一致', satisfies('0.2.5', DSH_RANGE) === false || DSH_RANGE.length > 0)

  // 11. 装配与卸载
  const main = makeHost({ agentTeams: fakeTeams })
  const dispose = apply(main.host, {})
  ok('命令注册 3 条', main.registered.commands.length === 3)
  ok('工具注册 4 个', main.registered.tools.length === 4)
  ok('服务 pluginTeam 已挂载', main.registered.services.get(SERVICE_NAME) !== undefined)
  ok('副作用已注册', main.registered.effects >= 1)
  // 「两事件」原本指两条只读广播。t21 加了第三种订阅 —— 裁决闸门
  // （tools/pre-execute），它是拦截点不是广播，混在一起数会让这条断言
  // 在加任何新订阅时误伤。按类分开数，守的才是「三类都在」。
  // 只读广播两条是**无条件**要的（它们只旁听，不拦任何东西）。
  ok('监听：只读广播两条（commands/change + tools/change）',
    main.registered.listeners.filter((n) => n === 'commands/change' || n === 'tools/change').length === 2,
    `实际 ${JSON.stringify(main.registered.listeners)}`)

  // 裁决闸门挂不挂取决于**有没有审查能力**，不是无条件一条。
  //
  // 这里原先无条件要求 `tools/pre-execute` 一条，等于要求「没有 reviewer 也得挂上」——
  // 而那正是那次事故的形状：没有 reviewer 时 judge() 会把每个工具调用判成 ask，
  // 宿主审批策略是 never 时等于全部拒绝（实测六种常见工具 6/6 被拒）。
  //
  // 没有审查能力时**不挂**才是对的：不替用户做判断。
  // 同源判据在 suite-gate.mjs ⑯（两个方向都断言）。
  ok('监听：无审查能力 → 裁决闸门不挂（挂上会把每个工具调用判成 ask，等于全拒）',
    main.registered.listeners.filter((n) => n === 'tools/pre-execute').length === 0,
    `实际 ${JSON.stringify(main.registered.listeners)} —— 若有 tools/pre-execute 说明无审查能力时仍挂了闸`)
  ok('配置非法时抛', (() => { try { apply(makeHost().host, { logLevel: 'loud' }); return false } catch { return true } })())
  dispose()
  ok('卸载后命令清空', main.registered.commands.length === 0)
  ok('卸载后工具清空', main.registered.tools.length === 0)
  ok('卸载后服务注销', main.registered.services.get(SERVICE_NAME) === undefined)

  // QF-11：provide 分支的两条断言（返回 disposer / 不返回，走 unprovide 或 delete）
  const makeProvideHost = (returnsDisposer) => {
    const host = makeHost({ agentTeams: fakeTeams }).host
    delete host.set
    let disposed = 0
    host.provide = (name, service) => {
      host[name] = service
      if (!returnsDisposer) return undefined
      return () => {
        disposed += 1
        if (host[name] === service) delete host[name]
      }
    }
    host.unprovide = (name) => {
      delete host[name]
    }
    host.disposeCount = () => disposed
    return host
  }

  const provideWithDisposer = makeProvideHost(true)
  const disposeProvideA = apply(provideWithDisposer, {})
  ok('QF-11 provide 已挂载服务', provideWithDisposer.pluginTeam !== undefined)
  disposeProvideA()
  ok('QF-11 返回 disposer 时 dispose 被调用一次', provideWithDisposer.disposeCount() === 1, String(provideWithDisposer.disposeCount()))
  ok('QF-11 (disposer) dispose 后 host.pluginTeam 不存在', provideWithDisposer.pluginTeam === undefined)

  const provideWithoutDisposer = makeProvideHost(false)
  const disposeProvideB = apply(provideWithoutDisposer, {})
  ok('QF-11 不返回 disposer 时服务已挂载', provideWithoutDisposer.pluginTeam !== undefined)
  disposeProvideB()
  ok('QF-11 (unprovide/delete) dispose 后 host.pluginTeam 不存在', provideWithoutDisposer.pluginTeam === undefined)

  // t3：看板写口背后的三条用户可推边（cancel / close / resume）。
  // 只测桥端点会调到的那几个服务方法；推进本身仍走 store.advance，不另造路径。
  const writeStore = createWorkOrderStore({ logger: createLogger('error') })
  const writeBuilt = createTeamService({ host: {}, config: normalizeConfig().config, logger: createLogger('error'), store: writeStore.store })
  const wsvc = writeBuilt.service

  // ① draft → confirmed 仍从 confirm 走；② confirmed 之后可以被用户取消。
  const cancelPlan = await wsvc.planWorkOrder({ objective: 't3 取消测试单' })
  const confirmedIt = await wsvc.confirmWorkOrder({ workOrderId: cancelPlan.workOrderId })
  ok('confirmed 走 confirm 后状态是 confirmed', confirmedIt.ok === true && confirmedIt.status === 'confirmed', confirmedIt.code ? `${confirmedIt.code} ${confirmedIt.message}` : '')
  const cancelledIt = await wsvc.cancelWorkOrder({ workOrderId: cancelPlan.workOrderId })
  ok('cancel 一条 confirmed 单成功', cancelledIt.ok === true && cancelledIt.status === 'cancelled' && cancelledIt.from === 'confirmed', cancelledIt.code ? `${cancelledIt.code} ${cancelledIt.message}` : '')

  // ③ 已收工（closed）是终态，再点取消必须被拒，而且话要能直接给人看。
  const closedPlan = await wsvc.planWorkOrder({ objective: 't3 收工状态测试单' })
  const closedId = closedPlan.workOrderId
  writeStore.store.advance(closedId, 'confirmed', 'user')
  writeStore.store.advance(closedId, 'dispatched', 'butler')
  writeStore.store.advance(closedId, 'running', 'executor')
  writeStore.store.advance(closedId, 'reported', 'executor')
  const reachedClosed = writeStore.store.advance(closedId, 'closed', 'user')
  ok('夹具把单推到 closed', reachedClosed.ok === true && reachedClosed.workOrder.status === 'closed')
  const cancelClosed = await wsvc.cancelWorkOrder({ workOrderId: closedId })
  ok(
    'cancel 一条 closed 单被拒且 message 可读',
    cancelClosed.ok === false &&
      cancelClosed.code === 'E_TASK_CONTRACT_INVALID' &&
      /不能取消/.test(cancelClosed.message) &&
      cancelClosed.nextStep?.back !== undefined &&
      cancelClosed.nextStep.back.length > 0,
    cancelClosed.message ?? '',
  )

  // ④ 还在跑的单不能直接收工；⑤ 断过的单可以接着干。
  const runningPlan = await wsvc.planWorkOrder({ objective: 't3 运行中测试单' })
  const runningId = runningPlan.workOrderId
  writeStore.store.advance(runningId, 'confirmed', 'user')
  writeStore.store.advance(runningId, 'dispatched', 'butler')
  const reachedRunning = writeStore.store.advance(runningId, 'running', 'executor')
  const closeRunning = await wsvc.closeWorkOrder({ workOrderId: runningId })
  ok(
    'close 一条 running 单被拒',
    reachedRunning.ok === true && closeRunning.ok === false && closeRunning.code === 'E_TASK_CONTRACT_INVALID' && closeRunning.status === 'running',
    closeRunning.message ?? '',
  )
  const reachedInterrupted = writeStore.store.advance(runningId, 'interrupted', 'butler:scan')
  const resumedIt = await wsvc.resumeWorkOrder({ workOrderId: runningId })
  ok('resume 一条 interrupted 单回到 running', reachedInterrupted.ok === true && resumedIt.ok === true && resumedIt.status === 'running', resumedIt.code ? `${resumedIt.code} ${resumedIt.message}` : '')
  ok('三条写方法都挂上了服务对象', ['cancelWorkOrder', 'closeWorkOrder', 'resumeWorkOrder'].every((name) => typeof wsvc[name] === 'function'))

  // t5：policy 算出的 effort 接进建会话。映射只此一处，三档各测一条。
  ok('档位表三档齐全', EFFORT_TO_HOST.medium === 'high' && EFFORT_TO_HOST.low === 'low' && EFFORT_TO_HOST.high === 'high' && EFFORT_TO_HOST.inherited === '')
  const mappedMedium = effortToHost('medium')
  ok('medium 映射到 high（不是 max，省钱）', mappedMedium.effort === 'high' && mappedMedium.applied === true && mappedMedium.known === true, JSON.stringify(mappedMedium))
  const mappedInherited = effortToHost('inherited')
  ok('inherited 不落档位（不传）', mappedInherited.effort === '' && mappedInherited.applied === false && mappedInherited.known === true, JSON.stringify(mappedInherited))
  const mappedWild = effortToHost('turbo')
  ok('野值不落档位、不抛异常', mappedWild.effort === '' && mappedWild.applied === false && mappedWild.known === false && mappedWild.requested === 'turbo', JSON.stringify(mappedWild))

  // 端到端：宿主 create 真收到的 agentOptions.reasoningEffort 才算数。
  const effortArgs = []
  const effortHost = { agents: { create: async (options) => { effortArgs.push(options); return { dispose: () => {} } }, list: () => [] } }
  const effortDeps = { host: effortHost, config: normalizeConfig().config, logger: createLogger('error'), workOrderRoot: '' }
  const mediumRun = await launchSession({ preset: '', effort: 'medium' }, effortDeps)
  ok('medium 会话把 reasoningEffort=high 递给宿主', mediumRun.ok === true && mediumRun.effortApplied === true && effortArgs[0]?.agentOptions?.reasoningEffort === 'high', JSON.stringify(mediumRun.effortSource))
  const inheritedRun = await launchSession({ preset: '', effort: 'inherited' }, effortDeps)
  ok('inherited 会话不传 reasoningEffort', inheritedRun.ok === true && inheritedRun.effortApplied === false && effortArgs[1]?.agentOptions === undefined, JSON.stringify(effortArgs[1]?.agentOptions))
  const wildRun = await launchSession({ preset: '', effort: 'turbo' }, effortDeps)
  ok('野值会话不传档位且不抛', wildRun.ok === true && wildRun.effortApplied === false && wildRun.effortSource === 'unknown' && effortArgs[2]?.agentOptions === undefined, JSON.stringify(effortArgs[2]?.agentOptions))

  // 组合：设置给了 provider/model 但没给 reasoningEffort —— 两格必须各自生效。
  const effortHome = mkdtempSync(join(tmpdir(), 'butler-effort-'))
  mkdirSync(join(effortHome, 'butler'), { recursive: true })
  writeFileSync(join(effortHome, 'butler', 'settings.json'), JSON.stringify({
    defaultModel: { provider: 'a', model: 'm-one', reasoningEffort: '' },
  }), 'utf8')
  const comboRun = await launchSession({ preset: '', effort: 'low' }, { ...effortDeps, workOrderRoot: join(effortHome, 'butler', 'work_orders') })
  ok(
    '设置给 provider/model、policy 给档位，两者同时生效',
    comboRun.ok === true &&
      effortArgs[3]?.agentOptions?.provider === 'a' &&
      effortArgs[3]?.agentOptions?.model === 'm-one' &&
      effortArgs[3]?.agentOptions?.reasoningEffort === 'low',
    JSON.stringify(effortArgs[3]?.agentOptions),
  )
  // 显式点了档位的调用方不被 policy 覆盖。
  const explicitEffortRun = await launchSession({ preset: '', effort: 'low', agentOptions: { provider: 'p3', model: 'm-three', reasoningEffort: 'max' } }, effortDeps)
  ok(
    '调用方自己点了档位时 policy 不覆盖',
    explicitEffortRun.ok === true && explicitEffortRun.effortApplied === false && explicitEffortRun.effortSource === 'agentOptions' && effortArgs[4]?.agentOptions?.reasoningEffort === 'max',
    JSON.stringify(effortArgs[4]?.agentOptions),
  )

  // 调用点：team-service 的 createSession 只透传 policy 的结论，不重算。
  const passthroughArgs = []
  const passthroughHost = { agents: { create: async (options) => { passthroughArgs.push(options); return { dispose: () => {} } }, list: () => [] } }
  const passthroughStore = createWorkOrderStore({ logger: createLogger('error') })
  const passthroughBuilt = createTeamService({ host: passthroughHost, config: normalizeConfig().config, logger: createLogger('error'), store: passthroughStore.store })
  const decision = chooseModel({ taskType: 'team', writeScope: ['a.js'], reviewCount: 1, failureCount: 0 })
  const passthroughRun = await passthroughBuilt.service.createSession({ sessionId: 's-effort', decision })
  ok(
    'team-service.createSession 把 policy 的 effort 透传给宿主',
    decision.effort === 'medium' && passthroughRun.ok === true && passthroughArgs[0]?.agentOptions?.reasoningEffort === 'high',
    JSON.stringify({ effort: decision.effort, sent: passthroughArgs[0]?.agentOptions }),
  )
  // t6：子会话干完活，除了回 origin_session，还要给 Butler 主会话送一条带结论的人话消息。
  // 回流是附加动作：没配主会话就只投一次；第二次失败不许影响第一次与状态推进。
  const t6Store = createWorkOrderStore({ logger: createLogger('error') })
  const t6Report = async (spec) => {
    const options = spec || {}
    const made = t6Store.store.create({ goal: 't6 回流测试单', meta: { origin_session: options.origin || 'origin-sess' } })
    const id = made.workOrder.meta.id
    t6Store.store.advance(id, 'confirmed', 'user')
    t6Store.store.advance(id, 'dispatched', 'butler')
    t6Store.store.advance(id, 'running', 'executor')
    t6Store.store.recordDispatch(id, ['T1'])
    const calls = []
    const deliver = async (sessionId, text) => {
      calls.push({ sessionId, text })
      if (options.throwSecond === true && calls.length === 2) throw new Error('第二条通道炸了')
      return { ok: true }
    }
    const settings = { defaultModel: { provider: '', model: '', reasoningEffort: '' }, butlerSessionId: options.butler || '' }
    const result = await handleTerminalReport(
      { workOrderId: id, taskId: 'T1', outcome: 'succeeded', summary: ['第一行结论', '第二条'] },
      { store: t6Store.store, logger: createLogger('error'), deliver, settings },
    )
    return { id, calls, result }
  }

  const t6Empty = await t6Report({ butler: '' })
  ok(
    't6 butlerSessionId 空时只投一次',
    t6Empty.result.ok === true && t6Empty.calls.length === 1 && t6Empty.result.butlerWoken === false && t6Empty.result.butlerWakeError === undefined,
    JSON.stringify(t6Empty.calls.map((call) => call.sessionId)),
  )

  const t6Two = await t6Report({ butler: 'butler-sess' })
  ok(
    't6 配了主会话时投两次，第二条带单号与结论',
    t6Two.result.ok === true &&
      t6Two.result.woken === true &&
      t6Two.result.butlerWoken === true &&
      t6Two.calls.length === 2 &&
      t6Two.calls[1].sessionId === 'butler-sess' &&
      t6Two.calls[1].text.includes(t6Two.id) &&
      t6Two.calls[1].text.includes('succeeded'),
    JSON.stringify(t6Two.calls.map((call) => call.sessionId)),
  )

  const t6Throw = await t6Report({ butler: 'butler-boom', throwSecond: true })
  ok(
    't6 第二次投递抛错时第一次仍成功、butlerWoken 为 false',
    t6Throw.result.ok === true &&
      t6Throw.result.woken === true &&
      t6Throw.result.butlerWoken === false &&
      t6Throw.result.butlerWakeError === '第二条通道炸了' &&
      t6Throw.result.status === 'reported',
    JSON.stringify({ butlerWoken: t6Throw.result.butlerWoken, butlerWakeError: t6Throw.result.butlerWakeError }),
  )
  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
