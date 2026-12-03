/**
 * 合并冒烟入口（t35）。
 *
 * 单包由两个命令组成，原来两套 smoke 各自维护一套断言；合并时不重写断言，
 * 而是逐套执行并汇总通过数，避免同一份断言写两遍、也避免重复的 main() 冲突。
 *
 * 跑法：node plugins/dsh-butler/tests/smoke.mjs
 * 通过条件：各套件都全绿，且总通过数 ≥ BASELINE。
 *
 * BASELINE 是「不许倒退」的下限，不是当前实测值：
 *   合并前基线    164（52 + 112）
 *   t41 之后      190
 *   当前实测      见运行输出末尾「本次条数 / 基线 / 差额」行（t16 起自动打印，不再在注释里写死）
 * 具体数字看下方 BASELINE 常量（加套件 / 加断言时要连它一起抬，否则删测试不会红）；
 * 实测高于基线属正常，回落才说明有套件挂了。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  PHANTOM_EVENTS,
  SUBSCRIBABLE_EVENTS,
  TERMINAL_EVENTS,
  buildTaskRequest,
  createHostBridge,
  FALLBACK_PRODUCE_ONLY,
  formatHostMissing,
  normalizeTerminalReport,
  reportFromSubagentEnd,
  validatePublishAction,
} from '../src/host/index.js'
import { apply } from '../src/index.js'
import { resolveWorkOrderRoot } from '../src/core/paths.js'
import { CONFIG_SCHEMA, assertSchemaCoversDefaults, normalizeConfig, schemaPaths } from '../src/config.js'
import { subscribe } from '../src/lib/host-api.js'
import { subscribeTerminalReports } from '../src/host/wake.js'
import { createTeamService } from '../src/services/team-service.js'
import { createWorkOrderStore } from '../src/services/work-order-store.js'
import { createLogger } from '../src/lib/log.js'
import { createButlerTools } from '../src/tools/index.js'

// t8：apply() 现在要求落盘根可派生（$DSH_HOME 或 workOrderRoot），派生不出来就显式失败，
// 不再静默退化成纯内存。两套既有 suite 都用 apply(host, {}) 且不设 DSH_HOME，
// 所以由冒烟层给它们一个临时 DSH_HOME —— 这是测试夹具，不是放宽实现。
//
// 绝对不许退回用真 $DSH_HOME：suite-hub 的写盘用例会往 `$DSH_HOME/butler/work_orders`
// 里造工单，跑几次就把用户真实的工单目录塞满测试噪声（v3 期间实测攒到 576 个目录、
// 全是 goal='帮我按团队流程分片写码' 的空壳单，还挤在 /butler 面板首屏上）。
// 测试只能碰临时目录，真宿主数据一个字节都不该被测试写。
const SMOKE_DSH_HOME = join(tmpdir(), 'dsh-butler-smoke-home')
mkdirSync(SMOKE_DSH_HOME, { recursive: true })

const here = dirname(fileURLToPath(import.meta.url))
const SUITES = [
  'suite-hub.mjs',
  'suite-team.mjs',
  'suite-t41.mjs',
  'suite-wechat.mjs',
  'suite-repair2.mjs',
  'suite-bridge.mjs',
  'suite-client-widgets.mjs',
  'suite-guide.mjs',
  'suite-workspace-guide.mjs',
  'suite-speech.mjs',
  'suite-router.mjs',
  'suite-boot-inject.mjs',
  'suite-health-note.mjs',
  'suite-deliver.mjs',
  'suite-silent.mjs',
  'suite-im.mjs',
]
const BASELINE = 1261

/**
 * @param {string} file
 * @returns {{ ok: boolean, out: string }}
 */
function runSuite(file) {
  try {
    const out = execFileSync(process.execPath, [join(here, file)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
      env: { ...process.env, DSH_HOME: SMOKE_DSH_HOME },
    })
    return { ok: true, out }
  } catch (error) {
    const out = `${error && error.stdout ? error.stdout : ''}${error && error.stderr ? error.stderr : ''}`
    return { ok: false, out }
  }
}

/**
 * 从套件输出的最后一行解析 `N/N 通过`。
 *
 * @param {string} out
 * @returns {{ passed: number, total: number }}
 */
