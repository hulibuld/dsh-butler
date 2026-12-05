/**
 * 三维成本账 —— 按 role / 工单 / 天 三个维度聚合。
 * 为什么需要第三个维度：dashboard.js 已有的 `aggregateUsage` / `aggregateCost` 只按
 * provider:model 分桶，回答「这家渠道花了多少」。团队一多，真正要回答的是另三个问题：
 *   · 哪个角色最费钱（role 维度）→ 决定要不要给这个角色换便宜模型；
 *   · 哪张单最费钱（workOrder 维度）→ 决定这类活该不该拆小；
 *   · 今天比昨天贵多少（day 维度）→ 决定要不要现在停手。
 * 三张表同源、口径一致，才能在界面上并排看而不打架。
 * 硬约束：**零定时器**。
 *   本文件全是对账本的纯读投影：给输入、出结果，不读盘、不读时钟、不起 interval。
 *   账本的读盘发生在调用方（dashboard 的 collect 那一路），采样也由调用方决定什么时候采。
 *   「懒采样」的落点就是这里：没有调用就没有计算，没有计算就没有新数字。
 * 账本条目的形状（沿用 $DSH_HOME/storages/cost-meter/ledger.json 的结构）：
 *   { days: [{ date, byProviderModel: { 'p:m': {calls, cost, costCny, input, output} } }] }
 * 本文件额外认两个可选标签：`role` 与 `workOrderId`。
 *   账本里没有它们时，对应维度返回「不可得」而不是 0 —— 0 会被读成「这个角色没花钱」，
 *   而真相是「没有记录」。这两种结论对决策的影响完全相反。
 */

/** 一天里的一条聚合行。字段固定，界面按它画表。 */
export const COST_ROW_FIELDS = Object.freeze(['key', 'label', 'calls', 'cost', 'input', 'output'])

/** 三个维度的稳定 id。顺序即界面上的排列顺序。 */
export const COST_DIMENSIONS = Object.freeze(['role', 'workOrder', 'day'])

export const DIMENSION_LABELS = Object.freeze({
  role: '按角色',
  workOrder: '按工单',
  day: '按天',
})

/** 没有任何记录时给的原因：分开说，否则「账本没读进来」会被当成「真的没花钱」。 */
export const COST_REASONS = Object.freeze({
  noLedger: '没有读到成本账本，三个维度都算不出来。',
  noLabels: '账本里没有 role / workOrderId 标签，只能按天分；要给前两个维度记账，得先让派活时带上标签。',
  empty: '账本里没有可聚合的日期分片。',
})

function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function round(value, digits) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 取账本的日期分片数组。形状不对一律当空数组，不抛。
 * @param {unknown} ledger
 * @returns {object[]}
 */
function daysOf(ledger) {
  if (ledger === null || typeof ledger !== 'object') return []
  const days = /** @type {any} */ (ledger).days
  return Array.isArray(days) ? days.filter((day) => day !== null && typeof day === 'object') : []
}

/**
 * 一条账本行取成本：优先用本币（costCny），没有才退回 cost。
 * 为什么统一成一个数：三个维度并排看时，混着两种币种会得出错误的排序。
 * 口径与 dashboard.js 的 aggregateModelAvailability 一致，不另立一套。
 * @param {object} row
 * @returns {number}
 */
function costOf(row) {
  if (row === null || typeof row !== 'object') return 0
  return typeof row.costCny === 'number' ? num(row.costCny) : num(row.cost)
}

/**
 * 把账本摊平成「一条一调用」的行，再按维度分组。
 * 为什么要先摊平：账本按天 × 模型分桶，同一张单的两次调用可能落在两天、两个模型上。
 * 分组必须在摊平之后做，否则「按工单」会把同一张单算成好几行。
 * @param {unknown} ledger
 * @returns {{ rows: object[], hasRoleLabel: boolean, hasWorkOrderLabel: boolean }}
 */
export function flattenLedger(ledger) {
  const rows = []
  let hasRoleLabel = false
  let hasWorkOrderLabel = false
  for (const day of daysOf(ledger)) {
    const date = text(day.date) || text(day.day)
    const byModel = day.byProviderModel !== null && typeof day.byProviderModel === 'object' ? day.byProviderModel : {}
    for (const bucketKey of Object.keys(byModel)) {
      const bucket = byModel[bucketKey]
      if (bucket === null || typeof bucket !== 'object') continue
      const role = text(bucket.role)
      const workOrderId = text(bucket.workOrderId) || text(bucket.workOrder)
      if (role !== '') hasRoleLabel = true
      if (workOrderId !== '') hasWorkOrderLabel = true
      rows.push({
        date,
        bucket: bucketKey,
        role,
        workOrderId,
        calls: num(bucket.calls),
        cost: costOf(bucket),
        input: num(bucket.input),
        output: num(bucket.output),
      })
    }
  }
  return { rows, hasRoleLabel, hasWorkOrderLabel }
}

/**
 * 把摊平后的行按某个键聚合。
 * @param {object[]} rows
 * @param {(row: object) => string} keyOf
 * @param {(key: string) => string} labelOf
 * @returns {object[]}
 */
