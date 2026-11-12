/**
 * 审计日志 —— 动作面的留痕，独立于工单快照。
 *
 * 只记「谁在什么时候对什么做了什么决定」，不记凭据、不记对话正文、不记用户身份信息。
 * 落点：与 work_orders/ 同级派生的 audit/<YYYY-MM-DD>.jsonl，一行一条 JSON。
 *
 * 为什么独立：工单快照回答「这件事现在到哪一步」，审计回答「这个决定是谁做的、过没过闸」。
 * 两者混在一份文件里，查审计要读快照、查快照要被审计噪声干扰。
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { emitChanged } from '../web/changed.js'

/**
 * 审计目录：与 workOrderRoot 同级；root 为空（纯内存）时返回空串。
 *
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function auditRoot(workOrderRoot) {
  const root = String(workOrderRoot ?? '').trim()
  if (root === '') return ''
  return join(dirname(root), 'audit')
}

/**
 * 日期分片文件：按 UTC 日切，避免本地时区把同一批动作拆到两个文件。
 *
 * @param {string} auditDirPath
 * @param {string | Date} [date]
 * @returns {string}
 */
export function auditFileFor(auditDirPath, date = new Date()) {
  const iso = date instanceof Date ? date.toISOString() : String(date)
  return join(auditDirPath, `${iso.slice(0, 10)}.jsonl`)
}

/**
 * 追加一条审计。失败不抛：审计失败不能把主流程打断，但要把失败说清楚。
 *
 * @param {string} workOrderRoot
 * @param {object} entry
 * @returns {{ ok: true, written: boolean, dir?: string, degraded?: string }
 *          | { ok: false, code: string, message: string, dir?: string }}
 */
export function recordAudit(workOrderRoot, entry) {
  const dir = auditRoot(workOrderRoot)
  if (dir === '') return { ok: true, written: false, degraded: 'memory-root' }

  const at = typeof entry?.at === 'string' && entry.at !== '' ? entry.at : new Date().toISOString()
  const line = JSON.stringify({ at, ...entry })
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(auditFileFor(dir, at), `${line}\n`, 'utf8')
    // 契约 §3.1 事件源 B：审计真的落盘了才发（写失败、纯内存模式都不发 —— 客户端拉不到新内容）。
    // 帧不带数据：读回端点 `POST /api/dsh-butler/audit` 会自己去读盘（`src/web/routes.js`
    // 的 `auditRoute`），帧只通知「有新动作，重拉一次」。
    emitChanged('audit', 'core/audit:recordAudit')
    return { ok: true, written: true, dir }
  } catch (error) {
    return {
      ok: false,
      code: 'E_AUDIT_WRITE_FAILED',
      message: `审计写不进去：${error instanceof Error ? error.message : String(error)}`,
      dir,
    }
  }
}