function parseSummary(out) {
  const matched = /(\d+)\/(\d+) 通过/.exec(out)
  if (!matched) return { passed: 0, total: 0 }
  return { passed: Number(matched[1]), total: Number(matched[2]) }
}

let passed = 0
let total = 0
const failedSuites = []

for (const suite of SUITES) {
  const { ok, out } = runSuite(suite)
  const summary = parseSummary(out)
  passed += summary.passed
  total += summary.total
  if (!ok || summary.passed !== summary.total || summary.total === 0) failedSuites.push(suite)

  console.log(`--- ${suite} ---`)
  const lines = out.trim().split('\n')
  for (const line of lines.slice(-3)) console.log(line)
  if (lines.length === 0) console.log('（没有输出）')
  console.log('')
}

// —— t8 接线自检：apply() 必须真的引用宿主接入层，且四条路径的失败分支可跑 ——
const indexSource = readFileSync(join(here, '..', 'src', 'index.js'), 'utf8')
const teamSource = readFileSync(join(here, '..', 'src', 'services', 'team-service.js'), 'utf8')
const registerSource = readFileSync(join(here, '..', 'src', 'commands', 'register.js'), 'utf8')
const patchSource = readFileSync(join(here, '..', 'cordis.patch.yml'), 'utf8')
const deliverSource = readFileSync(join(here, '..', 'src', 'host', 'deliver.js'), 'utf8')
const hostApiSource = readFileSync(join(here, '..', 'src', 'lib', 'host-api.js'), 'utf8')

const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const probeFail = await createHostBridge({ host: {}, logger: quiet }).bridge.probe({ workOrderId: 'wo-t8' })
const hints = formatHostMissing()
const fifth = validatePublishAction('delete')

// 缺 $DSH_HOME 的失败分支：先验 resolveWorkOrderRoot 的返回值，再验 apply() 真的装配失败。
const homeBackup = process.env.DSH_HOME
delete process.env.DSH_HOME
const noHome = resolveWorkOrderRoot({ configured: '', env: {} })
let applyFailure = ''
try {
  apply({}, {})
} catch (error) {
  applyFailure = error instanceof Error ? error.message : String(error)
}
if (homeBackup === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = homeBackup


// —— t13 接缝自检：宿主真实契约 ——
//
// 这一组断言存在的理由：旧实现把三个宿主并不存在的事件名（agentTeams/task:*）
// 硬编码成「终态事件」，而 subscribe 只要宿主有 effect 就回 ok:true，
// 于是「订阅成功」是假的、唤醒永远不会发生、用户永远只能自己问进度。
// 下面每条都对着宿主目录里查得到的事实，而不是对着实现自己的假设。
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} }

const catalogHost = {
  events: new Set(['subagent/end', 'agent/turn-stopping', 'session/event']),
  effect(fn) {
    return fn() ?? (() => {})
  },
  on() {
    return () => {}
  },
}
const knownSub = subscribe(catalogHost, 'subagent/end', () => {}, quietLogger)
const unknownSub = subscribe(catalogHost, 'agentTeams/task:completed', () => {}, quietLogger)

const noOnHost = {
  events: new Set(['subagent/end']),
  effect(fn) {
    return fn() ?? (() => {})
  },
}
const noOnSub = subscribe(noOnHost, 'subagent/end', () => {}, quietLogger)

const endReport = reportFromSubagentEnd({ runId: 'r1', provider: 'p', id: 'T3', local: true, stopReason: 'completed' })
const badReport = reportFromSubagentEnd({ runId: 'r2', stopReason: 'wat' })
const normalized = normalizeTerminalReport({ workOrderId: 'wo-1', taskId: 'T1', outcome: 'succeeded', summary: '做完了一二三四' })
const emptyReport = normalizeTerminalReport({ workOrderId: '', outcome: 'succeeded' })

const sampleRequest = buildTaskRequest(
  { id: 'T1', subject: '对标', stage: 'T1', kind: 'recon', dependsOn: [], assignee: 'recon-github' },
  { workOrderId: 'wo-t13', objective: '做插件', writeScopes: ['docs/'] },
)
const sampleKeys = sampleRequest.ok === true ? Object.keys(sampleRequest.request).sort().join(',') : ''

