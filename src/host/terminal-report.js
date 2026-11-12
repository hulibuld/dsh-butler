/**
 * 终态报告的唯一契约 —— 命令路径（`reportWorkOrder`）与事件路径（`subagent/end` / 对账）
 * 都必须先过这里。
 *
 * 形状（任务书 §六「回」）：
 *   { workOrderId, taskId?, outcome: 'succeeded'|'failed', summary: string[≤3], evidence: string[] }
 *
 * 旧实现有两套：事件路径用 `summary` 数组，命令路径用 `summary: evidence` 字符串。
 * 同一个字段两种类型，下游谁也不知道该按哪个读。现在字符串也收，但**一律归一成数组**，
 * 且最多三条（任务书 §三：一句话 + ≤3 要点）。
 */

import { CODES, fail } from '../lib/errors.js'

/** 报告的全部键。多一个不致命（保留扩展位），但下面这五个是标准形状。 */
export const TERMINAL_REPORT_FIELDS = Object.freeze(['workOrderId', 'taskId', 'outcome', 'summary', 'evidence'])

/** 要点上限（任务书 §三）。 */
export const SUMMARY_MAX = 3

/** 要点总长度上限（对齐 Super Agent「汇报控制在 100 词以内」；按字符计）。 */
export const SUMMARY_CHAR_MAX = 200

/** 合法的 outcome。 */
export const OUTCOMES = Object.freeze(['succeeded', 'failed'])

/**
 * 把任意来源的输入归一成唯一契约。
 *
 * 兼容三种历史写法：
 *   - 事件路径：`{ workOrderId, taskId, outcome, summary: string[], evidence: string[] }`
 *   - 命令路径：`{ workOrderId, evidence: '一句话结果' }`（旧实现把 evidence 当 summary 用）
 *   - 简写：`{ workOrderId, summary: '一句话' }`
 *
 * 归一之后：`summary` 一定是字符串数组（≤3），`evidence` 一定是字符串数组。
 *
 * @param {object} input
 * @returns {{ ok: true, report: object } | { ok: false, code: string, message: string, fields?: object[] }}
 */
export function normalizeTerminalReport(input) {
  const source = input && typeof input === 'object' ? input : {}
  const fields = []

  const workOrderId = String(source.workOrderId ?? '').trim()
  if (workOrderId === '') fields.push({ path: 'workOrderId', problem: '必须是非空字符串' })

  const rawOutcome = String(source.outcome ?? '').trim()
  // 命令路径通常只说「做完了」，没有 outcome；默认按做成处理，不编造失败。
  const outcome = rawOutcome === '' ? 'succeeded' : rawOutcome
  if (!OUTCOMES.includes(outcome)) {
    fields.push({ path: 'outcome', problem: `只接受 ${OUTCOMES.join(' / ')}` })
  }

  const summary = normalizePoints(source.summary, source.evidence)
  const evidence = normalizeEvidence(source.evidence, source.summary)
  const summaryChars = summary.reduce((total, line) => total + line.length, 0)
  if (summaryChars > SUMMARY_CHAR_MAX) {
    fields.push({
      path: 'summary',
      problem: `要点总长度 ${summaryChars} 字，超过上限 ${SUMMARY_CHAR_MAX} 字：先一句话说结果，细节放 evidence`,
    })
  }

  if (fields.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '终态报告不合格：按下表 path 逐条改。', { fields })
  }

  return {
    ok: true,
    report: {
      workOrderId,
      taskId: String(source.taskId ?? '').trim(),
      outcome,
      summary,
      evidence,
    },
  }
}

/**
 * 要点：数组或字符串都收，去空、截到 3 条。
 *
 * @param {unknown} summary
 * @param {unknown} evidence
 * @returns {string[]}
 */
export function normalizePoints(summary, evidence) {
  const fromSummary = toLines(summary)
  if (fromSummary.length > 0) return fromSummary.slice(0, SUMMARY_MAX)
  // 旧命令路径把一句话放在 evidence 里：至少别让结果变成空要点。
  return toLines(evidence).slice(0, SUMMARY_MAX)
}

/**
 * 证据：数组或字符串都收，去空，不截断（证据可以长）。
 *
 * @param {unknown} evidence
 * @param {unknown} summary
 * @returns {string[]}
 */
export function normalizeEvidence(evidence, summary) {
  const lines = toLines(evidence)
  if (lines.length > 0) return lines
  return toLines(summary)
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function toLines(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? '').trim()).filter(Boolean)
  }
  const text = String(value ?? '').trim()
  return text === '' ? [] : [text]
}

/**
 * 报告是否带得动一次推进（有没有实质性内容）。
 *
 * 「没报告」与「报告说没事」是两件事：前者停在原地，后者才推进状态机。
 *
 * @param {object} input
 * @returns {boolean}
 */
export function hasTerminalContent(input) {
  if (!input || typeof input !== 'object') return false
  if (String(input.outcome ?? '').trim() !== '') return true
  if (String(input.taskId ?? '').trim() !== '') return true
  return toLines(input.summary).length > 0 || toLines(input.evidence).length > 0
}
