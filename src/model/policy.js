/**
 * 模型策略表（P1–P8）—— 纯函数，不碰宿主。
 *
 * 五个判据全部可观测（docs/能力对齐.md §3.1）：
 *   T 任务类型（六条链之一）
 *   S 写面大小（write_scope 条数：≤3 小 / 4–15 中 / >15 大）
 *   R 是否审查（任务图里 review 节点数）
 *   F 同类失败历史（最小任务记忆里的 failed 计数）
 *   C 成本余量（butler.model.costCeilingUsdPerOrder − 本次已用预估）
 *
 * 复核口径：拿 inputs 能反推出唯一 rule；对不上就是实现漂移。
 */

export const POLICY_RULES = Object.freeze(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8'])

export const SIZE_SMALL = '小'
export const SIZE_MEDIUM = '中'
export const SIZE_LARGE = '大'

const INHERITED = 'inherited'

/**
 * 写面大小：write_scope 条数 ≤3 小、4–15 中、>15 大。
 *
 * @param {unknown} writeScope
 * @returns {'小'|'中'|'大'}
 */
export function sizeOf(writeScope) {
  const count = Array.isArray(writeScope) ? writeScope.length : 0
  if (count <= 3) return SIZE_SMALL
  if (count <= 15) return SIZE_MEDIUM
  return SIZE_LARGE
}

/**
 * 按策略表选一行。
 *
 * @param {{ taskType?: string, size?: string, writeScope?: string[], reviewCount?: number, failureCount?: number, costRemainingUsd?: number }} [inputs]
 * @returns {{ rule: string, preset: string, provider: string, model: string, effort: string, ceilingUsd: number, requiresConfirmation: boolean }}
 */
export function chooseModel(inputs = {}) {
  const T = String(inputs.taskType ?? inputs.T ?? '').trim()
  const S = inputs.size ?? sizeOf(inputs.writeScope)
  const R = Number.isFinite(inputs.reviewCount) ? inputs.reviewCount : 0
  const F = Number.isFinite(inputs.failureCount) ? inputs.failureCount : 0
  const C = Number.isFinite(inputs.costRemainingUsd) ? inputs.costRemainingUsd : Number.POSITIVE_INFINITY

  // P5 先于一切：同类任务失败过两次，升级优先，且必须人工确认。
  if (F >= 2) return row('P5', 'high', 6.0, true)
  // P7 见底：先保不超预算，再谈质量。
  if (C < 0.2) return { ...row('P7', 'low', Math.max(0, C), false), model: 'lightest' }
  if (T === 'constraint' && S === SIZE_SMALL && R === 0) return row('P1', INHERITED, 0.2, false)
  if ((T === 'sourcing' || T === 'checkup') && R === 0) return row('P2', 'low', 0.5, false)
  if (T === 'team' && S !== SIZE_LARGE && R >= 1 && F === 0) return row('P3', 'medium', 2.0, false)
  if (T === 'team' && S === SIZE_LARGE) return row('P4', 'high', 4.0, false)
  if (T === 'repo' || T === 'publish') return row('P6', 'low', 1.0, false)
  return row('P8', INHERITED, 2.0, false)
}

function row(rule, effort, ceilingUsd, requiresConfirmation) {
  return { rule, preset: INHERITED, provider: INHERITED, model: INHERITED, effort, ceilingUsd, requiresConfirmation }
}

/**
 * 策略表的可读描述（给文档/面板用，不参与选择）。
 */
export function describePolicy() {
  return [
    { rule: 'P1', when: 'constraint 且写面小且不审查', effort: INHERITED, ceilingUsd: 0.2 },
    { rule: 'P2', when: 'sourcing / checkup 且不审查', effort: 'low', ceilingUsd: 0.5 },
    { rule: 'P3', when: 'team 且写面 ≤ 中 且要审查 且无失败历史', effort: 'medium', ceilingUsd: 2.0 },
    { rule: 'P4', when: 'team 且写面大', effort: 'high', ceilingUsd: 4.0 },
    { rule: 'P5', when: '同类任务失败 ≥2 次（需人工确认）', effort: 'high', ceilingUsd: 6.0 },
    { rule: 'P6', when: 'repo / publish', effort: 'low', ceilingUsd: 1.0 },
    { rule: 'P7', when: '成本余量 < 0.2', effort: 'low', ceilingUsd: 0.0 },
    { rule: 'P8', when: '以上都不命中', effort: INHERITED, ceilingUsd: 2.0 },
  ]
}
