/**
 * 回报 —— 一句话结果 + ≤3 条要点 + 一个下一步动作。
 *
 * 依据：任务书 §三「回」。由执行体终态报告唤醒，不做主动心跳；
 * 本版进度只能靠用户问「进展如何」时读状态回答。
 *
 * 话术在 src/prompts/report.md；这里只管形状与上限。
 */

import { CODES, fail } from '../lib/errors.js'
import { checkCancelPath } from './confirm.js'

/** 形状写死：一句话、要点最多 3 条、下一步恰好 1 个。 */
export const REPORT_SHAPE = Object.freeze({ oneLine: 1, bulletsMax: 3, nextAction: 1 })

/**
 * @param {{ oneLine?: string, bullets?: string[], nextAction?: string }} report
 * @returns {{ ok: true, text: string, bulletCount: number } | { ok: false, code: string, message: string, fields: object[] }}
 */
export function renderReport(report = {}) {
  const oneLine = String(report.oneLine ?? '').trim()
  const bullets = Array.isArray(report.bullets)
    ? report.bullets.map((bullet) => String(bullet ?? '').trim()).filter((bullet) => bullet !== '')
    : []
  const nextAction = String(report.nextAction ?? '').trim()

  const fields = []

  if (oneLine === '') fields.push({ path: 'oneLine', problem: '一句话结果必须有，不能只甩结构化数据' })
  if (bullets.length > REPORT_SHAPE.bulletsMax) {
    fields.push({
      path: 'bullets',
      problem: `最多 ${REPORT_SHAPE.bulletsMax} 条，现在 ${bullets.length} 条：超出的先合并，别静默截断`,
    })
  }
  if (nextAction === '') fields.push({ path: 'nextAction', problem: '下一步动作必须有一个，且要能点' })

  if (fields.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '回报格式不合格：按下表 path 逐条改。', { fields })
  }

  if (nextAction.startsWith('/')) {
    const checked = checkCancelPath({ kind: 'command', ref: nextAction })
    if (!checked.ok) {
      return fail(checked.code, `下一步动作指向的命令不存在：${nextAction}`, {
        fields: checked.fields ?? [{ path: 'nextAction', problem: checked.message }],
        supported: checked.supported,
      })
    }
  }

  const lines = [oneLine]
  if (bullets.length > 0) {
    lines.push('')
    for (const bullet of bullets) lines.push(`· ${bullet}`)
  }
  lines.push('', `下一步：${nextAction}`)

  return { ok: true, text: lines.join('\n'), bulletCount: bullets.length }
}