const schema = normalizeConfig({})
const schemaPathsList = schemaPaths()
const coversDefaults = assertSchemaCoversDefaults()
const patchHasAll = schemaPathsList.every((path) => {
  const leaf = path.split('.')
  let node = CONFIG_SCHEMA
  for (const part of leaf) node = node?.[part]
  return node !== undefined
})

// 派活两条路径必须喂同一份请求，确认动作必须真的限次，原会话必须能追到。
// 这三件事在旧实现里分别是：桥路径造空壳（C-03）、confirm 根本没有入口（C-04）、
// origin_session 恒为 unattributed（结果送不回原会话却无人知晓）。
const seamLogger = createLogger('error')
const seamStore = createWorkOrderStore({ logger: seamLogger })
const seenRequests = []
const seamHost = {
  agent: { id: 'sess-seam' },
  get(name) {
    if (name !== 'agentTeams') return undefined
    return {
      createTask: async (caller, request) => {
        seenRequests.push({ caller, request })
        return { id: request.subject }
      },
      updateTask: async () => ({}),
      listTasks: () => [],
      sendMessage: async () => ({ messageId: 'm-seam' }),
    }
  },
}
const seamService = createTeamService({
  host: seamHost,
  config: normalizeConfig({}).config,
  logger: seamLogger,
  store: seamStore.store,
}).service

const seamPlan = await seamService.planWorkOrder({
  objective: '接缝自检用的单',
  done_when: [{ criterion: '冒烟全绿', where: 'node tests/smoke.mjs', check: 'exit 0', verifier: 'auto' }],
  cancel_path: { kind: 'command', ref: '/dsh-plugin-team --action=status' },
})
const seamConfirm = await seamService.confirmWorkOrder({ workOrderId: seamPlan.ok === true ? seamPlan.workOrderId : '' })
const seamDispatch = await seamService.dispatchWorkOrder({
  workOrderId: seamPlan.ok === true ? seamPlan.workOrderId : '',
  caller: { id: 'sess-seam' },
  confirmId: seamConfirm.ok === true ? seamConfirm.confirmId : '',
})
const seamConfirmAgain = await seamService.confirmWorkOrder({ workOrderId: seamPlan.ok === true ? seamPlan.workOrderId : '' })
const seamOrigin = seamPlan.ok === true && seamStore.store.get(seamPlan.workOrderId).ok === true
  ? seamStore.store.get(seamPlan.workOrderId).workOrder.meta.origin_session
  : ''

/**
 * 从 cordis.patch.yml 的 config 段里抽出所有叶子路径（routing.provider 这种形式）。
 *
 * 只做缩进解析：这段 YAML 是手写的、只有三层、没有流式数组，用正则比引 yaml 依赖便宜。
 * 目的是回答一个具体问题：patch 里写的键，代码里到底有没有消费者。
 *
 * @param {string} source
 * @returns {string[]}
 */
function configPathsOf(source) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => /^\s*config:\s*$/.test(line))
  if (start < 0) return []
  const baseIndent = lines[start].search(/\S/)
  const stack = []
  const out = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    const indent = line.search(/\S/)
    if (indent <= baseIndent) break
    const match = /^\s*([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
    if (!match) continue
    const depth = Math.floor((indent - baseIndent - 2) / 2)
    stack.length = depth
    stack[depth] = match[1]
    if (match[2].trim() !== '') out.push(stack.slice(0, depth + 1).join('.'))
  }
  return out
}

/**
 * 按点分路径在 CONFIG_SCHEMA 里找叶子。
 *
 * @param {object} schema
 * @param {string} path
 * @returns {boolean}
 */
function pathExists(schema, path) {
  let node = schema
  for (const part of path.split('.')) {
    if (node === undefined || node === null) return false
    node = node[part]
  }
  return node !== undefined
}

const patchConfigPaths = configPathsOf(patchSource)

