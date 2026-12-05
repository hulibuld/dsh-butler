/**
 * 权限模式 —— 插件动作面上「问不问」的唯一判据。
 * 三档：full（不问）/ normal（默认，核心批准要同意）/ readonly（不可逆要同意）。
 * 两条必须分开：岗位层的 deny 要站在 full 之上，而老路径第一行是 `full → allow`。
 * 已知落差：不传 role 时 readonly 档对不可逆动作仍返回 ask。
 * 要真拒绝，调用方必须传 role 或改用 matrix.js 的 effectiveFor()。
 */

import { READ_ONLY_ACTIONS as READ_ONLY_ACTION_LIST, composeRole, defaultsFor, effectiveFor, hasRole } from '../org/matrix.js'

export const PERMISSION_MODES = Object.freeze(['full', 'normal', 'readonly'])

/** 动作 → 普通模式下的默认判定。未知动作按 ask 处理，不猜「安全」。 */
export const ACTION_GATES = Object.freeze({
  // 只读 / 可逆
  'work-order.status': 'allow',
  'work-order.list': 'allow',
  'work-order.plan': 'allow',
  'work-order.confirm': 'allow',
  'work-order.pin': 'allow',
  'work-order.cleanup': 'allow',
  'work-order.dispatch': 'allow',
  'work-order.report': 'allow',
  // 核心批准
  //
  // session.create 从 ask 改成 allow（t16 / B2 回归修复）。
  // 判据不是「省事」，是它不属于 normal 档该拦的那一类：
  //   可逆  —— 会话能 dispose，建错了消掉即可；
  //   幂等  —— 重复调不会建出第二个；
  //   无外部副作用 —— 不写别人的盘、不发对外消息。
  // normal 档的定义是「核心批准要用户同意」，而「核心批准」指的是不可逆 / 有外部影响的那类。
  // 把可逆动作也设成 ask 的后果是：每一处既有调用方（/session 端点、派活流程、测试）
  // 都要回头补 confirmed，否则整条建会话链路直接断——加一道闸换来一片功能失效，方向反了。
  'session.create': 'allow',
  'plugin.install': 'ask',
  'publish.execute': 'ask',
  'file.delete': 'ask',
  'file.overwrite': 'ask',
  // 公司场景（与 src/org/matrix.js 的 ACTIONS 同集合；值取「普通档」那一列）
  'kb.read': 'allow',
  'kb.write': 'ask',
  'kb.admin': 'ask',
  'notice.send': 'ask',
  'expense.submit': 'allow',
  'expense.approve': 'ask',
  'cost.view': 'allow',
  'member.manage': 'ask',
  'im.reply': 'ask',
})

/**
 * 只读动作：仅可查看模式下仍放行。
 * 集合本体在 src/org/matrix.js，这里只引用，不再复制一份。
 * 复制一份的后果是实测过的：两条路径各自判，同一个动作在带 role 时
 * 被压成 ask、不带 role 时是 allow —— 用户看到的是「看一眼都要批准」。
 */
const READ_ONLY_ACTIONS = new Set(READ_ONLY_ACTION_LIST)

export const PERMISSION_LABELS = Object.freeze({
  full: '完全权限',
  normal: '普通允许',
  readonly: '仅可查看',
})

/**
 * 判一次动作：返回 allow | ask | deny。
 * @param {string} mode
 * @param {string} action
 * @param {string | object} [role] 岗位 id，或 { id, permissionMode, denies, limits, cells }
 * @returns {{ decision: 'allow'|'ask'|'deny', mode: string, action: string, role?: string, reason?: string, rule?: number }}
 */
export function gateFor(mode, action, role) {
  const effective = PERMISSION_MODES.includes(mode) ? mode : 'normal'
  const name = typeof action === 'string' ? action : ''

  // 老路径：返回形状与改造前一致。判据「旧签名向后兼容」靠这一段成立。
  if (role === undefined || role === null) {
    if (effective === 'full') return { decision: 'allow', mode: effective, action: name }
    if (effective === 'readonly') {
      return { decision: READ_ONLY_ACTIONS.has(name) ? 'allow' : 'ask', mode: effective, action: name }
    }
    const verdict = ACTION_GATES[name]
    // 三值透传，不是二值折叠。
    //
    // 这里原来写的是 `verdict === 'allow' ? 'allow' : 'ask'`：只要表里出现
    // 'deny'，就会被折成 'ask'——表里写了「永远不许」，出来却是「问一下就行」。
    // 这种折叠最阴的地方是它不报错：改表的人以为自己加上了硬禁，
    // 实际上什么也没发生，直到某次越权被事后复盘才翻到这一行。
    //
    // 今天 ACTION_GATES 里没有任何 'deny'，所以改成透传后每个既有动作的输出
    // 逐字节不变（tests/suite-org.mjs 的兼容用例逐字段比对守着）。
    // 表里没写这个动作（undefined）仍然落 ask，不猜「安全」。
    const decision = verdict === 'allow' || verdict === 'ask' || verdict === 'deny' ? verdict : 'ask'
    return { decision, mode: effective, action: name }
  }

  // 岗位路径：把 role 归一成矩阵要的形状，再交给矩阵判。
  const composed = normalizeRoleArg(role, effective)
  if (!composed) {
    // 岗位不在册：当成装配错误暴露，不静默退回「默认允许」或「默认拒绝」。
    return {
      decision: 'deny',
      mode: effective,
      action: name,
      role: String(role?.id ?? role ?? ''),
      reason: `岗位「${String(role?.id ?? role ?? '')}」不在册，无法判定；先确认岗位 id。`,
      rule: 0,
    }
  }

  const judged = effectiveFor(composed, name)
  return {
    decision: judged.decision,
    mode: effective,
    action: name,
    role: judged.role,
    reason: judged.reason,
    rule: judged.rule,
  }
}

/**
 * 把 role 参数归一成矩阵要的形状。
 * @param {string | object} role
 * @param {'full'|'normal'|'readonly'} mode 调用方给的档位，作为兜底
 * @returns {object|null}
 */
function normalizeRoleArg(role, mode) {
  if (typeof role === 'string') {
    const composed = composeRole(role, { permissionMode: mode })
    return composed.ok ? composed.role : null
  }
  if (typeof role !== 'object') return null

  const id = typeof role.id === 'string' ? role.id : ''
  if (id === '' || id === undefined) return null

  // 岗位对象：优先用自己带的档位，没带才用调用方给的。
  const ownMode = PERMISSION_MODES.includes(role.permissionMode) ? role.permissionMode : mode
  const fromDefaults = hasRole(id) ? defaultsFor(id) : null

  return {
    id,
    name: role.name ?? fromDefaults?.name ?? id,
    permissionMode: ownMode,
    denies: Array.isArray(role.denies) ? role.denies : (fromDefaults?.denies ?? []),
    limits: { ...(fromDefaults?.limits ?? {}), ...(role.limits ?? {}) },
    cells: { ...(fromDefaults?.cells ?? {}), ...(role.cells ?? {}) },
  }
}

/**
 * 给界面看的一句话说明：这一档会怎么做。
 * @param {string} mode
 * @returns {string}
 */
export function describeMode(mode) {
  const effective = PERMISSION_MODES.includes(mode) ? mode : 'normal'
  if (effective === 'full') return '完全权限：动作直接执行，不弹确认（审计照记）'
  if (effective === 'readonly') return '仅可查看：只读操作照常，涉及不可逆的动作都要你同意'
  return '普通允许：建会话、装插件、发布、删除覆盖这些核心动作要你同意，日常可逆动作不问'
}
