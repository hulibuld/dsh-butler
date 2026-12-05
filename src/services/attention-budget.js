/** 注意力预算：同一时刻最多一次主动打断，其余聚合成一句 digest。 */

import { SUMMARY_CHAR_MAX } from '../host/terminal-report.js'
import { hasRole, roleNameOf } from '../org/matrix.js'

/** attention 的优先级：越大越该先占用那一次打断。 */
export const ATTENTION_RANK = Object.freeze({ blocked: 2, done: 1, running: 0 })

/**
 * 角色权重：同一张单，对不同岗位的「该不该先看到」不一样。
 * 为什么要权重而不是过滤：
 *   过滤（员工根本看不见别人的单）是权限问题，归 org 矩阵管，这里不重复判。
 *   权重是排序问题：经理与员工看到的是**同一批**可打断项，只是先后不同。
 *   混为一谈的后果是「看不见」与「排在后面」在界面上长得一样，用户分不清
 *   是自己无权还是系统没排上来。
 * 权重只管「同级之间谁先」。跨 attention 档（blocked > done > running）仍然
 * 先按 ATTENTION_RANK 排 —— 一条 running 的经理单不该因为职位高就压过 blocked。
 * 取值口径：3 = 全公司视角，2 = 部门视角，1 = 个人视角，0 = 外部协作（只看自己被点名的）。
 * 数字只用于比较，没有单位。
 */
export const ROLE_WEIGHTS = Object.freeze({
  owner: 3,
  manager: 2,
  staff: 1,
  finance: 1,
  hr: 1,
  intern: 1,
  guest: 0,
})

/**
 * 取一个角色的权重。不在册返回 1（与普通成员同档），不返回 0 ——
 * 0 是「外部协作」的语义，不能让一个拼错的岗位名混进去。
 * @param {string} role
 * @returns {number}
 */
export function roleWeightOf(role) {
  const id = typeof role === 'string' ? role.trim() : ''
  if (id === '') return 1
  return Object.prototype.hasOwnProperty.call(ROLE_WEIGHTS, id) ? ROLE_WEIGHTS[id] : 1
}

/**
 * 这个角色看不看得到全公司的阻塞项。
 * 判据是「至少经理级」。不能写成 `>= ROLE_WEIGHTS.owner` —— 那是「只有老板」，
 * 经理会被判成看不见，与任务要求（经理看全公司）正好相反。
 * 也不能写成 `> ROLE_WEIGHTS.staff`：那会把「1 以上」当成全公司，而 1 就是普通成员。
 * @param {string} role
 * @returns {boolean}
 */
export function seesWholeCompany(role) {
  return roleWeightOf(role) >= ROLE_WEIGHTS.manager
}

/**
 * 一条工单属不属于这个角色。
 * 判据取三个来源，任一对上即算「自己的」：
 *   · owner_role / role 字段（工单自己声明的归属岗位）
 *   · assignee / assignee_role（派给了谁）
 *   · origin_role（谁发起的）
 * 一个都对不上时返回 false —— 不猜「大概是我的」。
 * @param {unknown} item
 * @param {string} role
 * @returns {boolean}
 */
export function ownedByRole(item, role) {
  const id = typeof role === 'string' ? role.trim() : ''
  if (id === '') return false
  if (item === null || typeof item !== 'object') return false
  for (const key of ['owner_role', 'role', 'assignee_role', 'origin_role']) {
    if (typeof item[key] === 'string' && item[key].trim() === id) return true
  }
  return false
}

/**
 * 按角色给一条候选加权，供排序用。
 * @param {unknown} item
 * @param {{ role?: string, viewerRole?: string }} [options]
 * @returns {number}
 */
export function weightForViewer(item, options = {}) {
  const viewer = typeof options.viewerRole === 'string' ? options.viewerRole.trim() : ''
  const viewerWeight = roleWeightOf(viewer)
  if (viewer === '') return 0
  // 自己名下的单总是最该先看到：给一个高于任何职位加成的固定分。
  // 用 100 而不是「权重 + 5」，是为了让「我的单」与「职位加成」在数值上不可能重叠。
  if (ownedByRole(item, viewer)) return 100
  // 经理看全公司：别人的单也按岗位本身的权重排。
  if (seesWholeCompany(viewer)) return roleWeightOf(pickRole(item))
  return 0
}