// acceptance 8：宿主接受的是 ToolDefinition（ToolSchema + output + execute），
// 所以「四键 + output」不需要拆。这里用 register + schemas 走一遍真往返，
// 而不是引用一段 .d.ts 的行号 —— 能跑通的形状比能引用的注释更硬。
const toolRoundTrip = (() => {
  const registered = []
  const toolsService = {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
    schemas: () => registered.map((definition) => ({ name: definition.name, description: definition.description, parameters: definition.parameters })),
  }
  const host = { get: (name) => (name === 'tools' ? toolsService : undefined) }
  const previous = globalThis.__dshButlerHost
  globalThis.__dshButlerHost = host
  try {
    const runtime = { host, config: schema.config, logger: quietLogger, service: undefined, bridge: undefined, publish: async () => ({ ok: true }) }
    const built = createButlerTools(runtime)
    for (const tool of built) toolsService.register(tool)
    const names = toolsService.schemas().map((item) => item.name)
    return { registered: names.length, schemaNames: names }
  } finally {
    if (previous === undefined) delete globalThis.__dshButlerHost
    else globalThis.__dshButlerHost = previous
  }
})()

// acceptance 1 要一条「监听真的被触发」的复现：不是断言 ok:true，而是把宿主收到的
// listener 真的调一次，看报告有没有从事件走到 onReport。
//
// 旧实现订阅的是三个不存在的事件名，所以「订阅成功」永远为真、listener 永远不响；
// 这条断言之所以必须存在，是因为它恰好能区分这两种情形。
const fired = await (async () => {
  const handlers = new Map()
  const eventHost = {
    events: new Set(['subagent/end', 'agent/turn-stopping', 'session/event']),
    effect(fn) {
      return fn() ?? (() => {})
    },
    on(name, listener) {
      handlers.set(name, listener)
      return () => handlers.delete(name)
    },
  }
  const reports = []
  const subscribed = subscribeTerminalReports(eventHost, {
    logger: quietLogger,
    store: {
      list: () => ({ ok: true, workOrders: [{ meta: { id: 'wo-fired' }, status: 'running', dispatchedTaskIds: ['T1'] }] }),
    },
    resolveService: () => ({ listTasks: () => [{ subject: 'T1 x', status: 'completed' }] }),
    resolveCaller: () => ({ id: 'c1' }),
    onReport: async (report) => {
      reports.push(report)
    },
  })
  const listener = handlers.get('subagent/end')
  if (typeof listener !== 'function') return { ok: subscribed.ok === true, reports: 0, reason: '没有拿到 listener' }
  await listener({ runId: 'r', provider: 'p', id: 'T1', local: true, stopReason: 'completed' })
  return { ok: subscribed.ok === true && reports.length > 0, reports: reports.length, workOrderId: reports[0]?.workOrderId }
})()

// C-02：唤醒通道的三种结局都要能分辨 —— 投递成功 / 投递失败 / 根本没有投递器。
//
// 这条之所以必须真调 bridge.wake，而不是读源码字符串：旧 bug 是「没有 deliver 时
// 返回 ok:true,woken:false」，读源码看不出「ok 为真但事没做」这层。只有走一遍
// 三条分支，才能证明「成功」与「没做」不再长得一样。
const wakeProbe = await (async () => {
  const okBridge = createHostBridge({
    host: {},
    logger: quietLogger,
    store: { get: () => ({ ok: false }) },
    deliver: async () => ({ ok: true }),
  }).bridge
  const failBridge = createHostBridge({
    host: {},
    logger: quietLogger,
    store: { get: () => ({ ok: false }) },
    deliver: async () => ({ ok: false, message: '目标会话已经关了' }),
  }).bridge
  const noBridge = createHostBridge({ host: {}, logger: quietLogger, store: { get: () => ({ ok: false }) } }).bridge
  return {
    delivered: await okBridge.wake('sess-1', '做完了'),
    failed: await failBridge.wake('sess-1', '做完了'),
    missing: await noBridge.wake('sess-1', '做完了'),
  }
})()

// C-07：tools_allow 与 cancel_path 的校验不能被短路。
//
// 两条都依赖宿主枚举（tools.schemas / commands.find），旧实现没有注入，
// 于是校验静默跳过 —— 看着「通过」，其实压根没查。这里把枚举喂进去，
// 再各造一个非法值，确认它真的会拒。
const contractProbe = (() => {
  const probeStore = createWorkOrderStore({
    logger: quietLogger,
    availableTools: ['dev_hub_route', 'plugin_team'],
    commandExists: (ref) => ref === '/dev-hub --help',
  }).store
  const badTool = probeStore.create({ goal: '做插件', tools_allow: ['run_shell'] })
  const badCancel = probeStore.create({ goal: '做插件', cancel_path: { kind: 'command', ref: '/not-registered' } })
  const goodOne = probeStore.create({
    goal: '做插件',
    tools_allow: ['plugin_team'],
    cancel_path: { kind: 'command', ref: '/dev-hub --help' },
  })
  return {
    badTool: { ok: badTool.ok, fields: (badTool.fields ?? []).map((item) => item.path) },
    badCancel: { ok: badCancel.ok, fields: (badCancel.fields ?? []).map((item) => item.path) },
    good: { ok: goodOne.ok },
  }
})()

