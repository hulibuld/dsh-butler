/**
 * 开工闸 —— 派活之前，把「这张单还不能开工」的原因一次性说清。
 *
 * 为什么要有这一层：`work-order-store.create()` 只把缺的字段记进 `completeness.missing`
 * （建单是「先把想法记下来」，那时本来就该缺），但**派活是「让人真开工」，缺一样就开不了工**。
 * 旧实现把这两件事混在一起：`completeness.missing` 记了一堆，派活时却不看，
 * 于是任务派出去了、执行体拿到一份没有验收标准的任务书。
 *
 * 这一层只做判定，不改任何数据；判定结果直接是可返回给用户的失败信封。
 *
 * 必填三样（任务书 §五）：done_when（每条都要 verifier）、cancel_path（必须真能点）、
 * context_refs（从哪儿开始的）。加上元信息：goal 非空、schema_version 是整数。
 */

import { CODES, fail } from '../lib/errors.js'
import { validateCancelPath, validateDoneWhen } from '../lib/work-order-schema.js'

/**
 * 派活前必须有实质内容、缺了就**硬拒**的两样。
 *
 * 为什么 `context_refs` 不在这里：它必须是用户真给的一个能打开的定位符
 * （绝对路径 / URL / issue 号）。`plan` 只拿到一句话的 objective，
 * 编一个定位符出来就是伪造来路。所以它是 `SOFT_REQUIRED`：缺了照样提示，
 * 但不拦派活 —— 拦下来也补不上，只会让人卡死。
 */
export const DISPATCH_REQUIRED = Object.freeze(['done_when', 'cancel_path'])

/** 缺了要提示、但插件自己补不出来、因此不硬拦的两样。 */
export const SOFT_REQUIRED = Object.freeze(['context_refs'])

/**
 * 判定一张任务书能不能开工。
 *
 * @param {object} workOrder
 * @param {{ commandExists?: (ref: string) => boolean, availableTools?: string[] }} [env]
 * @returns {{ ok: true, checked: string[] }
 *          | { ok: false, code: string, message: string, fields: object[], hints?: object }}
 */
export function assertWorkOrderReady(workOrder, env = {}) {
  const record = workOrder && typeof workOrder === 'object' ? workOrder : {}
  const fields = []

  if (typeof record.goal !== 'string' || record.goal.trim() === '') {
    fields.push({ path: 'goal', problem: '不能为空：一句话要说清这活干什么' })
  }

  if (!Number.isInteger(record.schema_version)) {
    fields.push({ path: 'schema_version', problem: '必须是整数（任务书 §五 第 1 条）' })
  }

  const doneWhen = Array.isArray(record.done_when) ? record.done_when : []
  if (doneWhen.length === 0) {
    fields.push({ path: 'done_when', problem: '至少要有一条：没有验收标准的活不该派出去' })
  } else {
    doneWhen.forEach((item, index) => {
      const checked = validateDoneWhen([item])
      if (checked.ok !== true) {
        for (const problem of checked.problems ?? []) {
          fields.push({ path: `done_when[${index}]${String(problem.path ?? '').replace(/^done_when\[0\]/, '')}`, problem: problem.problem })
        }
      }
    })
  }

  if (record.cancel_path === null || record.cancel_path === undefined) {
    fields.push({ path: 'cancel_path', problem: '必须给一条真能点的撤销路径（命令或按钮）' })
  } else {
    const cancel = validateCancelPath(record.cancel_path, env)
    if (cancel.ok !== true) {
      for (const problem of cancel.problems ?? []) fields.push({ path: problem.path, problem: problem.problem })
    }
  }

  // context_refs 不硬拦（见 SOFT_REQUIRED 注释），只作为提示带出去。
  const refs = Array.isArray(record.context_refs) ? record.context_refs : []
  const soft = []
  if (refs.length === 0) soft.push({ path: 'context_refs', problem: '还没有来路：建议补一条需求 / issue / 文档 / 报错的定位符与摘要' })

  if (fields.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, `任务书还不能开工：${fields.length} 处没落实，按下表 path 补齐再派。`, {
      workOrderId: record.meta?.id,
      fields,
      nextStep: {
        install: '（无需安装）',
        where: '补齐 done_when（每条带 verifier）/ cancel_path / context_refs 后重新 dispatch',
        back: '这三样是「能开工」的下限，缺了派出去执行体也会退回',
      },
    })
  }

  return { ok: true, checked: [...DISPATCH_REQUIRED], hints: soft }
}

/**
 * 建单时的必填判定（严格版）：plan 已经把字段给全时用它。
 *
 * 与 `assertWorkOrderReady` 的差别只有一条：这里额外要求 `write_scope` 非空 ——
 * 一张单连「改哪儿」都没写，就没法给成员分工。
 *
 * @param {object} workOrder
 * @param {{ commandExists?: (ref: string) => boolean, availableTools?: string[] }} [env]
 * @returns {{ ok: true, checked: string[] } | { ok: false, code: string, message: string, fields: object[] }}
 */
export function assertWorkOrderComplete(workOrder, env = {}) {
  const ready = assertWorkOrderReady(workOrder, env)
  if (ready.ok !== true) return ready

  const refs = Array.isArray(workOrder?.context_refs) ? workOrder.context_refs : []
  if (refs.length === 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '任务书还不能开工：没写来路（context_refs）。', {
      workOrderId: workOrder?.meta?.id,
      fields: [{ path: 'context_refs', problem: '至少要给一条 { locator, digest }' }],
    })
  }

  const scopes = Array.isArray(workOrder?.write_scope) ? workOrder.write_scope : []
  if (scopes.length === 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, '任务书还不能开工：没写写面（write_scope）。', {
      workOrderId: workOrder?.meta?.id,
      fields: [{ path: 'write_scope', problem: '至少要给一条 { repo, paths }，否则成员不知道改哪儿' }],
    })
  }
  return { ok: true, checked: [...ready.checked, 'context_refs', 'write_scope'] }
}