/** 取工单声明的角色，取不到返回空串。 */
function pickRole(item) {
  if (item === null || typeof item !== 'object') return ''
  for (const key of ['owner_role', 'role', 'assignee_role']) {
    if (typeof item[key] === 'string' && item[key].trim() !== '') return item[key].trim()
  }
  return ''
}

/** 能被判定为「执行第三方代码」的工具名。 不可误判把普通工单当断打。 */
export const CODE_EXECUTION_TOKENS = Object.freeze([
  'bash',
  'sh',
  'zsh',
  'shell',
  'terminal',
  'exec',
  'spawn',
  'subprocess',
  'powershell',
  'pwsh',
  'cmd',
  'node',
  'nodejs',
  'deno',
  'bun',
  'python',
  'python3',
  'py',
  'ruby',
  'perl',
  'php',
  'eval',
  'repl',
  'code_interpreter',
])

/**
 * 允许「按段命中」的那一档：只放长度 ≥ 4、且不会和普通词撞车的名字（t17 / 固定清单 A）。
 * 短词（sh / py / cmd / node / exec / eval / repl …）只认整名相等。
 */
export const CODE_EXECUTION_SEGMENT_TOKENS = Object.freeze([
  'bash',
  'shell',
  'terminal',
  'python',
  'python3',
  'powershell',
  'subprocess',
  'code_interpreter',
])

/** 状态 → attention 的兜底投影（与 team-service 的 ATTENTION 同口径，只在字段缺失时用）。 */
const ATTENTION_BY_STATUS = Object.freeze({
  draft: 'blocked',
  reported: 'blocked',
  expired: 'blocked',
  // 「结局已定、用户不必再处理」的三种才算 done。
  //
  // 实测事故：本机 27 张单全被启动扫描推成 abandoned，而这里原本把 abandoned
  // 投影成 blocked，于是看板「等你动手」段里堆了 27 张「停了：太久没回复」。
  // 用户能做的事是零 —— 既不 needsYou，也没有需要他选的岔路，卡片却永远不会消失。
  //
  // 判据是状态机的出边，不是感觉：
  //   closed / cancelled  → TERMINAL_STATUSES，零出边，确实不必处理
  //   abandoned           → 出边只剩 closed/cancelled，都是「收尾」，不是待办
  //   failed / interrupted→ **有**岔路（failed→closed|cancelled；
  //                          interrupted→running|cancelled），要人来选，仍算 blocked
  // 所以只把前三种归 done，别顺手把 failed 也归进去 —— 那会把「该重试的单」
  // 藏进「已结束」，用户就再也看不到它了。
  abandoned: 'done',
  cancelled: 'done',
  closed: 'done',
  // 这两个不能归 done：出边还在，有岔路要人选。归 done 会让「该重试的单」
  // 藏进「已结束」，用户再也看不到它。
  failed: 'blocked',
  interrupted: 'blocked',
  confirmed: 'running',
  dispatched: 'running',
  running: 'running',
})

/**
 * 这批工具里有没有能执行第三方代码的。
 * @param {unknown} tools
 * @returns {boolean}
 */
export function toolsHitCodeExecution(tools) {
  if (!Array.isArray(tools)) return false
  for (const tool of tools) {
    if (typeof tool !== 'string') continue
    const name = tool.trim().toLowerCase()
    if (name === '') continue
    if (CODE_EXECUTION_TOKENS.includes(name)) return true
    const segments = name.split(/[^a-z0-9]+/).filter((segment) => segment !== '')
    if (segments.some((segment) => CODE_EXECUTION_SEGMENT_TOKENS.includes(segment))) return true
  }
  return false
}

/**
 * 这张单配不配占用那一次主动打断（三选一）。只读现有字段，不写回任何东西。
 * @param {unknown} item
 * @returns {boolean}
 */
