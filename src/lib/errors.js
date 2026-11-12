/**
 * 错误码表与结构化错误构造 —— 单包唯一真源。
 *
 * 合并说明（t35）：原 plugins/dev-hub 与 plugins/dsh-plugin-team 各有一张码表，
 * 合并时取并集，一个码只有一个字符串。两条语义变化：
 *   1. `E_CHAIN_NOT_INSTALLED` 不再表示「另一个插件没装」——单包之后不存在这个状态。
 *      它只保留一种内部装配失败：`pluginTeam` 服务没注册上（属 bug，不是用户可修的状态）。
 *   2. 新增 `E_SUBACTION_NOT_IMPLEMENTED`，用来表达「这条子动作本版还没做」。
 *      原来靠 `E_CHAIN_NOT_INSTALLED` 承载的那种「跑不通但你能修」的场景，统一改到它名下。
 *
 * 规则：
 *   - 正常分支不抛异常，返回 { ok:false, code, message, ...extra }
 *   - throw 只用于装配期失败与编程错误
 *   - 给模型看的错误不带 stack，带下一步
 */

export const CODES = Object.freeze({
  // 路由与链
  CHAIN_UNKNOWN: 'E_CHAIN_UNKNOWN',
  CHAIN_EXECUTION_FAILED: 'E_CHAIN_EXECUTION_FAILED',
  CHAIN_NOT_INSTALLED: 'E_CHAIN_NOT_INSTALLED',
  SUBACTION_NOT_IMPLEMENTED: 'E_SUBACTION_NOT_IMPLEMENTED',
  OUT_OF_SCOPE: 'E_OUT_OF_SCOPE',
  IRREVERSIBLE_NEEDS_CONFIRM: 'E_IRREVERSIBLE_NEEDS_CONFIRM',
  ROUTE_UNRESOLVED: 'E_ROUTE_UNRESOLVED',
  SCHEMA_TOO_NEW: 'E_SCHEMA_TOO_NEW',
  PROMOTER_NOT_ALLOWED: 'E_PROMOTER_NOT_ALLOWED',
  PUBLISH_ACTION_REJECTED: 'E_PUBLISH_ACTION_REJECTED',
  MEMORY_LIMIT_EXCEEDED: 'E_MEMORY_LIMIT_EXCEEDED',

  // 任务书与团队链
  TASK_CONTRACT_INVALID: 'E_TASK_CONTRACT_INVALID',
  MEMBER_LIMIT: 'E_MEMBER_LIMIT',
  WRITE_SCOPE_OVERLAP: 'E_WRITE_SCOPE_OVERLAP',
  STAGE_ARTIFACT_INVALID: 'E_STAGE_ARTIFACT_INVALID',
  DEPENDENCY_CYCLE: 'E_DEPENDENCY_CYCLE',
  WORK_ORDER_NOT_FOUND: 'E_WORK_ORDER_NOT_FOUND',
  TEAM_EXECUTION_FAILED: 'E_TEAM_EXECUTION_FAILED',

  // 会话创建（P1）
  SESSION_FACTORY_MISSING: 'E_SESSION_FACTORY_MISSING',
  SESSION_CREATE_FAILED: 'E_SESSION_CREATE_FAILED',
  SESSION_PRESET_UNRESOLVED: 'E_SESSION_PRESET_UNRESOLVED',
  SESSION_BUDGET_EXCEEDED: 'E_SESSION_BUDGET_EXCEEDED',
  SESSION_PARENT_UNKNOWN: 'E_SESSION_PARENT_UNKNOWN',
  SESSION_ABORTED: 'E_SESSION_ABORTED',

  // 宿主与配置
  HOST_API_MISSING: 'E_HOST_API_MISSING',
  CONFIG_INVALID: 'E_CONFIG_INVALID',
  DSH_VERSION_UNSUPPORTED: 'E_DSH_VERSION_UNSUPPORTED',
  NOT_IMPLEMENTED: 'E_NOT_IMPLEMENTED',
})

/**
 * 每个错误码的「怎么办」——只写动作，不重复报错内容。
 * fail() 的 nextStep 是具体到这一次的指引；这张表是兜底，保证任何一条错误
 * 至少有一句可执行的下一步，不会只甩一个码。
 */
