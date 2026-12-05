/**
 * pluginTeam 服务 —— dev-hub 的 team 链通过它调用本插件。
 *
 * 职责：plan（产任务书 + 任务图）/ dispatch（重探后派活）/ status（读状态机）/ report（收终态）。
 * 不做：不实现队列、不重试、不定时、不起子进程（captain 约束 2 / 任务书 §二.2）。
 */

import { CODES, fail } from '../lib/errors.js'
import { agentTeamsApi, resolveService } from '../lib/host-api.js'
import { createSession as launchSession } from '../session/launcher.js'
import { membersFor } from '../members.js'
import { WORK_ORDER_FIELDS } from '../schema/index.js'
import { buildTaskGraph, readyTasks } from '../orchestrator.js'
import { buildTaskRequest } from '../host/task-request.js'
import { assertWorkOrderReady } from '../host/contract-gate.js'
import { hasTerminalContent, normalizeTerminalReport } from '../host/terminal-report.js'
import { REVIEW_CHECKLIST_PATH, renderStageTable, validateStageArtifacts } from '../stages.js'
import { probeAgentTeams } from './host-probe.js'
import { budgetAttention } from './attention-budget.js'
import { describeIllegalTransition, isStalledOrder } from '../core/state-machine.js'
import { recordAudit } from '../core/audit.js'
import { gateFor } from '../core/permission.js'
import { gateFailure } from '../org/contract.js'
import { ROLE_IDS, composeRole } from '../org/matrix.js'
import { emitChanged } from '../web/changed.js'

/**
 * 懒加载：`surface/confirm.js` 与 `host/wake.js` 都**不能**在模块顶层 import。
 *
 * 依赖链是这样的：
 *   services/team-service.js → surface/confirm.js → commands/index.js
 *     → commands/dsh-plugin-team.js → services/team-service.js（回来拿 ACTIONS）
 * 只要 team-service 在模块体求值前就把这条链拉起来，`dsh-plugin-team.js` 顶层的
 * `new Set(ACTIONS)` 就会撞上 TDZ：`Cannot access 'ACTIONS' before initialization`。
 * 凡是「先 import team-service 再 import 别的」的入口（examples/minimal.mjs、
 * 直接跑 store 的探针脚本）都会当场崩，而单测因为 import 顺序不同恰好躲过去了。
 *
 * 改成运行时才 import，环就自然断开：那时候 ACTIONS 早就初始化完了。
 * 命令层与确认卡的源码一个字不动。
 *
 * @returns {Promise<object>}
 */
function loadConfirmSurface() {
  if (confirmSurfacePromise === undefined) confirmSurfacePromise = import('../surface/confirm.js')
  return confirmSurfacePromise
}

/**
 * 懒加载终态处理（`host/wake.js` 经 `surface/index.js` 回指同一批模块，理由同上）。
 *
 * @returns {Promise<object>}
 */
function loadWake() {
  if (wakePromise === undefined) wakePromise = import('../host/wake.js')
  return wakePromise
}

let confirmSurfacePromise
let wakePromise

/** 服务名。dev-hub 侧以 inject: { optional: ['pluginTeam'] } 软依赖它。 */
export const SERVICE_NAME = 'pluginTeam'

/**
 * 取「当前发起者」——「这个动作是谁让我做的」。
 *
 * 只有两个来源，按顺序：`agents` 服务的 `currentInitiator()`，以及宿主的 `host.agent`
 * 便捷属性（老宿主 / 测试夹具仍会直接挂它，例如 `tests/smoke.mjs` 的 `seamHost`）。
 *
 * 为什么要这个函数：`host.agent ?? host.get('agents')?.…()` 这种写法在真 fiber 里是坏的。
 * 可选链 `?.` **不捕获抛错**，而 cordis 的 Proxy get 陷阱抛的正是错 —— 于是 `??` 右侧
 * 永远走不到，调用点每次都要吃一条 unhandledRejection（t10 实测：`subagent/end` 一带三
 * 个事件，每来一次就炸一次，终态对账静默失效）。
 *
 * 放在这里而不是 lib/host-api.js：它和同文件的 originSessionOf 是同一件事（「发起者是谁」），
 * 而 originSessionOf 正调用它。
 *
 * 两个来源都包 try/catch，取不到返回 undefined，调用方按「没有发起者」处理。
 *
 * @param {object} host
 * @returns {{ id?: string, sessionId?: string } | undefined}
 */
export function currentInitiatorOf(host) {
  const agents = resolveService(host, 'agents')
  if (agents && typeof agents.currentInitiator === 'function') {
    try {
      const initiator = agents.currentInitiator()
      if (initiator && typeof initiator === 'object') return initiator
    } catch {
      // 发起者取不到就当没有：这只是兜底来源，不该阻断任何动作。
    }
  }
  if (host && typeof host === 'object') {
    try {
      const direct = host.agent
      if (direct && typeof direct === 'object') return direct
    } catch {
      // 同上：Proxy get 陷阱抛错时当没有。
    }
  }
  return undefined
}

/**
 * 命令行面暴露的七个动作，不许自创第八个。
 *
 * `confirm` 是「draft → confirmed」的唯一实现入口（`confirmWorkOrder`）。
 * t21 F-02 之后它同时暴露到命令面（`--action=confirm`）与工具面（plugin_team），
 * 这样确认卡与 dispatch 的 confirmId 对账在生产路径上真的可达。
 * `pin` 是管家面板的「长期固定」：只改编排元数据，不推进状态机。
 * `cleanup` 是「定期清理」：把过期的终态单标记归档，钉住的跳过。
 */
export const ACTIONS = Object.freeze(['plan', 'confirm', 'dispatch', 'status', 'report', 'pin', 'cleanup'])

/** 确认卡的三样字段与撤销路径，plan 与 confirm 共用。 */
export const CONFIRM_ACTION = 'confirm'

/** 服务对象上的全部方法（诊断与文档用，与实现逐条对应）。 */
export const SERVICE_METHODS = Object.freeze([
  'planWorkOrder(input)',
  'confirmWorkOrder(input)',
  'cancelWorkOrder(input)',
  'closeWorkOrder(input)',
  'resumeWorkOrder(input)',
  'pinWorkOrder(input)',
  'createSession(input)',
  'cleanupWorkOrders(input)',
  'listWorkOrders(input)',
  'dispatchWorkOrder(input)',
  'statusWorkOrder(input)',
  'reportWorkOrder(input)',
])

/**
 * 造服务对象（不负责挂到 ctx，挂载在 src/index.js 里走 host-api 的 provideService）。
 *
 * @param {{ host: object, config: object, logger: object, store: object }} deps
 * @returns {{ ok: true, service: object } | { ok: false, code: string, message: string }}
 */