export function isInterruptWorthy(item) {
  if (item === null || typeof item !== 'object') return false
  if (item.reversibility === 'irreversible') return true
  if (item.external_side_effect === true) return true
  return toolsHitCodeExecution(item.tools_allow)
}

/**
 * 取 attention。优先用 listWorkOrders 已经算好的字段，缺了才按 status 兜底。
 * @param {unknown} item
 * @returns {'blocked' | 'done' | 'running'}
 */
export function attentionOf(item) {
  if (item === null || typeof item !== 'object') return 'running'
  const given = item.attention
  if (given === 'blocked' || given === 'done' || given === 'running') return given
  return ATTENTION_BY_STATUS[item.status] ?? 'running'
}

/**
 * 目标句：去重用它。goal 缺失时退到 digest，都没有给一个可读占位（不返回空串，
 * 否则多张缺目标句的单会被去重成一条，用户会以为只剩一张）。
 * @param {unknown} item
 * @returns {string}
 */
export function goalOf(item) {
  const source = item !== null && typeof item === 'object' ? item : {}
  const goal = typeof source.goal === 'string' ? source.goal.trim() : ''
  if (goal !== '') return goal
  const digest = typeof source.digest === 'string' ? source.digest.trim() : ''
  return digest === '' ? '（没有目标句）' : digest
}

/**
 * 按字符裁断（terminal-report 的 200 字也是按 `String.length` 数的，口径保持一致）。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function clampChars(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  const marker = '…'
  return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`
}

/** 一张单翻成一句人话，优先用 /butler 已经算好的 humanStatus。 */
function labelOf(item) {
  const source = item !== null && typeof item === 'object' ? item : {}
  if (typeof source.humanStatus === 'string' && source.humanStatus.trim() !== '') {
    return source.humanStatus.trim()
  }
  if (typeof source.status === 'string' && source.status.trim() !== '') return source.status.trim()
  return '未知状态'
}

/**
 * 由 queued 生成一句 digest：去重在前、截断在后。
 * @param {object[]} queued
 * @returns {string}
 */
function buildDigest(queued) {
  if (!Array.isArray(queued) || queued.length === 0) return ''
  const seen = new Set()
  const goals = []
  for (const item of queued) {
    const goal = goalOf(item)
    if (seen.has(goal)) continue
    seen.add(goal)
    goals.push(goal)
  }
  const head =
    goals.length === queued.length
      ? `还有 ${queued.length} 张等你动手：`
      : `还有 ${queued.length} 张等你动手（${goals.length} 个目标）：`
  const body = goals.map((goal) => `「${goal}」`).join('；')
  // 函数开头已对空数组 early return，这里 queued 一定非空；旧写法 `queued.length > 0 ? … : ''`
  // 的三元恒为真，是死分支（t17 / 固定清单 B）。
  const tail = `（如 ${labelOf(queued[0])}）`
  return clampChars(`${head}${body}${tail}。`, SUMMARY_CHAR_MAX)
}

/**
 * 算一次注意力预算。纯函数：同样的输入永远同样的输出，不改入参、不读环境。
 * @param {{ workOrders?: object[] } | object[]} [input]
 * @returns {{ interrupt: object | null, queued: object[], digest: string }}
 */