export const GUIDANCE = Object.freeze({
  E_CHAIN_UNKNOWN: '把要做的事用一句话说清楚（做插件 / 传仓库 / 发 npm / 代码乱了），或用 --chain= 显式指定一条链。',
  E_CHAIN_EXECUTION_FAILED: '链本身在，是执行失败：看日志里的原始报错，修好底层问题后重发同一句请求重试。',
  E_CHAIN_NOT_INSTALLED: '这是装配问题：pluginTeam 服务没注册上。重载插件；仍失败就把这条日志报给维护者。',
  E_SUBACTION_NOT_IMPLEMENTED: '这个子动作本版还没做：换一个已实现的动作，或把它记进后续版本清单。',
  E_OUT_OF_SCOPE: '换成本版支持的六条链之一（sourcing / constraint / team / repo / publish / checkup）；具体替代路径见错误里的 alternative 字段。',
  E_IRREVERSIBLE_NEEDS_CONFIRM: '先读草稿里的 willChange / willRun，确认无误回一句「就按这个执行」才会真正跑。',
  E_ROUTE_UNRESOLVED: '检查你指定的 provider / model 是否是宿主当前可用的路由；不确定就把 routing.* 留空继承运行时。',
  E_SCHEMA_TOO_NEW: '任务书版本比本插件新：升级插件，或只读查看这一单，不要写入。',
  E_PROMOTER_NOT_ALLOWED: '这一步不由你推：按任务书 §六 的推进者矩阵，换成有权推进的角色（用户 / Butler / 执行体）。',
  E_PUBLISH_ACTION_REJECTED: '发布固定脚本只认 init / commit / push / tag 四步且不能跳步；按顺序补齐前一步再试。',
  E_MEMORY_LIMIT_EXCEEDED: '记忆超限：只留 must_hold / not_doing 摘要，删掉多余条目或把单条压到 80 字以内。',
  E_TASK_CONTRACT_INVALID: '按 fields 里逐条修：plan 要有 objective，dispatch/status/report 要有 workOrderId，成员只能有五键。',
  E_MEMBER_LIMIT: '把单次派活的成员数降到 teams.maxMembers 以内，或先在配置里调大上限。',
  E_WRITE_SCOPE_OVERLAP: '把冲突两人的 writeScope 拆开，别让两处路径前缀重叠，再重发。',
  E_STAGE_ARTIFACT_INVALID: '按 fields 里指出的阶段条目改 STAGE_ARTIFACTS：stage/file/owner/acceptance 都要非空且路径必须是相对路径。',
  E_DEPENDENCY_CYCLE: '任务图里有环，按 cycle 列出的 id 顺序拆掉一条依赖再重试。',
  E_WORK_ORDER_NOT_FOUND: '用 --action=status 先看现有任务书列表，确认 id 没写错。',
  E_TEAM_EXECUTION_FAILED: '看日志里的原始报错；状态停在 confirmed 时可直接重发 dispatch 重试。',
  E_SESSION_FACTORY_MISSING: '宿主没有 ctx.agents.create：先启用提供会话能力的宿主能力，或把会话创建降级为在本会话里继续（fallback: in_place）。',
  E_SESSION_CREATE_FAILED: '宿主建会话失败：看原始报错；最多重试一次仍失败就留在本会话里继续，不静默重试。',
  E_SESSION_PRESET_UNRESOLVED: '没有可用的预设：用 agentPresets.list() 列出可用项让人选，不要猜默认预设。',
  E_SESSION_BUDGET_EXCEEDED: '预估成本超过上限：换轻模型或减少成员，由用户决定。',
  E_SESSION_PARENT_UNKNOWN: '原会话已经关了：去掉 parentAgent 重建（记 orphan: true）。',
  E_SESSION_ABORTED: '建会话被取消了：不重试，也不留半成品。',
  E_HOST_API_MISSING: '先确认宿主插件已启用；仍缺就按 inspectHint 跑一次 cordis_inspect_query 取真实方法名再反馈。',
  E_CONFIG_INVALID: '按 fields 里的 path 逐条改配置；改完重载插件即可，不需要重装。',
  E_DSH_VERSION_UNSUPPORTED: '把 DSH 升到 >=0.2.0-rc.1 <0.3.0-0 区间内的版本；或换一台满足区间的机器。',
  E_NOT_IMPLEMENTED: '这块是骨架占位，说明还没实现；换一条已实现的路径，或报给维护者。',
})

/**
 * @param {string} code
 * @returns {string | undefined}
 */
export function guidanceFor(code) {
  return GUIDANCE[code]
}

/**
 * 构造一个结构化失败结果。
 *
 * @param {string} code   取值见 CODES
 * @param {string} message 一句人话
 * @param {Record<string, unknown>} [extra] 结构化上下文（nextStep / supported / fields …）
 * @returns {{ ok: false, code: string, message: string } & Record<string, unknown>}
 */
export function fail(code, message, extra = {}) {
  return { ...extra, ok: false, code, message }
}

/**
 * 装配期失败或断言失败专用。宿主捕获后应视为 bug，不是用户输入问题。
 *
 * @param {string} message
 * @returns {Error}
 */
export function bug(message) {
  const error = new Error(`[dsh-butler] ${message}`)
  error.name = 'DshButlerBug'
  return error
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFail(value) {
  return Boolean(value) && typeof value === 'object' && value.ok === false && typeof value.code === 'string'
}