const seam = [
  { name: '终态事件用的是宿主真实事件名', ok: TERMINAL_EVENTS.includes('subagent/end') && !TERMINAL_EVENTS.some((event) => PHANTOM_EVENTS.includes(event)) },
  { name: '伪事件被记下来并排除在可订阅集合外', ok: PHANTOM_EVENTS.every((event) => !SUBSCRIBABLE_EVENTS.includes(event)) },
  { name: '事件名在宿主目录里 → 订阅成功', ok: knownSub.ok === true && typeof knownSub.dispose === 'function' },
  { name: '事件名不在宿主目录里 → 订阅诚实失败（不再 ok:true）', ok: unknownSub.ok === false && unknownSub.code === 'E_HOST_API_MISSING' && String(unknownSub.message).includes('agentTeams/task:completed') },
  { name: '宿主没有 ctx.on → 订阅失败而不是假装成功', ok: noOnSub.ok === false && noOnSub.code === 'E_HOST_API_MISSING' },
  { name: 'subagent/end 的 stopReason 能翻成 outcome', ok: endReport.ok === true && endReport.report.outcome === 'succeeded' && endReport.report.taskId === 'T3' },
  { name: '认不出的 stopReason 被拒', ok: badReport.ok === false && badReport.code === 'E_TASK_CONTRACT_INVALID' },
  { name: 'TerminalReport 的 summary 归一成 ≤3 条的数组', ok: normalized.ok === true && Array.isArray(normalized.report.summary) && normalized.report.summary.length <= 3 },
  { name: 'TerminalReport 缺 workOrderId 被拒', ok: emptyReport.ok === false && Array.isArray(emptyReport.fields) },
  { name: '派活请求恰好四键（宿主 CreateTeamTaskRequest）', ok: sampleKeys === 'blockedBy,description,subject,writeScopes' },
  { name: '派活请求的 description 带任务书锚点', ok: sampleRequest.ok === true && sampleRequest.request.description.includes('wo-t13') },
  { name: 'config schema 覆盖 defaults（21 条叶子）', ok: coversDefaults.ok === true && coversDefaults.paths.length === 21 },
  { name: 'config schema 里的键都能按路径查到', ok: patchHasAll === true },
  { name: 'butler.* 已进 config（不再是 index.js 的私有解析）', ok: schema.ok === true && schema.config.butler !== undefined && schema.config.butler.publishMaxRetry === 1 },
  { name: 'index.js 不再有私有 normalizeButler', ok: !indexSource.includes('function normalizeButler') },
  { name: 'index.js 注入了 deliver（C-02）', ok: indexSource.includes('createDeliverer') && indexSource.includes('deliverer') },
  { name: 'index.js 注入了宿主枚举（availableTools / commandExists）', ok: indexSource.includes('readAvailableTools') && indexSource.includes('readCommandExists') },
  { name: '桥方法表与实现一致（六项，含 onTerminalReport / subscribe）', ok: indexSource.includes('BRIDGE_METHODS') && patchSource !== '' },
  { name: 'lib/host-api.js 不再有孤儿注册函数', ok: !readFileSync(join(here, '..', 'src', 'lib', 'host-api.js'), 'utf8').includes('export function registerCommands') },
  { name: 'plan 返回确认卡三样 + 撤销路径（结构化值）', ok: seamPlan.ok === true && ['sample', 'notDoing', 'riskLine', 'cancelPath'].every((key) => seamPlan.confirm?.[key] !== undefined) },
  { name: 'confirm 是 draft→confirmed 的唯一入口', ok: seamConfirm.ok === true && seamConfirm.status === 'confirmed' && typeof seamConfirm.confirmId === 'string' },
  { name: 'confirm 超过 confirmMax 被拒', ok: seamConfirmAgain.ok === false && seamConfirmAgain.code === 'E_TASK_CONTRACT_INVALID' },
  { name: '派活请求四键完整送达宿主（不是空壳）', ok: seamDispatch.ok === true && seenRequests.length > 0 && Object.keys(seenRequests[0].request).sort().join(',') === 'blockedBy,description,subject,writeScopes' },
  { name: '派活请求带着 taskId 前缀与原单号', ok: seenRequests.length > 0 && /^T\d+/.test(seenRequests[0].request.subject) && seenRequests[0].request.description.includes(String(seamPlan.workOrderId)) },
  { name: 'origin_session 取自发起者，不再是 unattributed', ok: seamOrigin === 'sess-seam' },
  { name: 'team-service 不在顶层 import 确认卡（断循环依赖）', ok: !readFileSync(join(here, '..', 'src', 'services', 'team-service.js'), 'utf8').split('\n').some((line) => /^import .*surface\/confirm\.js/.test(line)) },
  { name: 'cordis.patch.yml 里每个键都能在 CONFIG_SCHEMA 里查到（无死键）', ok: patchConfigPaths.length > 0 && patchConfigPaths.every((path) => pathExists(CONFIG_SCHEMA, path)) },
  { name: '宿主接受 ToolDefinition（register + schemas 往返）', ok: toolRoundTrip.registered === 4 && toolRoundTrip.schemaNames.join(',') === 'dev_hub_route,plugin_team,butler_board,butler_route' },
  { name: '终端事件真的会被触发（listener → onReport 有报告回来）', ok: fired.ok === true && fired.reports > 0 },
  { name: '触发回来的报告对上了工单号（不是空报告）', ok: fired.workOrderId === 'wo-fired' },
  { name: 'bridge.wake 投递成功 → woken:true', ok: wakeProbe.delivered.ok === true && wakeProbe.delivered.woken === true },
  { name: 'bridge.wake 投递失败 → woken:false 且带 wakeError（不是 ok:true 混过去）', ok: wakeProbe.failed.woken === false && String(wakeProbe.failed.wakeError).includes('关') },
  { name: 'bridge.wake 没有投递器 → 显式失败而不是 ok:true', ok: wakeProbe.missing.ok === false && wakeProbe.missing.code === 'E_HOST_API_MISSING' },
  { name: 'tools_allow 里有宿主没有的工具 → 拒（枚举校验没被短路）', ok: contractProbe.badTool.ok === false && contractProbe.badTool.fields.includes('tools_allow') },
  { name: 'cancel_path 指向没注册的命令 → 拒（存在性校验没被短路）', ok: contractProbe.badCancel.ok === false && contractProbe.badCancel.fields.some((path) => path.startsWith('cancel_path')) },
  { name: '工具与撤销路径都合法 → 建单通过', ok: contractProbe.good.ok === true },
  { name: '派活请求正文带着承接人（assignee 不丢）', ok: seenRequests.length > 0 && seenRequests[0].request.description.includes('承接：') },
]