function groupBy(rows, keyOf, labelOf) {
  const buckets = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    if (key === '') continue
    const current = buckets.get(key) ?? { key, label: labelOf(key), calls: 0, cost: 0, input: 0, output: 0 }
    current.calls += row.calls
    current.cost += row.cost
    current.input += row.input
    current.output += row.output
    buckets.set(key, current)
  }
  return [...buckets.values()]
    .map((row) => ({ ...row, cost: round(row.cost, 4) }))
    .sort((left, right) => {
      const diff = right.cost - left.cost
      if (diff !== 0) return diff
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
    })
}

/**
 * 算三维成本账。
 * 返回每一维都是 `{ available, rows, reason? }`：
 *   · available=false 时 rows 一定是空数组，原因写在 reason 里；
 *   · available=true 且 rows 为空数组，含义是「这个维度没数据，但维度本身是通的」
 *     （比如账本有标签、但今天这个角色确实没干活）。
 * 这两个状态必须能分开 —— 界面上一行「0.00」与一行「没有记录」不是同一件事。
 * @param {unknown} ledger
 * @param {{ roleLabels?: Record<string, string> }} [options] 角色 id → 中文名
 * @returns {{
 *   available: boolean, reason: string,
 *   role: { available: boolean, rows: object[], reason: string },
 *   workOrder: { available: boolean, rows: object[], reason: string },
 *   day: { available: boolean, rows: object[], reason: string },
 *   total: { calls: number, cost: number, input: number, output: number },
 * }}
 */
export function aggregateCostByDimension(ledger, options = {}) {
  const dateShards = daysOf(ledger)
  if (dateShards.length === 0) {
    return emptyResult(COST_REASONS.noLedger)
  }

  const { rows, hasRoleLabel, hasWorkOrderLabel } = flattenLedger(ledger)
  if (rows.length === 0) {
    // 有日期分片但一条可聚合的桶都没有：这不是「账本没读进来」，是账本里没内容。
    return emptyResult(COST_REASONS.empty)
  }

  const roleLabels = options.roleLabels !== null && typeof options.roleLabels === 'object' ? options.roleLabels : {}

  const roleRows = hasRoleLabel
    ? groupBy(rows, (row) => row.role, (key) => text(roleLabels[key]) || key)
    : []
  const workOrderRows = hasWorkOrderLabel
    ? groupBy(rows, (row) => row.workOrderId, (key) => key)
    : []
  const dayRows = groupBy(rows, (row) => row.date, (key) => key)

  const total = rows.reduce(
    (acc, row) => ({
      calls: acc.calls + row.calls,
      cost: acc.cost + row.cost,
      input: acc.input + row.input,
      output: acc.output + row.output,
    }),
    { calls: 0, cost: 0, input: 0, output: 0 },
  )

  // 未终结维度（没有标签）与「有标签但今天为空」分开表达。
  const labelReason = hasRoleLabel && hasWorkOrderLabel ? '' : COST_REASONS.noLabels

  return {
    available: true,
    reason: labelReason,
    role: hasRoleLabel
      ? { available: true, rows: roleRows, reason: '' }
      : { available: false, rows: [], reason: '账本里没有 role 标签，按角色这一维算不出来。' },
    workOrder: hasWorkOrderLabel
      ? { available: true, rows: workOrderRows, reason: '' }
      : { available: false, rows: [], reason: '账本里没有 workOrderId 标签，按工单这一维算不出来。' },
    day: { available: true, rows: dayRows, reason: '' },
    total: { ...total, cost: round(total.cost, 4) },
  }
}

/** 三个维度一起不可得时的统一形状。 */
function emptyResult(reason) {
  const dimension = { available: false, rows: [], reason }
  return {
    available: false,
    reason,
    role: { ...dimension },
    workOrder: { ...dimension },
    day: { ...dimension },
    total: { calls: 0, cost: 0, input: 0, output: 0 },
  }
}

/**
 * 把三维结果渲染成几行文字（`/butler cost` 用）。
 * 数字一律带两位小数；不可得的维度写原因而不是写 0 —— 一句「不可得：…」比
 * 一行 0.00 诚实，也不会让人以为那个角色真的没花钱。
 * @param {ReturnType<typeof aggregateCostByDimension>} result
 * @returns {string[]}
 */
export function renderCostReport(result) {
  const lines = []
  if (result === null || typeof result !== 'object') return ['成本账：没有数据']
  if (result.available !== true) {
    lines.push(`成本账：不可得 —— ${result.reason || '原因未给'}`)
    return lines
  }
  lines.push(`成本账（合计 ${money(result.total.cost)}，${result.total.calls} 次调用，输入 ${result.total.input} / 输出 ${result.total.output} tokens）`)
  for (const dimension of COST_DIMENSIONS) {
    const part = result[dimension]
    const title = DIMENSION_LABELS[dimension]
    if (!part || part.available !== true) {
      lines.push(`  ${title}：不可得 —— ${part?.reason || '原因未给'}`)
      continue
    }
    if (part.rows.length === 0) {
      lines.push(`  ${title}：没有记录`)
      continue
    }
    lines.push(`  ${title}：`)
    for (const row of part.rows.slice(0, 8)) {
      lines.push(`    ${row.label} —— ${money(row.cost)}（${row.calls} 次）`)
    }
    if (part.rows.length > 8) lines.push(`    另有 ${part.rows.length - 8} 项未展开`)
  }
  if (result.reason) lines.push(`  注意：${result.reason}`)
  return lines
}

function money(value) {
  const amount = num(value)
  return `${amount.toFixed(2)} 元`
}
