/**
 * 权限模式 —— 插件动作面上「问不问」的唯一判据。
 *
 * 三档（用户 2026-11-08 定义）：
 *   full     完全权限：不设人工闸，动作直接执行；审计照记，但不阻塞
 *   normal   普通允许（默认）：核心批准要用户同意，可逆动作不问
 *   readonly 仅可查看：所有涉及不可逆的动作都要用户同意；只读操作照常
 *
 * 边界：宿主自己的 read-only / workspace-write / danger-full-access 仍是第二道
 * 强制力；本模块只决定「插件要不要停下来问」，不实现第二套权限系统。
 */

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
  'session.create': 'ask',
  'plugin.install': 'ask',
  'publish.execute': 'ask',
  'file.delete': 'ask',
  'file.overwrite': 'ask',
})

/** 只读动作：仅可查看模式下仍放行。 */
const READ_ONLY_ACTIONS = new Set([
  'work-order.status',
  'work-order.list',
  'work-order.report',
])

export const PERMISSION_LABELS = Object.freeze({
  full: '完全权限',
  normal: '普通允许',
  readonly: '仅可查看',
})

/**
 * 判一次动作：返回 allow | ask。
 *
 * - full：一律 allow（审计仍记）
 * - normal：按 ACTION_GATES
 * - readonly：只读动作 allow，其余一律 ask
 *
 * @param {string} mode
 * @param {string} action
 * @returns {{ decision: 'allow'|'ask', mode: string, action: string }}
 */
export function gateFor(mode, action) {
  const effective = PERMISSION_MODES.includes(mode) ? mode : 'normal'
  const name = typeof action === 'string' ? action : ''
  if (effective === 'full') return { decision: 'allow', mode: effective, action: name }
  if (effective === 'readonly') {
    return { decision: READ_ONLY_ACTIONS.has(name) ? 'allow' : 'ask', mode: effective, action: name }
  }
  const verdict = ACTION_GATES[name]
  return { decision: verdict === 'allow' ? 'allow' : 'ask', mode: effective, action: name }
}

/**
 * 给界面看的一句话说明：这一档会怎么做。
 *
 * @param {string} mode
 * @returns {string}
 */
export function describeMode(mode) {
  const effective = PERMISSION_MODES.includes(mode) ? mode : 'normal'
  if (effective === 'full') return '完全权限：动作直接执行，不弹确认（审计照记）'
  if (effective === 'readonly') return '仅可查看：只读操作照常，涉及不可逆的动作都要你同意'
  return '普通允许：建会话、装插件、发布、删除覆盖这些核心动作要你同意，日常可逆动作不问'
}