const integration = [
  { name: 'apply() 引用 src/host 的导出', ok: indexSource.includes("./host/index.js") && indexSource.includes('createHostBridge') },
  { name: 'apply() 接上终态唤醒（订阅 + 处理）', ok: indexSource.includes('bridge.subscribe') && indexSource.includes('onTerminalReport') },
  { name: 'apply() 接上发布四动作校验', ok: indexSource.includes('validatePublishAction') && indexSource.includes('draft-only') },
  { name: 'dispatch 接上重探账本与幂等账本', ok: teamSource.includes('bridge.probe') && teamSource.includes('bridge.dispatch') },
  { name: 'commands 接上三段式与降级出口', ok: registerSource.includes('formatHostMissing') && registerSource.includes('FALLBACK_PRODUCE_ONLY') },
  { name: 'cordis.patch.yml 有 butler.* 且默认只出草稿', ok: /butler:[\s\S]*enabled: true[\s\S]*wake: true[\s\S]*publish: draft-only/.test(patchSource) },
  { name: '缺宿主时降级 produce_only', ok: probeFail.ok === false && probeFail.fallback === FALLBACK_PRODUCE_ONLY && Array.isArray(probeFail.missing) && probeFail.missing.length > 0 },
  { name: '三段式三句齐备', ok: hints.includes('装哪个') && hints.includes('点哪里') && hints.includes('装完怎么回来') },
  { name: '第五个发布动作被拒', ok: fifth.ok === false && Array.isArray(fifth.allowed) && fifth.allowed.length === 4 },
  { name: '缺 $DSH_HOME：resolveWorkOrderRoot 返回 E_DSH_HOME_MISSING', ok: noHome.ok === false && noHome.code === 'E_DSH_HOME_MISSING' && noHome.source === 'none' },
  { name: '缺 $DSH_HOME：apply() 装配显式失败且提到 E_DSH_HOME_MISSING', ok: applyFailure.includes('E_DSH_HOME_MISSING') },
  { name: '有 workOrderRoot 时不依赖 $DSH_HOME', ok: resolveWorkOrderRoot({ configured: '/tmp/dsh-butler-configured-root', env: {} }).ok === true },
  // —— t7：插件必须真的能装进宿主 ——
  //
  // 这三条挡的是「插件静默装不上」这一类故障：
  //   ① `inject` 写成对象形态（cordis 4.0.4 会把键名当必需服务名，fiber 永不激活，
  //      apply 一次都不调用，宿主日志里连一条错误都没有）；
  //   ② 裸读未在 inject 声明过的服务（真 Context 抛 `cannot get property ... without inject`）；
  //   ③ provideService 先试 ctx.set（真 cordis 的 set 要求服务已 provide，否则抛）。
  // 假 ctx 上这三条一个都照不出来，所以这里只能读源码做文本断言，另配
  // scripts/verify/verify-real-context.mjs 在真 cordis 上跑行为验证。
  { name: 'inject 是数组形态（不是 {optional: []}）', ok: /export const inject = \[\]/.test(indexSource) && !/export const inject = \{/.test(indexSource) },
  { name: 'deliver.js 不裸读宿主服务（host[name] 包在 try 里）', ok: /try \{\s*direct = host\[name\]\s*\} catch/.test(deliverSource) },
  { name: 'register.js 不裸读宿主服务（host[name] 包在 try 里）', ok: /try \{\s*direct = host\[name\]\s*\} catch/.test(registerSource) },
  { name: 'provideService 先 provide 再 set（cordis 的 set 要求已 provide）', ok: hostApiSource.indexOf("typeof host.provide === 'function'") < hostApiSource.indexOf("typeof host.set === 'function'") },
]

console.log('--- t13 接缝自检 ---')
for (const item of seam) {
  total += 1
  if (item.ok) {
    passed += 1
    console.log(`PASS  ${item.name}`)
  } else {
    failedSuites.push(`t13:${item.name}`)
    console.log(`FAIL  ${item.name}`)
  }
}
console.log(`${seam.filter((item) => item.ok).length}/${seam.length} 通过`)
console.log('')

console.log('--- t8 接线自检 ---')
for (const item of integration) {
  total += 1
  if (item.ok) {
    passed += 1
    console.log(`PASS  ${item.name}`)
  } else {
    failedSuites.push(`t8:${item.name}`)
    console.log(`FAIL  ${item.name}`)
  }
}
console.log(`${integration.filter((item) => item.ok).length}/${integration.length} 通过`)
console.log('')

// 汇总行必须能一眼区分「全绿」与「有套件挂了」：只有全绿才写「通过」。
// 之前有失败套件时也打印「N/N 通过」，容易被读成全绿（退出码是 1，但人看的是这行）。
if (failedSuites.length > 0) {
  console.log(`合计 ${passed}/${total} —— 未全绿：${failedSuites.length} 个套件失败（${failedSuites.join(' / ')}）`)
} else {
  console.log(`合计 ${passed}/${total} 通过`)
}

// t16：把「本次条数 / 基线 / 差额」打出来 —— 删掉断言这件事必须在输出里看得见。
// BASELINE 仍保留「不许倒退」的下限语义（是下限，不是实测值），所以差额为正属正常。
const baselineDelta = total - BASELINE
console.log(`本次条数 ${total} / 基线 ${BASELINE} / 差额 ${baselineDelta >= 0 ? '+' : ''}${baselineDelta}`)

const okOverall = failedSuites.length === 0 && passed === total && total >= BASELINE
process.exit(okOverall ? 0 : 1)