export function createTeamService(deps) {
  const { host, config, logger, store, bridge, onDispatchStart, deliver } = deps

  /**
   * 唤醒投递器：装配期由 src/index.js 注入（真投递到 origin_session）。
   *
   * 没有就只能是 undefined —— `handleTerminalReport` 会把 `woken:false` 与
   * `wakeError` 如实写进返回体，不假装送回去了。
   */
  const runtimeDeliver = typeof deliver === 'function' ? deliver : undefined

  if (!store || typeof store.create !== 'function') {
    return fail(CODES.HOST_API_MISSING, '任务书存储没有装配，团队服务起不来。', { missing: ['store'] })
  }

  const maxMembers = config.teams.maxMembers
  const confirmMax = config.teams.confirmMax
  /**
   * 权限档位的真实来源。
   *
   * 这一格过去只被 config.js 拿去做枚举校验，算出来的三档没有任何调用方——
   * 也就是说 `butler.permission.mode` 改成 full 还是 readonly，行为一模一样。
   * 现在从这里读一次，交给 `permissionGate`，再由写入口逐次判。
   *
   * 取不到就落 normal：不猜「这台机器是全权限」。猜 full 的后果是
   * 「配置抄漏一行，插件默认放开所有动作」。
   */
  const permissionMode = typeof config?.butler?.permission?.mode === 'string' ? config.butler.permission.mode : 'normal'

  /**
   * 本机绑定的岗位。
   *
   * 为什么岗位来自配置而不是请求：请求里的身份是**客户端可改**的，
   * 拿它做权限等于没有权限（改一行 localStorage 就是老板）。配置是运维侧写下的，
   * 一个进程 / 一台机器绑一个岗位——这是「机房常驻、单实例」形态下的正确粒度。
   *
   * 空串 = 没配岗位。这时走**不带 role 的老路径**，行为与本版之前完全一致。
   * 不编一个默认岗位（比如 owner）——那会让「没配」静默变成「全权限」。
   */
  // 两个来源，优先用装配期注入的那份（测试与多岗位部署走它），其次读配置。
  // 注入优先的理由：配置是「这台机器」的，注入了说明调用方明确指定了「这一次是谁」。
  const injectedRoleId = typeof deps.roleId === 'string' && deps.roleId.trim() !== '' ? deps.roleId.trim() : ''
  const configuredRoleId = injectedRoleId !== ''
    ? injectedRoleId
    : typeof config?.butler?.permission?.role === 'string' && config.butler.permission.role.trim() !== ''
      ? config.butler.permission.role.trim()
      : ''

  /**
   * 岗位对象：配了才组，组不出来就当没配。
   *
   * 组不出来（比如配了个不在册的 id）时**不静默退回无岗位**——
   * 那会把「配错」变成「不判」。这里留一个显式失败，让第一次请求就报出来。
   */
  const configuredRole = (() => {
    if (configuredRoleId === '') return null
    const composed = composeRole(configuredRoleId, { permissionMode })
    return composed.ok ? composed.role : { invalid: true, id: configuredRoleId }
  })()

  /**
   * 父会话传下来的岗位（自己没岗位时才用）。
   *
   * 来源只有一个：派活时父把 `butler.role` 写进子会话上下文，子会话起服务时
   * 以 `deps.parentRoleId` 递进来。**不读环境变量、不读请求体**——
   * 后两者都是调用方可改的，拿它当身份等于没有身份。
   */
  const inheritedRoleId = typeof deps.parentRoleId === 'string' && deps.parentRoleId.trim() !== ''
    ? deps.parentRoleId.trim()
    : ''

  /**
   * 组织存档坏了（存在但读不出 / 校验不过）。
   *
   * 与「本来就没配岗位」必须分开：
   *   没配  → 合法，走两参老路径（本版之前就是这个行为，不能因为引入组织层就把它判死）
   *   坏了  → **fail-closed**：一切写动作按 deny 处理
   *
   * 为什么坏的必须 deny 而不是放行：readOrgState 的取舍是「坏数据不阻塞启动」，
   * 好让用户有界面去修它。这个取舍成立的前提**只有一个**——
   * 允许你启动，但绝不允许你因为数据坏了就放行。
   * 否则坏一个 org.json 就等于把整套权限系统关掉，而每一步都返回 ok:true，
   * 没有任何地方会报错。那是比「插件装不上」危险得多的失败方式。
   */
  const orgBroken = deps.orgBroken === true

  /**
   * 父会话的岗位（可能是空串）。
   *
   * 随派活请求以**结构化字段**交给 `buildTaskRequest`，再由 `roles[]` 回传给
   * 子会话建立方。用来闭合「派活提权」（F3）：父有岗位、子没岗位时，
   * 子不得落回两参老路径。
   *
   * 这里曾有一个 `ROLE_INHERIT_KEY = 'butler.role'` 常量，定义了却从没被使用 ——
   * 后来改成结构化后它彻底没有载体。死常量比不定义更迷惑：后来人会以为那里
   * 有个写入方。已删除（suite-org 有一条断言盯着它不许回来）。
   */
  const parentRoleId = configuredRoleId

  /**
   * 动作面闸门：把「这台机器允许到什么程度」判成一次 allow / ask / deny。
   *
   * 配了岗位就传第三个参数走矩阵（role.denies / limits / 矩阵格全部生效）；
   * 没配就走两参老路径。两条路径共用同一个 gateFor，不另起一套判法。
   *
   * **F3 派活提权的防线在这里**：如果调用方声明了「我是从父会话派下来的」
   * （`deps.parentRoleId` 非空）而自己没有岗位，绝不能落回两参老路径——
   * 那等于派一个子 Agent 就把权限放大到「整台机器」。两条出路：
   * 继承父的岗位，或者直接拒绝并报 E_ORG_ROLE_INHERIT_MISSING。
   * 继承优先，因为这是绝大多数情况的意图；拒绝兜住「父岗位也不在册」那种坏链。
   *
   * @param {string} action
   * @returns {{ decision: 'allow'|'ask'|'deny', mode: string, action: string, role?: string, reason?: string, rule?: number }}
   */
  const permissionGate = (action) => {
    // 组织数据坏了：一律 deny，且说清是数据问题不是权限问题。
    // 这条放在最前面：任何「继承父岗位」「走两参老路径」的兜底都不该盖过它。
    if (orgBroken) {
      return {
        decision: 'deny',
        mode: permissionMode,
        action,
        role: '',
        rule: 0,
        reason: '组织存档存在但读不出或不合约（E_ORG_STATE_BROKEN），权限判定拿不到可信的岗位；按 deny 处理，先修 org.json。',
      }
    }
    // 子会话没岗位但父有：继承父的岗位，不走老路径。
    if (configuredRole === null && inheritedRoleId !== '') {
      const inherited = composeRole(inheritedRoleId, { permissionMode })
      if (inherited.ok) return gateFor(permissionMode, action, inherited.role)
      return {
        decision: 'deny',
        mode: permissionMode,
        action,
        role: inheritedRoleId,
        reason: `E_ORG_ROLE_INHERIT_MISSING：继承自父会话的岗位「${inheritedRoleId}」不在册，子会话不能因此退回无岗位。`,
      }
    }
    if (configuredRole === null) return gateFor(permissionMode, action)
    if (configuredRole.invalid === true) {
      return {
        decision: 'deny',
        mode: permissionMode,
        action,
        role: configuredRole.id,
        reason: `配置里的岗位「${configuredRole.id}」不在册（可选：${ROLE_IDS.join(' / ')}）。`,
      }
    }
    return gateFor(permissionMode, action, configuredRole)
  }

  /**
   * 写入口的统一闸门：deny 直接拒，ask 要求显式确认。
   *
   * 「ask」在这一层的语义是「这一次调用必须带 confirmed: true」——
   * 插件不弹窗，弹窗是界面的事；服务层只能拒绝没带确认的调用。
   * 拒绝体按 src/org/contract.js 的字段契约构造（decision / action / mode 三件齐备），
   * 界面据 decision 二选一：弹确认框（ask）还是弹「你不许」（deny）。
   *
   * 这条字段契约不是随手定的：没有它，界面层不知道拿什么补确认，
   * 结果就是 readonly 档下按钮全灭、用户没有任何办法过关（C35）。
   *
   * @param {string} action
   * @param {object} input
   * @returns {{ ok: true, decision: string } | { ok: false, code: string, message: string }}
   */
  /**
   * 被拒时落一条审计。
   *
   * 依据 docs/组织模型.md §4.6 第 3 条：**403 必须落审计**——
   * 一次被拒是「有人试了一件他不该做的事」，那是安全信号，不是噪声。
   * 只记 decide 的结果，不记凭据、不记对话正文。
   *
   * 落盘失败不影响主流程（审计失败不该把拒绝变成放行），但要把失败说清：
   * 纯内存模式（root 为空）只返回 degraded，不假装写了。
   *
   * @param {{action: string, role: string, mode: string, rule?: number, workOrderId?: string, decision: 'deny'|'ask'}} spec
   */
  const auditDenial = (spec) => {
    let root = ''
    try {
      const described = typeof store.describe === 'function' ? store.describe() : null
      root = described && described.ok === true ? described.root : ''
    } catch {
      root = ''
    }
    const entry = {
      actor: spec.role !== '' ? spec.role : 'anon',
      action: spec.action,
      target: spec.workOrderId ?? '',
      decision: spec.decision === 'deny' ? 'denied' : 'asked',
      gate: 'org-matrix',
      role: spec.role,
      mode: spec.mode,
      rule: spec.rule ?? null,
    }
    const written = recordAudit(root, entry)
    if (written.ok !== true) {
      logger.warn(`越权审计没落盘（${written.code}）：${written.message}`)
    }
    return written
  }

  const requireGate = (action, input) => {
    const gate = permissionGate(action)
    if (gate.decision === 'allow') return { ok: true, decision: 'allow' }
    if (gate.decision === 'deny') {
      auditDenial({
        action,
        role: gate.role ?? configuredRoleId ?? '',
        mode: permissionMode,
        rule: gate.rule,
        workOrderId: typeof input?.workOrderId === 'string' ? input.workOrderId : undefined,
        decision: 'deny',
      })
      return gateFailure({
        decision: 'deny',
        action,
        mode: permissionMode,
        message: `「${action}」在当前档位 / 岗位下不开放：${gate.reason ?? '岗位硬禁。'}`,
      })
    }
    if (input?.confirmed !== true) {
      auditDenial({
        action,
        role: gate.role ?? configuredRoleId ?? '',
        mode: permissionMode,
        rule: gate.rule,
        workOrderId: typeof input?.workOrderId === 'string' ? input.workOrderId : undefined,
        decision: 'ask',
      })
      return gateFailure({
        decision: 'ask',
        action,
        mode: permissionMode,
        message: `「${action}」在当前权限档（${permissionMode}）下要显式确认一次。`,
      })
    }
    return { ok: true, decision: 'ask' }
  }

  /** QF-10：同一工单的并发派活守卫，防两次 dispatch 交叉建任务。 */
  const inFlight = new Set()
  /**
   * 已确认过的确认卡：`workOrderId → { sample, notDoing, riskLine, cancelPath }`。
   *
   * 只是「这次会话里确认过什么」的记忆，不是真相源 —— 真相是工单状态机（draft/confirmed）。
   * 进程重启后这里空，dispatch 会退化成「没有确认参数也放行」，因为状态机已经记着 confirmed。
   */
  const confirmCards = new Map()
  /** 每张单被确认的次数，用于 confirmMax 限次（任务书 §八）。 */
  const confirmCounts = new Map()

  /**
   * 从 plan 的入参里挑出契约字段（16 字段减去 meta / goal）。
   *
   * 只是「搬运」，不校验：校验在 store.create → validatePartialContract 一处做完。
   * 放在这里是为了让 plan 能把人家真给了的东西带下去 —— 旧实现把入参里的
   * done_when / write_scope / tools_allow 全丢了，于是每张单建出来都是半成品。
   *
   * @param {object} input
   * @returns {object}
   */
  function collectContract(input) {
    const out = {}
    if (!input || typeof input !== 'object') return out
    for (const field of WORK_ORDER_FIELDS) {
      if (field === 'meta' || field === 'goal') continue
      if (input[field] !== undefined) out[field] = input[field]
    }
    return out
  }

  /**
   * 原会话 id：入参给了就用入参，否则取宿主当前发起者。
   *
   * 只认能变成字符串、且非空的值；取不到返回空串（交给 store 落 unattributed）。
   *
   * @param {object} input
   * @param {object} host
   * @returns {string}
   */
  function originSessionOf(input, host) {
    const explicit = input?.origin_session ?? input?.originSession
    if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
    // 走 currentInitiatorOf：`host.agent ?? host.get('agents')?.…()` 在真 fiber 里会被
    // Proxy get 陷阱抛错（可选链不捕获抛错），见 lib/host-api.js 该函数的注释。
    const caller = currentInitiatorOf(host)
    const id = caller?.id ?? caller?.sessionId
    return typeof id === 'string' ? id.trim() : ''
  }

  /**
   * 这张单到底有没有声明过契约。
   *
   * 「声明过」= done_when 或 cancel_path 至少写了一样。用来区分两种完全不同的情形：
   *   ① plan 只拿到一句话 → 还没有契约，按临时单放行（不拦，拦了也补不上）
   *   ② 写了 done_when 但缺 verifier → 有契约但不合格，必须硬拒
   *
   * @param {object} workOrder
   * @returns {boolean}
   */
  function declaresContract(workOrder) {
    if (!workOrder || typeof workOrder !== 'object') return false
    const done = Array.isArray(workOrder.done_when) ? workOrder.done_when : []
    if (done.length > 0) return true
    return workOrder.cancel_path !== null && workOrder.cancel_path !== undefined
  }

  /**
   * 造确认卡（任务书 §八：三样 + 一条撤销路径）。
   *
   * 三样都得有真东西：
   *   - 样例：优先用入参给的；没给就用「任务书自己」当 ref（这张单就是现成东西）
   *   - 三条不做：优先用入参 state 的 not_doing；没给就从成员编制推导
   *   - 风险：由 external_side_effect × reversibility 决定（不现编）
   *
   * @param {object} input
   * @param {object} workOrder
   * @returns {{ ok: true, card: object, riskLine: string, cancelPath: object, text: string } | object}
   */
  async function confirmCardOf(input, workOrder) {
    const { renderConfirmCard, riskLineOf } = await loadConfirmSurface()
    const id = workOrder.meta.id
    const externalSideEffect = workOrder.external_side_effect === true
    const reversibility = workOrder.reversibility

    const card = {
      sample:
        input?.sample && typeof input.sample === 'object'
          ? input.sample
          : { kind: 'ref', ref: `work_order:${id}` },
      notDoing: Array.isArray(input?.notDoing) && input.notDoing.length > 0 ? input.notDoing : defaultNotDoing(workOrder),
      externalSideEffect,
      reversibility,
    }

    // 撤销路径默认第一条（--action=status），由 checkCancelPath 校验命令真的注册过。
    if (input?.cancelPath !== undefined) card.cancelPath = input.cancelPath

    const rendered = renderConfirmCard(card)
    if (!rendered.ok) return rendered

    const risk = riskLineOf(externalSideEffect, reversibility)
    if (!risk.ok) return risk

    return {
      ok: true,
      card: { sample: card.sample, notDoing: card.notDoing },
      riskLine: risk.line,
      cancelPath: rendered.cancelPath,
      text: rendered.text,
    }
  }

  /**
   * 三条「不做的事」：从工单的 not_doing 取；空的就按成员编制推。
   *
   * 不硬编码三条假话 —— 那是编造。这里的三条都是这张单本身能兑现的边界。
   *
   * @param {object} workOrder
   * @returns {string[]}
   */
  function defaultNotDoing(workOrder) {
    const stated = Array.isArray(workOrder.not_doing) ? workOrder.not_doing.filter(Boolean) : []
    if (stated.length >= 3) return stated.slice(0, 3)
    const filler = [
      '不改动写面以外的文件',
      '不发布、不提交 git、不装依赖',
      '不替你做验收结论，四审各自出结论',
    ]
    return [...stated, ...filler].slice(0, 3)
  }

  /**
   * 一条任务的写面：优先取任务自带的，其次取成员编制里这个名字的 writeScope。
   *
   * 任务书 §七：写面只提示不拦截（`hintWriteScope`），但**派活时要带给宿主**，
   * 宿主用它做 writeScopeWarnings 提示。所以这里必须真给，不能空。
   *
   * @param {object} workOrder
   * @param {object} task
   * @returns {string[]}
   */
  function writeScopesOf(workOrder, task) {
    if (Array.isArray(task?.writeScopes) && task.writeScopes.length > 0) return [...task.writeScopes]
    if (Array.isArray(workOrder?.write_scope) && workOrder.write_scope.length > 0) {
      return workOrder.write_scope
        .map((entry) => (entry && typeof entry === 'object' ? entry.paths : null))
        .filter(Array.isArray)
        .flat()
        .map(String)
    }
    const members = Array.isArray(workOrder?.members) ? workOrder.members : []
    const member = members.find((candidate) => candidate && candidate.name === task?.assignee)
    if (member && Array.isArray(member.writeScope)) return [...member.writeScope]
    return []
  }

  /**
   * 用户能推的三条边共用这一处（cancel / close / resume）。
   *
   * 只做三件事：空 id 拒；当前状态不在允许集合里就拒（消息里带 describeIllegalTransition
   * 说清「现在为什么不能点」，并给 nextStep.where / nextStep.back）；推进成功发一帧看板变更。
   * 推进本身仍然只走 store.advance 一处，不新开第二条写路径。
   *
   * @param {object} input
   * @param {{ verb: string, to: string, from: string[], changedBy: string, where: string, back: string, action?: string }} spec
   * @returns {object}
   */
  function advanceByUser(input, spec) {
    const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
    if (id === '') {
      return fail(CODES.TASK_CONTRACT_INVALID, `${spec.verb} 必须带 workOrderId。`, {
        fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
      })
    }

    // 权限闸门：三条用户边各带一个动作名（cancel/close 走 cleanup，resume 走 dispatch）。
    // normal 档下这三个动作都是 allow，行为与改造前一致；readonly 档下会变成 ask，
    // 必须显式带 confirmed:true —— 这就是「改了 mode 能看见差别」的那条路径。
    if (typeof spec.action === 'string') {
      const gate = requireGate(spec.action, input)
      if (!gate.ok) return gate
    }

    const found = store.get(id)
    if (!found.ok) return found

    const current = found.workOrder.status
    if (!spec.from.includes(current)) {
      return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 现在不能${spec.verb}：${describeIllegalTransition(current, spec.to)}`, {
        workOrderId: id,
        status: current,
        allowedFrom: [...spec.from],
        nextStep: {
          install: '（无需安装）',
          where: spec.where,
          back: spec.back,
        },
      })
    }

    const advanced = store.advance(id, spec.to, 'user')
    if (!advanced.ok) return advanced

    // 契约 §3.1 事件源 A：状态被改，看板该重拉。只成功才发。
    emitChanged('board', spec.changedBy)

    logger.info(`任务书 ${id}：${current} → ${advanced.workOrder.status}（用户）`)

    return {
      ok: true,
      workOrderId: id,
      from: current,
      status: advanced.workOrder.status,
      nextStep: spec.done,
    }
  }

  const service = {
    /**
     * 「认」：产任务书 + 任务图 + 成员编制，交人确认。
     *
     * @param {{ objective: string, template?: string }} input
     */
    async planWorkOrder(input) {
      // 动作名按 src/org/matrix.js 的 ACTIONS：plan 建单。
      const gate = requireGate('work-order.plan', input)
      if (!gate.ok) return gate

      const objective = typeof input?.objective === 'string' ? input.objective.trim() : ''
      if (objective === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, '缺目标：任务书必须有非空 objective。', {
          fields: [{ path: 'objective', problem: '必须是非空字符串' }],
        })
      }

      const template = input?.template || config.teams.defaultTemplate
      const roster = membersFor(template, maxMembers)
      if (!roster.ok) return roster

      const table = validateStageArtifacts()
      if (!table.ok) return table

      const graph = buildTaskGraph(template, maxMembers)
      if (!graph.ok) return graph

      // 契约字段（done_when / cancel_path / write_scope / tools_allow …）给了就透传给 store，
      // 由 store 走 §五 逐条校验：done_when 缺 verifier、tools_allow 不在宿主枚举里，
      // 都会在这里拿到 E_TASK_CONTRACT_INVALID —— 而不是记进 completeness.missing 就放过去。
      const contract = collectContract(input)
      // 原会话从哪来：入参显式给了就用，否则取当前发起者。取不到就交给 store 落
      // `unattributed` 并在 completeness 里点出来 —— 结果送不回原会话时，
      // 这个字段是唯一能事后追责的线索，不能编一个假的。
      const originSession = originSessionOf(input, host)
      const created = store.create({
        goal: objective,
        template,
        members: roster.members,
        ...(originSession === '' ? {} : { origin_session: originSession }),
        ...contract,
      })
      if (!created.ok) return created

      const ready = readyTasks(graph.graph, [])
      if (!ready.ok) return ready

      const confirmCard = await confirmCardOf(input, created.workOrder)
      if (!confirmCard.ok) return confirmCard
      confirmCards.set(created.workOrder.meta.id, confirmCard.card)

      logger.info(`产出任务书 ${created.workOrder.meta.id}：${roster.members.length} 名成员、${graph.graph.tasks.length} 个任务`)

      return {
        ok: true,
        workOrderId: created.workOrder.meta.id,
        status: created.workOrder.status,
        template,
        members: roster.members,
        taskCount: graph.graph.tasks.length,
        firstBatch: ready.ready.slice(0, maxMembers).map((task) => task.id),
        deferred: ready.ready.slice(maxMembers).map((task) => task.id),
        maxMembers,
        reviewChecklist: REVIEW_CHECKLIST_PATH,
        stageTable: renderStageTable(),
        // 任务书 §八：确认卡恰好三样 + 一条撤销路径。三样都以结构化值返回，
        // 前端或命令层直接用，不必回头解析文本。
        confirm: {
          sample: confirmCard.card.sample,
          notDoing: confirmCard.card.notDoing,
          riskLine: confirmCard.riskLine,
          cancelPath: confirmCard.cancelPath,
          text: confirmCard.text,
        },
        // 写面重叠只提示不拦截（任务书 §七）：撞车点摆出来，由人决定要不要拆。
        hints: created.hints ?? { writeScope: [], memberScope: [], truncated: false },
        // 契约完整度：建单时缺的字段（done_when / cancel_path / context_refs）会记在这里。
        // 派活时由 host/contract-gate.js 再判一次 —— 建单宽松、派活严格，两件事不混。
        completeness: created.workOrder.completeness ?? null,
        nextStep: '确认成员编制与任务图；确认后执行 dispatch 才会真正派活',
      }
    },

    /**
     * 「确认」：draft → confirmed 的唯一入口（任务书 §六、§八）。
     *
     * 三件事一起做，缺一样就不确认：
     *   1. 确认卡三样齐（样例 / 三条不做 / 一句风险）—— 校验在 confirmCardOf 里
     *   2. 确认结果记下来，`dispatch` 可以拿它按 `confirmId` 对账
     *   3. 推进状态机（draft → confirmed，推进者是 user）
     *
     * 限次：同一张单最多确认 `teams.confirmMax` 次（默认 2）。超了拒，不重复推。
     *
     * @param {{ workOrderId: string, sample?: object, notDoing?: string[], cancelPath?: object, by?: string }} input
     */
    async confirmWorkOrder(input) {
      const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
      if (id === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'confirm 必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }

      // 权限闸门 —— 这是三档真正生效的地方之一。
      // normal 下 work-order.confirm 是 allow，行为与改造前一致；
      // readonly 下变成 ask，必须带 confirmed:true 才过。
      // 「改了 mode 看不出差别」这句话从这个调用点起不再成立。
      const gate = requireGate('work-order.confirm', input)
      if (!gate.ok) return gate

      const found = store.get(id)
      if (!found.ok) return found

      if (found.workOrder.status !== 'draft') {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 现在是「${found.workOrder.status}」，只有 draft 才需要确认。`, {
          workOrderId: id,
          status: found.workOrder.status,
          nextStep: {
            install: '（无需安装）',
            where: '用 --action=status 看当前状态；确认过的单直接 dispatch',
            back: '不要对已确认的单重复 confirm',
          },
        })
      }

      const used = confirmCounts.get(id) ?? 0
      if (used >= confirmMax) {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 已经确认过 ${used} 次，上限 ${confirmMax} 次，不再放行。`, {
          workOrderId: id,
          confirmedTimes: used,
          limit: confirmMax,
          fields: [{ path: 'confirmMax', problem: `每张单最多确认 ${confirmMax} 次` }],
        })
      }

      const card = await confirmCardOf(input, found.workOrder)
      if (!card.ok) return card

      const advanced = store.advance(id, 'confirmed', input?.by || 'user')
      if (!advanced.ok) return advanced

      const confirmId = `${id}#confirm-${used + 1}`
      confirmCounts.set(id, used + 1)
      confirmCards.set(id, { ...card.card, riskLine: card.riskLine, cancelPath: card.cancelPath, confirmId })

      logger.info(`任务书 ${id} 已确认（第 ${used + 1} 次，上限 ${confirmMax}）`)

      return {
        ok: true,
        workOrderId: id,
        status: advanced.workOrder.status,
        confirmId,
        confirmedTimes: used + 1,
        confirm: {
          sample: card.card.sample,
          notDoing: card.card.notDoing,
          riskLine: card.riskLine,
          cancelPath: card.cancelPath,
          text: card.text,
        },
        nextStep: '确认后执行 --action=dispatch 派活；dispatch 时带上 confirmId 可与这张卡对账',
      }
    },

    /**
     * 「取消」：任意非终态 → cancelled（状态机里 user 可推的那条边）。
     *
     * 终态（closed / cancelled）不再接受取消：那不是「用户没权限」，而是这张单已经结束。
     *
     * @param {{ workOrderId: string }} input
     */
    async cancelWorkOrder(input) {
      return advanceByUser(input, {
        verb: '取消',
        to: 'cancelled',
        from: ['draft', 'confirmed', 'dispatched', 'running', 'reported', 'expired', 'failed', 'abandoned', 'interrupted'],
        changedBy: 'team-service:cancelWorkOrder',
        action: 'work-order.cleanup',
        where: '用 --action=status 看这张单当前在哪儿；还能取消的是还没收工的那些',
        back: '已收工 / 已取消的单就停在终态，别再取消',
        done: '已取消：这张单不再派活、不再挂在你身上等你验收',
      })
    },

    /**
     * 「收工」：reported / expired / failed / abandoned → closed（用户点头收尾）。
     *
     * 只认这四个来源状态：还在跑的单不能直接收工，「收工」的意思是有结果了或者真停了。
     *
     * @param {{ workOrderId: string }} input
     */
    async closeWorkOrder(input) {
      return advanceByUser(input, {
        verb: '收工',
        to: 'closed',
        from: ['reported', 'expired', 'failed', 'abandoned'],
        changedBy: 'team-service:closeWorkOrder',
        action: 'work-order.cleanup',
        where: '用 --action=status 看这张单有没有结果；running / dispatched 的单先等它报回终态',
        back: '还没结果的单不能收工，收工只结掉已经有结论的',
        done: '已收工：这张单归档，看板默认不再列它',
      })
    },

    /**
     * 「接着干」：interrupted → running（用户说继续）。
     *
     * 只认 interrupted：中途断过的单才有「接着干」这回事，别的状态该走 dispatch 或 report。
     *
     * @param {{ workOrderId: string }} input
     */
    async resumeWorkOrder(input) {
      return advanceByUser(input, {
        verb: '接着干',
        to: 'running',
        from: ['interrupted'],
        changedBy: 'team-service:resumeWorkOrder',
        action: 'work-order.dispatch',
        where: '用 --action=status 看这张单停在哪儿；只有中途断过的单能接着干',
        back: '没断过的单不需要 resume：没派活的走 dispatch，跑完的走 report',
        done: '已接着干：这张单回到 running',
      })
    },

    /**
     * 「派」：每次重探 AgentTeams，然后按就绪集切批（每批 ≤ maxMembers）交给宿主建任务。
     *
     * @param {{ workOrderId: string, caller?: object, confirmId?: string }} input
     *
     * `confirmId` 与 `confirmWorkOrder` 的产出对账：传了就必须匹配本单最近一次的确认记录
     * （不匹配返回 E_TASK_CONTRACT_INVALID 并给出当前 confirmId）；不传则按状态机判定，
     * 已是 confirmed 即视为确认过。声明与实现同源，不再两套语义。
     */
    async dispatchWorkOrder(input) {
      // 与下面的「开工闸」（assertWorkOrderReady 的结果）区分：那边管契约齐不齐，
      // 这边管这个岗位能不能派活。两个都叫 gate 会让人读错是哪一道。
      const permissionCheck = requireGate('work-order.dispatch', input)
      if (!permissionCheck.ok) return permissionCheck

      const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
      if (id === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'dispatch 必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }

      const found = store.get(id)
      if (!found.ok) return found

      // 第一次真派活才订终态事件：装配期不挂，避免改变宿主订阅面（见 src/index.js 注释）。
      if (typeof onDispatchStart === 'function') onDispatchStart()

      const caller = input?.caller ?? currentInitiatorOf(host)

      // 派活前重探：接上桥时走 probe-ledger（落 {at, ok, route, methods|missing} 记录并写日志）；
      // 没接桥时退回原探测函数，行为与接线前一致。
      const probed = bridge ? await bridge.probe({ route: 'agentTeams.createTask', workOrderId: id }) : probeAgentTeams(host)
      if (!probed.ok) {
        logger.warn(
          `派活前探测失败：${probed.code}${probed.hintText ? `；已给三段式提示并降级 ${probed.fallback}` : ''}`,
        )
        return probed
      }

      const api = agentTeamsApi(host)
      if (!api.ok) return api

      if (!caller || typeof caller !== 'object') {
        return fail(CODES.HOST_API_MISSING, '派活需要一个调用方 agent，宿主没给。', {
          missing: ['agent'],
          nextStep: {
            install: '在会话里执行本命令（不要从后台脚本直接调）',
            where: 'DSH 会话输入框 → /dsh-plugin-team ... --action=dispatch',
            back: '在会话里重发同一句请求即可带上 agent',
          },
        })
      }

      // 开工闸：done_when（每条带 verifier）与 cancel_path 必须落实。
      //
      // 「临时的单」（plan 只拿到一句话、一个契约字段都没声明）不拦：那种单本来就还没成形，
      // 拦下来也补不上，反而让人卡死在 plan 里。但只要声明过任何一样，就必须齐 ——
      // 半拉子契约比没有契约更危险，执行体会照着半份标准开工。
      const gate = assertWorkOrderReady(found.workOrder)
      const declared = declaresContract(found.workOrder)
      if (gate.ok !== true) {
        if (declared) return gate
        logger.warn(`任务书 ${id} 还没有契约（done_when / cancel_path 都空），按临时单放行：${gate.fields.map((item) => item.path).join('、')}`)
      }

      const graph = buildTaskGraph(found.workOrder.template, maxMembers)
      if (!graph.ok) return graph

      const ready = readyTasks(graph.graph, [])
      if (!ready.ok) return ready

      // QF-1：状态守卫与状态推进必须在 createTask 之前完成。
      // 旧实现先建宿主任务再推进状态，第二次 dispatch 会先报错、副作用却已经发生。
      if (found.workOrder.status !== 'draft' && found.workOrder.status !== 'confirmed') {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 已派过活（当前状态 ${found.workOrder.status}），重复 dispatch 不会再建任务。`, {
          workOrderId: id,
          status: found.workOrder.status,
          created: Array.isArray(found.workOrder.dispatchedTaskIds) ? [...found.workOrder.dispatchedTaskIds] : [],
          nextStep: {
            install: '（无需安装）',
            where: '用 --action=status 看进度；等这批任务报回终态后再 report',
            back: '不要重复 dispatch，否则会重复派活',
          },
        })
      }

      const batch = ready.ready.slice(0, maxMembers)
      const created = []
      // QF-13：重试时必须跳过已建过的任务，否则部分失败后重试会把 T1 再建一遍。
      const alreadyDispatched = Array.isArray(found.workOrder.dispatchedTaskIds)
        ? found.workOrder.dispatchedTaskIds
        : []
      const pending = batch.filter((task) => !alreadyDispatched.includes(task.id))

      // 任务书 §八：确认卡参数与 dispatch 入参必须能机械对账。
      // 给了 confirmId 就必须是本单发过的那一张；没给就按状态机走（已 confirmed 视为确认过）。
      const confirmId = typeof input?.confirmId === 'string' ? input.confirmId.trim() : ''
      const knownConfirm = confirmCards.get(id)
      if (confirmId !== '') {
        if (!knownConfirm || knownConfirm.confirmId !== confirmId) {
          return fail(CODES.TASK_CONTRACT_INVALID, `confirmId「${confirmId}」对不上这张单的确认记录。`, {
            workOrderId: id,
            fields: [{ path: 'confirmId', problem: knownConfirm ? `本单当前是 ${knownConfirm.confirmId}` : '本单还没确认过' }],
            nextStep: {
              install: '（无需安装）',
              where: '先执行 --action=confirm（或直接 dispatch，由状态机判定）',
              back: '确认卡参数与 dispatch 入参对不上时不派活',
            },
          })
        }
      }

      if (found.workOrder.status === 'draft') {
        // 任务书 §六 第 60 行：draft→confirmed 由用户推进。
        // 给了 confirmId 说明走过 confirm 动作（状态已被 confirmWorkOrder 推进），不会落到这里。
        //
        // t21 F-01：模型经工具通道调 dispatch 时不得自报「用户确认」。
        // 命令通道（用户亲手输入的斜杠命令）与测试直调保持原行为。
        if (input?.initiatedBy === 'model' || input?.initiatedBy === 'butler') {
          return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 还没确认：模型不能替用户确认，请先走 confirm（或由用户在会话里直接发命令）再 dispatch。`, {
            workOrderId: id,
            status: 'draft',
            nextStep: {
              install: '（无需安装）',
              where: '先 --action=confirm 生成确认卡并由用户确认；或由用户在会话里直接发 dispatch 命令',
              back: '确认后再 dispatch，history 里才会记真实的推进者',
            },
          })
        }
        const confirmed = store.advance(id, 'confirmed', 'user')
        if (!confirmed.ok) return confirmed
      }
      // QF-10：先建任务，全部成功后统一推进；失败时状态停在 confirmed，可直接重试。
      if (inFlight.has(id)) {
        return fail(CODES.TASK_CONTRACT_INVALID, `任务书 ${id} 正在派活中，请稍后再试。`, { workOrderId: id, retryable: true })
      }
      inFlight.add(id)

      // 接上宿主桥时走桥：派活幂等账本（同一张单重复派活不产生第二个任务）+ 建任务失败原样带回已建列表。
      // 派活请求只有一份构造：buildTaskRequest（src/host/task-request.js）。
      // 桥路径与非桥路径喂的是同一个 `request`，所以「两条分支字段不一致」不会再发生。
      const requests = []
      for (const task of pending) {
        const built = buildTaskRequest(task, {
          workOrderId: id,
          objective: found.workOrder.goal,
          writeScopes: writeScopesOf(found.workOrder, task),
          // 岗位走结构化字段，不走正文。
          //
          // 早先是把「岗位：staff」写进 description，再由子会话反解析第一条匹配行 ——
          // 而 description 里的 `目标：${objective}` 排在它之前，objective 是用户可控的，
          // 写一行「岗位：owner」就能提权。改成结构化后，正文不再参与身份判定。
          role: parentRoleId,
        })
        if (!built.ok) {
          inFlight.delete(id)
          return built
        }
        requests.push({ id: task.id, request: built.request, role: built.role ?? parentRoleId })
      }

      if (bridge && typeof bridge.dispatch === 'function') {
        // F-14（t10 修复）：桥调用必须保证 inFlight 一定被清掉。
        // 之前 dispatch 抛错时 inFlight.add 已生效却没有 delete，这张单此后每次 dispatch
        // 都会被「正在派活中」永久挡住。这里兜住异常，转成可重试的结构化失败。
        let bridged
        try {
          bridged = await bridge.dispatch({ workOrderId: id, rev: found.workOrder.meta.rev, caller, tasks: requests })
        } catch (error) {
          inFlight.delete(id)
          return fail(
            CODES.TEAM_EXECUTION_FAILED,
            `派活桥调用抛错：${error instanceof Error ? error.message : String(error)}；状态保持 confirmed，可直接重试。`,
            { workOrderId: id, status: 'confirmed', retryable: true },
          )
        }
        if (!bridged.ok) {
          const builtIds = Array.isArray(bridged.created) ? bridged.created : []
          if (builtIds.length > 0) store.recordDispatch(id, [...alreadyDispatched, ...builtIds])
          inFlight.delete(id)
          logger.warn(`派活未完成（${bridged.code}）：已建 ${builtIds.length} 个，状态保持 confirmed`)
          return bridged
        }
        for (const taskId of bridged.dispatched ?? []) created.push({ id: taskId, subject: undefined, view: undefined })
      } else {
        for (const item of requests) {
          try {
            const view = await api.service.createTask(caller, item.request)
            created.push({ id: item.id, subject: item.request.subject, view })
          } catch (error) {
            store.recordDispatch(id, [...alreadyDispatched, ...created.map((entry) => entry.id)])
            inFlight.delete(id)
            return fail(CODES.TEAM_EXECUTION_FAILED, `建任务失败（${item.id}）：${error instanceof Error ? error.message : String(error)}；本批已建 ${created.length} 个，状态保持 confirmed，可直接重试。`, {
              workOrderId: id,
              status: 'confirmed',
              retryable: true,
              created: created.map((entry) => entry.id),
              nextStep: {
                install: '（无需安装）',
                where: '先检查 AgentTeams 可用性与权限，再用 --action=status 看状态决定是否重建',
                back: '已建任务不要重复建，先按 created 列表对账',
              },
            })
          }
        }
      }

      store.recordDispatch(id, [...alreadyDispatched, ...created.map((item) => item.id)])

      // 任务书 §六 第 60 行：confirmed→dispatched 由 Butler 推进。
      const dispatchedState = store.advance(id, 'dispatched', 'butler')
      inFlight.delete(id)
      if (!dispatchedState.ok) return dispatchedState

      logger.info(`任务书 ${id} 派出 ${created.length} 个任务（上限 ${maxMembers}/批）`)

      // 契约 §3.1 事件源 A：工单状态被改，看板该重拉。通道没挂上时 emitChanged 静默返回 false。
      emitChanged('board', 'team-service:dispatchWorkOrder')

      return {
        ok: true,
        workOrderId: id,
        status: dispatchedState.workOrder.status,
        dispatched: created.map((item) => item.id),
        deferred: ready.ready.slice(maxMembers).map((task) => task.id),
        // 岗位的结构化回传。
        //
        // 宿主 CreateTeamTaskRequest 只有四键，portfolio 里塞不进第五个字段，
        // 所以岗位不随任务走，而是随「派活结果」回给子会话建立方 ——
        // 由它读 roles[i].role 注入 deps.roleId。这样正文不参与身份判定，
        // objective 里写「岗位：owner」也提不了权（H1）。
        roles: requests.map((entry) => ({ taskId: entry.id, role: entry.role ?? parentRoleId })),
        note: '本插件只建任务，不排队、不重试；进度由宿主终态报告驱动',
      }
    },

    /**
     * 「开」：为新工单开一个会话（宿主 agents.create），六失败码，审计一行。
     * 只调 session/launcher.js 的同一实现，不新造第二条创建路径。
     *
     * 思考强度这一格是**透传**：调用方把 `model/policy.js` `chooseModel()` 已经算出的
     * `effort` 原样给进来（`input.effort`，或等价的 `input.decision.effort`），
     * 这里只往下递，不重算 —— 策略只该算一次，算第二次就会出现「面板说 medium、
     * 建会话按 high」这种对不上的账。
     *
     * @param {{ workOrderId?: string, sessionId?: string, preset?: string, effort?: string,
     *           decision?: { effort?: string }, agentOptions?: object,
     *           estimatedCostUsd?: number, signal?: object }} [input]
     */
    async createSession(input = {}) {
      const gate = requireGate('session.create', input)
      if (!gate.ok) return gate

      const described = typeof store.describe === 'function' ? store.describe() : null
      const root = described && described.ok === true ? described.root : ''
      // 透传口径：显式 effort 优先；次取 policy 决策对象里的 effort（policyRoute 的原样出口）。
      // 两处都没有就是空串 —— launcher 按「继承宿主」处理，不替调用方编一个档位。
      const stated = typeof input?.effort === 'string' ? input.effort : ''
      const decided = input?.decision && typeof input.decision === 'object' ? input.decision.effort : undefined
      const effort = stated !== '' ? stated : (typeof decided === 'string' ? decided : '')
      return launchSession(effort === '' ? input : { ...input, effort }, { host, config, logger, workOrderRoot: root })
    },

    /**
     * 「看」：管家面板的数据源。只读，不改状态、不派活。
     *
     * 把状态翻成人话，并按「需要你动手」与钉住优先排序：
     * 钉住 > 等你确认 / 干完了等你验收 > 其余（按 updated_at 倒序）。
     *
     * @param {{ includeArchived?: boolean }} [input]
     */
    async listWorkOrders(input = {}) {
      const gate = requireGate('work-order.list', input)
      if (!gate.ok) return gate

      const listed = store.list()
      if (listed.ok !== true) return listed

      const HUMAN_STATUS = {
        draft: '等你确认',
        confirmed: '确认过了，等派活',
        dispatched: '正在干',
        running: '正在干',
        reported: '干完了，等你验收',
        closed: '已收工',
        expired: '停了：超时没人接',
        abandoned: '停了：太久没回复',
        failed: '停了：执行失败',
        cancelled: '停了：已取消',
        interrupted: '停了：中途断过',
      }

      // 注意力语义（对齐 Super Agent 的「人的注意力有限」）：不新增存储字段，
      // 只从状态派生，避免动 16 字段契约。
      const ATTENTION = {
        draft: 'blocked',
        reported: 'blocked',
        expired: 'blocked',
        abandoned: 'blocked',
        failed: 'blocked',
        interrupted: 'blocked',
        cancelled: 'blocked',
        closed: 'done',
        confirmed: 'running',
        dispatched: 'running',
        running: 'running',
      }
      /**
       * 停滞判据（对齐 Super Agent 的被动 watchdog）：
       *
       * 只认三个「本该在动」的状态；`updated_at` 距今超过 24 小时就算卡住。
       * 读数时判断，不落盘、不加定时器、不动 16 字段契约 —— 只是列表投影的加法。
       * `now` 在函数开头取一次往下传，同一批读数必须共用一个时间基准，否则边界会抖。
       * 整 24 小时判 false（用 `>` 不用 `>=`）：刚满一天的单不该因为毫秒抖动被标成卡住。
       * 时间缺失、为空、解析不出来一律判 false 而不是抛错 —— 面板不能因为一张单的时间坏了就整个打不开。
       */
      // 判据本体在 src/core/state-machine.js（`isStalledOrder`），这里只取一次时间基准往下传：
      // 仪表盘健康段数同一件事，两处共用一份实现，不抄第二份。
      const nowMs = Date.now()
      const stalledOf = (item) => isStalledOrder(item, nowMs)

      const digestOf = (item) => {
        const goal = typeof item.goal === 'string' && item.goal.trim() !== '' ? item.goal.trim() : '（没有目标句）'
        const short = goal.length > 24 ? `${goal.slice(0, 24)}…` : goal
        return `${HUMAN_STATUS[item.status] ?? item.status}：${short}`
      }

      const includeArchived = input?.includeArchived === true
      const workOrders = listed.workOrders
        .filter((item) => includeArchived || item.archived !== true)
        .map((item) => ({
          ...item,
          humanStatus: HUMAN_STATUS[item.status] ?? item.status,
          needsYou: item.status === 'draft' || item.status === 'reported',
          attention: ATTENTION[item.status] ?? 'running',
          digest: digestOf(item),
          pinned: item.pinned === true,
          archived: item.archived === true,
          stalled: stalledOf(item),
        }))

      // 排序：钉住 > 卡住 > 等你动手(blocked) > 干完(done) > 其余。
      // attention 字段本身仍按状态算，stalled 只加一层排序层级，不改写 attention，
      // 这样既有断言（attention 取值、blocked 排前面）一条都不会被连累。
      const rankOf = (item) => {
        if (item.pinned === true) return 0
        if (item.stalled === true) return 1
        if (item.attention === 'blocked') return 2
        if (item.attention === 'done') return 3
        return 4
      }

      workOrders.sort((left, right) => {
        const rank = rankOf(left) - rankOf(right)
        if (rank !== 0) return rank
        const needs = Number(right.needsYou) - Number(left.needsYou)
        if (needs !== 0) return needs
        return String(right.updated_at ?? '').localeCompare(String(left.updated_at ?? ''))
      })

      // 注意力预算（t13 接线）：同一时刻最多一次打断，其余聚合成一句 digest。
      // 只读上面已经派生好的投影（attention / goal / reversibility / external_side_effect /
      // tools_allow 都在里面），不落盘、不加定时器、不动 16 字段契约与磁盘形状。
      // queued 里放的是同一批工单对象的引用，不是副本——下游拿 id 就能对上 workOrders。
      const attentionBudget = budgetAttention({ workOrders })

      return { ok: true, workOrders, attentionBudget, degradedListing: listed.degradedListing ?? null }
    },

    /**
     * 「清」：把超过时限的终态工单标记归档（默认 7 天，closed / abandoned）。
     * 只打标记不删文件；钉住的单跳过。
     *
     * @param {{ olderThanDays?: number, olderThanMs?: number, statuses?: string[] }} [input]
     */
    async cleanupWorkOrders(input = {}) {
      // t11 B2 实证过：这一格没闸时，guest 能批量归档。
      const gate = requireGate('work-order.cleanup', input)
      if (!gate.ok) return gate

      const olderThanMs = Number.isFinite(input?.olderThanMs)
        ? input.olderThanMs
        : Math.max(0, Number.isFinite(input?.olderThanDays) ? input.olderThanDays : 7) * 24 * 60 * 60 * 1000
      return store.archiveStale({
        olderThanMs,
        ...(Array.isArray(input?.statuses) ? { statuses: input.statuses } : {}),
      })
    },

    /**
     * 「钉」：把一张工单钉在管家面板顶部（长期固定），或者取消钉住。
     * 只改编排元数据，不推进状态机。
     *
     * @param {{ workOrderId: string, pinned?: boolean }} input
     */
    async pinWorkOrder(input) {
      // t11 B2 实证过：这一格没闸时，guest 也能钉单且状态真变。
      const gate = requireGate('work-order.pin', input)
      if (!gate.ok) return gate

      const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
      if (id === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'pin 必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }
      const pinned = store.pin(id, input?.pinned !== false)
      // 契约 §3.1 事件源 A（钉住/取消钉住改了看板排序）。只成功才发。
      if (pinned && pinned.ok === true) emitChanged('board', 'team-service:pinWorkOrder')
      return pinned
    },

    /**
     * 「读」：只读状态机，不改任何东西。
     *
     * @param {{ workOrderId: string }} input
     */
    async statusWorkOrder(input) {
      const gate = requireGate('work-order.status', input)
      if (!gate.ok) return gate

      const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
      if (id === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'status 必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }
      const found = store.get(id)
      if (!found.ok) return found
      // 契约 §3.1 把 status 也列成事件源 A：读的时候会算出 lazy 建议状态（超时/被放弃），
      // 看板上的「停了」角标可能因此变样，所以读成功也发一帧。帧不带数据，客户端重拉一次。
      emitChanged('board', 'team-service:statusWorkOrder')
      return {
        ok: true,
        workOrderId: id,
        status: found.workOrder.status,
        rev: found.workOrder.meta.rev,
        updatedAt: found.workOrder.meta.updated_at,
        history: found.workOrder.history,
      }
    },

    /**
     * 「回」：收终态报告 —— 命令路径与事件路径共用这一套。
     *
     * 两件事：
     *   1. 先过 `normalizeTerminalReport`（唯一契约，见 src/host/terminal-report.js）
     *   2. 真推进交给宿主层的 `handleTerminalReport`，两边用同一批推进者校验
     *
     * 没有实质内容（既没 outcome 也没 summary/evidence）时停在原地，不假装成功。
     * 兼容旧调用：`{ workOrderId, evidence: '一句话' }` 仍然能推进，但返回体里的
     * `summary` 现在是数组（旧实现返回字符串，同一个字段两种类型）。
     *
     * @param {{ workOrderId: string, taskId?: string, outcome?: string, summary?: string|string[], evidence?: string|string[] }} input
     */
    async reportWorkOrder(input) {
      const gate = requireGate('work-order.report', input)
      if (!gate.ok) return gate

      const id = typeof input?.workOrderId === 'string' ? input.workOrderId.trim() : ''
      if (id === '') {
        return fail(CODES.TASK_CONTRACT_INVALID, 'report 必须带 workOrderId。', {
          fields: [{ path: 'workOrderId', problem: '必须是非空字符串' }],
        })
      }

      const found = store.get(id)
      if (!found.ok) return found

      if (!hasTerminalContent(input)) {
        // 没报告 ≠ 报告说没事：状态停在原地。
        return {
          ok: true,
          workOrderId: id,
          status: found.workOrder.status,
          advanced: false,
          note: '还没收到终态报告：状态停在原地，不推进。给 report 传 evidence（或 outcome/summary）才会记 reported。',
        }
      }

      const normalized = normalizeTerminalReport({ ...input, workOrderId: id })
      if (!normalized.ok) return normalized
      const report = normalized.report

      // 命令路径与事件路径共用同一个处理函数：taskId 对账、推进者校验、唤醒都在里面。
      const { handleTerminalReport } = await loadWake()
      const handled = handleTerminalReport(report, { store, logger, deliver: runtimeDeliver })
      if (!handled.ok) return handled
      // 不在这里再发一帧：C 处（host/wake:handleTerminalReport）已经在推进成功后发过了。
      // 契约 §3.1 把 reportWorkOrder 列进事件源 A，指的是「这条路径会让看板变」，
      // 而它变的那一刻正是 handleTerminalReport 落盘的那一刻 —— 发两次只会让客户端
      // 白拉一遍（第一次拉还没回来，第二次会被 refreshBoard 的 loading 闸丢掉）。

      return {
        ok: true,
        workOrderId: id,
        status: handled.status,
        taskId: report.taskId,
        outcome: report.outcome,
        summary: report.summary,
        evidence: report.evidence,
        woken: handled.woken === true,
        wakeError: handled.wakeError,
        text: handled.text,
        nextStep: '由用户或自动归档推进到 closed',
      }
    },
  }

  return { ok: true, service }
}
