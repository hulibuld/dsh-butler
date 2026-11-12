/**
 * 注意力预算：同一时刻最多一次主动打断，其余聚合成一句 digest（t5）。
 *
 * 为什么单独成文件，而不是塞进 team-service（三选一里的这一选，理由必须留在文件头）：
 *   1. team-service 已经背着 16 字段工单契约、状态机、审计、六个动作，再往里加一段
 *      「谁配打断、谁排队」的判据，读者要在一千多行里找一段纯投影逻辑，改一处得先读完上下文；
 *   2. 这里是纯函数：零 I/O、零定时器、零存储、不读 store，输入一批 listWorkOrders 的
 *      派生项，输出 { interrupt, queued, digest }，可以直接单测；
 *   3. 同一份判据要给三处用（/butler 面板、企业微信桥 scripts/wechat-bridge.mjs、以后的通知层），
 *      塞进 team-service 就只能从 service 实例上取，桥那种单文件 companion 拿不到。
 *
 * 打断资格只读现有字段，不新增任何存储字段、不动 16 字段契约。三选一命中即可：
 *   - `reversibility === 'irreversible'`     不可逆：发出去就收不回
 *   - `external_side_effect === true`        对外可见：别人会看见，事后解释成本高
 *   - `tools_allow` 里含能执行第三方代码的工具  执行第三方代码：跑的不是我们的代码，后果不可预判
 * 其余一律进 digest，等用户回来一次看完 —— 这就是「人的注意力有限」的落地。
 *
 * 顺序（对齐队长给的规格）：
 *   - 候选池只取「需要你动手」的单（attention === 'blocked'）；running / done 不打断也不排队，
 *     所以全 running 时 interrupt 为 null、queued 为空（不是「排了一堆但不打断」）。
 *   - 可打断项里取输入序最靠前的那条作 interrupt，其余全部进 queued，queued 也按输入序。
 *     说实话：候选池在上面已经过滤成只留 attention === 'blocked'，所以按 attention 排序恒为
 *     平手，实际生效的是输入序（t17 改正了此前「按 attention 降序」的注释）。若将来放宽候选池
 *     （比如把 done 也纳入候选），byAttentionThenInput 才是真正的多档排序。
 *   - digest 从 queued 生成，**先按目标句去重、再截断**：反过来会在 200 字边界把同一句话切出
 *     半截，用户看到像重复了两遍。
 *
 * 200 字口径不另造：直接 import `src/host/terminal-report.js` 的 `SUMMARY_CHAR_MAX`，
 * 与终态报告的要点上限是同一个常量。空输入返回 `{ interrupt: null, queued: [], digest: '' }`，
 * digest 是空串而不是占位句 —— 下游据此判断「没有要说的」，不用再猜。
 */

import { SUMMARY_CHAR_MAX } from '../host/terminal-report.js'

/** attention 的优先级：越大越该先占用那一次打断。 */
export const ATTENTION_RANK = Object.freeze({ blocked: 2, done: 1, running: 0 })

/**
 * 能被判定为「执行第三方代码」的工具名。
 *
 * 匹配分两档（t17 改正）：
 *   一档「整名相等」——下表全表生效，`bash`、`sh`、`py`、`cmd` 这些短词只在这一档命中；
 *   二档「按非字母数字切段」——只对 CODE_EXECUTION_SEGMENT_TOKENS 里的长词生效，
 *   所以 `run_shell`、`run-shell`、`python3` 能命中，而 `node_info`、`cmd_palette` 不会被
 *   误判成「执行第三方代码」（旧实现拿全表做切段比，`node`、`cmd` 一段就中）。
 * 名单故意写死在这里，不做「名字里带 code 就算」这种模糊匹配：宁可漏判进 digest，
 * 不可误判把普通工单当断打。
 */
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
  abandoned: 'blocked',
  failed: 'blocked',
  interrupted: 'blocked',
  cancelled: 'blocked',
  closed: 'done',
  confirmed: 'running',
  dispatched: 'running',
  running: 'running',
})

/**
 * 这批工具里有没有能执行第三方代码的。
 *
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
 *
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
 *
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
 *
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
 *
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
 *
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
 *
 * @param {{ workOrders?: object[] } | object[]} [input]
 * @returns {{ interrupt: object | null, queued: object[], digest: string }}
 */
export function budgetAttention(input = {}) {
  const workOrders = Array.isArray(input) ? input : Array.isArray(input.workOrders) ? input.workOrders : []
  const waiting = workOrders
    .map((item, index) => ({ item, index, attention: attentionOf(item) }))
    .filter((entry) => entry.attention === 'blocked')

  const byAttentionThenInput = (left, right) => {
    const delta = (ATTENTION_RANK[right.attention] ?? 0) - (ATTENTION_RANK[left.attention] ?? 0)
    if (delta !== 0) return delta
    return left.index - right.index
  }

  const interruptible = waiting.filter((entry) => isInterruptWorthy(entry.item)).sort(byAttentionThenInput)
  const chosen = interruptible.length > 0 ? interruptible[0] : null

  const queued = waiting
    .filter((entry) => entry !== chosen)
    .sort(byAttentionThenInput)
    .map((entry) => entry.item)

  return {
    interrupt: chosen === null ? null : chosen.item,
    queued,
    digest: buildDigest(queued),
  }
}

/**
 * 把一份注意力预算渲染成面板顶部那两行（t13 接线）。
 *
 * 放在这个文件而不是 commands/butler.js，是因为 dashboard 分支与 /butler board 都要用同一份措辞；
 * 放 butler.js 会让 dashboard.js 反过来 import 命令层，绕成环。纯函数、零 I/O。
 *
 * 规则：没有 interrupt 就不出这一行（不写「无打断」占位废话）；digest 为空串也不出那一行。
 *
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