export function budgetAttention(input = {}) {
  const workOrders = Array.isArray(input) ? input : Array.isArray(input.workOrders) ? input.workOrders : []
  // 看的人是谁。缺省空串 = 不知道是谁在看，此时不加任何角色权重，
  // 排序退化成「按 attention 档 + 输入序」—— 与加权重之前逐字节一致。
  const viewerRole = Array.isArray(input) || input === null || typeof input !== 'object'
    ? ''
    : (typeof input.viewerRole === 'string' ? input.viewerRole.trim() : '')

  const waiting = workOrders
    .map((item, index) => ({
      item,
      index,
      attention: attentionOf(item),
      weight: weightForViewer(item, { viewerRole }),
    }))
    .filter((entry) => entry.attention === 'blocked')

  // 两级排序，顺序不能反：
  //   ① attention 档（blocked > done > running）
  //   ② 角色权重（我的单 100 > 职位加成 > 0）
  //   ③ 输入序（同权重保持稳定，不给用户「同样的单每次位置都不一样」的观感）
  // 权重放在 attention 之后：一条 running 的经理单不该压过一条 blocked 的普通单。
  const byAttentionThenWeight = (left, right) => {
    const delta = (ATTENTION_RANK[right.attention] ?? 0) - (ATTENTION_RANK[left.attention] ?? 0)
    if (delta !== 0) return delta
    const weightDelta = (right.weight ?? 0) - (left.weight ?? 0)
    if (weightDelta !== 0) return weightDelta
    return left.index - right.index
  }

  const interruptible = waiting.filter((entry) => isInterruptWorthy(entry.item)).sort(byAttentionThenWeight)
  const chosen = interruptible.length > 0 ? interruptible[0] : null

  const queued = waiting
    .filter((entry) => entry !== chosen)
    .sort(byAttentionThenWeight)
    .map((entry) => entry.item)

  return {
    interrupt: chosen === null ? null : chosen.item,
    queued,
    digest: buildDigest(queued),
  }
}

/**
 * 只看不改：算出「按谁的眼睛排的」。
 * 为什么不把 viewerRole 塞进 budgetAttention 的返回值：它的返回形状（恰三键）
 * 被既有断言钉住，加一个键会让那条断言红。排序结果本身已经体现了权重，
 * 这一句说明是给人看的，单独出一个函数，调用方要用就自己调。
 * @param {string} viewerRole
 * @returns {string}
 */
export function viewerOf(viewerRole) {
  return typeof viewerRole === 'string' ? viewerRole.trim() : ''
}

/**
 * 某一句 digest 之外，单独给出一行「你这个岗位管到哪」的说明。
 * 为什么要说：经理与员工看到同一批单，只是顺序不同。不说明的话，
 * 员工看到别人单排在前面会以为是权限出了问题；经理看到自己的单排在后面
 * 会以为系统没认他的职位。
 * @param {string} viewerRole
 * @returns {string}
 */
export function describeScope(viewerRole) {
  const id = typeof viewerRole === 'string' ? viewerRole.trim() : ''
  if (id === '') return ''
  const weight = roleWeightOf(id)
  if (weight >= ROLE_WEIGHTS.owner) return `按「${roleNameOf(id)}」排：全公司的阻塞项都在你这一屏，你在末尾的单排最前。`
  if (weight >= ROLE_WEIGHTS.manager) return `按「${roleNameOf(id)}」排：部门范围的阻塞项优先，你自己的单永远排最前。`
  if (weight <= 0) return `按「${roleNameOf(id)}」排：只把你被点名的单排上来，其余只计数不展开。`
  return `按「${roleNameOf(id)}」排：你自己的单排最前，其余按岗位权重排。`
}

/**
 * 把一份注意力预算渲染成面板顶部那两行（t13 接线）。
 * @param {{ interrupt?: object | null, digest?: string }} [budget]
 * @returns {string[]}
 */
export function renderAttentionLines(budget) {
  const lines = []
  if (budget === null || typeof budget !== 'object') return lines
  const interrupt = budget.interrupt
  if (interrupt !== null && typeof interrupt === 'object') {
    const label =
      typeof interrupt.humanStatus === 'string' && interrupt.humanStatus.trim() !== ''
        ? interrupt.humanStatus.trim()
        : '需要你决定'
    const goalRaw = typeof interrupt.goal === 'string' ? interrupt.goal.trim() : ''
    const goal = goalRaw === '' ? '（没有目标句）' : goalRaw
    lines.push(`先看这一条（同一时刻最多打断一次）：${label} —— ${goal}`)
  }
  const digest = typeof budget.digest === 'string' ? budget.digest.trim() : ''
  if (digest !== '') lines.push(`其余：${digest}`)
  return lines
}
