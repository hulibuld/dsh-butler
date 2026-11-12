/**
 * schema 层入口 —— 任务书 §五（16 字段）在包内的唯一取用点。
 *
 * **这里不实现校验**：校验本体是 `src/lib/work-order-schema.js`（t41 已覆盖），
 * 本文件只做两件事：
 *   1. 原样 re-export，让 `src/services/**` 从「层」取数，而不是到处 import 具体文件；
 *   2. 把 §五 的 16 字段清单收在这里（由 FIELD_GROUPS 推导），
 *      避免各服务各写一份字面量表（架构文档 G-12：字段清单要有单一来源）。
 *
 * 包内只有一套校验实现：`grep -rn "export function validateWorkOrder"` 只应命中
 * `src/lib/work-order-schema.js`。
 */

import {
  FIELD_GROUPS,
  MAX_READABLE_SCHEMA_VERSION,
  REQUIRED_FIELDS,
  SCHEMA_VERSION,
} from '../lib/work-order-schema.js'

export {
  FIELD_GROUPS,
  MAX_READABLE_SCHEMA_VERSION,
  REQUIRED_FIELDS,
  REVERSIBILITY,
  SCHEMA_VERSION,
  VERIFIERS,
  normalizeContextRef,
  validateCancelPath,
  validateDoneWhen,
  validateWorkOrder,
} from '../lib/work-order-schema.js'

/**
 * 任务书 §五 展开后的 16 个字段（meta 算一个字段）。
 *
 * `scope_arrays` 一组在任务书里是四个并列字段（not_doing / boundary / must_hold / may_vary），
 * 这里拆开，保证「16」这个数是可数、可断言的。
 */
export const WORK_ORDER_FIELDS = Object.freeze(
  FIELD_GROUPS.flatMap((group) => (group.name === 'scope_arrays'
    ? ['not_doing', 'boundary', 'must_hold', 'may_vary']
    : [group.name])),
)

/**
 * 诊断：报出本实现认的字段数、必填口径与版本（给 describe() / 报错文档用）。
 *
 * @returns {{ fields: string[], count: number, required: string[], schemaVersion: number, maxReadableVersion: number }}
 */
export function describeSchema() {
  return {
    fields: [...WORK_ORDER_FIELDS],
    count: WORK_ORDER_FIELDS.length,
    required: [...REQUIRED_FIELDS],
    schemaVersion: SCHEMA_VERSION,
    maxReadableVersion: MAX_READABLE_SCHEMA_VERSION,
  }
}
