/**
 * 任务书 schema —— 任务书 §五（第 40–52 行，13 条）的字段表与校验（t41 ①）。
 *
 * 三条硬规则：
 *   1. 校验失败返回结构化 failed（{ok:false, code, message, fields[]}），**不抛异常**。
 *   2. `write_scope` 只做派活前提示、不做拦截（§七 原文）——这里只校验形状，不判重叠。
 *   3. `tools_allow` 必须来自宿主枚举；传了 env.availableTools 就做子集校验，不许自由填写。
 *
 * 收在 lib/ 而不是 src/butler/：包内只允许一套实现。
 */

import { CODES, fail } from './errors.js'

/** 本实现写出的 schema 版本。同时写顶层与 meta.schema_version 两处。 */
export const SCHEMA_VERSION = 1

/** 最高可读版本；读到更高版本只读，任何写入返回 E_SCHEMA_TOO_NEW。 */
export const MAX_READABLE_SCHEMA_VERSION = 1

/** done_when 的验证者只允许两个值：缺了就是硬错，不允许默认 auto。 */
export const VERIFIERS = Object.freeze(['auto', 'human'])

/** 可逆性三值（§五 第 10 条）。 */
export const REVERSIBILITY = Object.freeze(['reversible', 'replayable', 'irreversible'])

/**
 * 13 个字段组，逐条对应任务书 §五 的 13 个 bullet。
 * 这是契约数据；校验逻辑只读它，不在别处再写一份字段表。
 */
export const FIELD_GROUPS = Object.freeze([
  { name: 'meta', taskbookLine: 40, note: 'id / rev / created_at / origin_session / schema_version / updated_at' },
  { name: 'goal', taskbookLine: 41, note: '一句话目标产物，非空' },
  { name: 'done_when', taskbookLine: 42, note: '每条四要素：标准 / 验证者 / 在哪 / 验什么；缺 verifier 整单不合法' },
  { name: 'scope_arrays', taskbookLine: 43, note: 'not_doing / boundary / must_hold / may_vary，均允许空数组' },
  { name: 'write_scope', taskbookLine: 44, note: '仓库 + 路径；只做派活前提示，不做拦截' },
  { name: 'assumptions', taskbookLine: 45, note: '允许为空数组' },
  { name: 'context_refs', taskbookLine: 46, note: '每项 = 可直接打开的定位符 + 一句摘要，不写「取法」' },
  { name: 'external_side_effect', taskbookLine: 47, note: '布尔' },
  { name: 'publish_target', taskbookLine: 48, note: '仅当 external_side_effect=true 必填，否则必须为 null' },
  { name: 'reversibility', taskbookLine: 49, note: 'reversible | replayable | irreversible' },
  { name: 'cancel_path', taskbookLine: 50, note: '必须指向一个已存在的命令或按钮' },
  { name: 'tools_allow', taskbookLine: 51, note: '从宿主枚举生成，不许自由填写' },
  { name: 'open_questions', taskbookLine: 52, note: '允许为空数组' },
])

/** 13 个字段组名，供「字段是否齐全」的机械检查用。 */
export const REQUIRED_FIELDS = Object.freeze(FIELD_GROUPS.map((group) => group.name))

/**
 * 校验 done_when：四要素齐全、verifier 合法、每条都能被第三方按字面复现。
 *
 * @param {unknown} list
 * @returns {{ ok: true } | { ok: false, problems: Array<{ path: string, problem: string }> }}
 */
export function validateDoneWhen(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, problems: [{ path: 'done_when', problem: '必须是非空数组（每条都是可判定的完成条件）' }] }
  }

  const problems = []
  list.forEach((item, index) => {
    const at = `done_when[${index}]`
    if (!item || typeof item !== 'object') {
      problems.push({ path: at, problem: '必须是对象' })
      return
    }
    if (typeof item.criterion !== 'string' || item.criterion.trim() === '') {
      problems.push({ path: `${at}.criterion`, problem: '标准不能为空' })
    }
    if (!VERIFIERS.includes(item.verifier)) {
      problems.push({ path: `${at}.verifier`, problem: `必须是 ${VERIFIERS.join(' / ')}；缺了不许默认 auto` })
    }
    if (typeof item.where !== 'string' || item.where.trim() === '') {
      problems.push({ path: `${at}.where`, problem: '在哪验不能为空（命令 / 路径 / 页面）' })
    }
    if (typeof item.check !== 'string' || item.check.trim() === '') {
      problems.push({ path: `${at}.check`, problem: '验什么不能为空' })
    }
  })

  return problems.length > 0 ? { ok: false, problems } : { ok: true }
}

const ABSOLUTE_PATH = /^\//
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i
const ISSUE_NUMBER = /^#\d+$/
const REPO_ISSUE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+$/

/**
 * 归一一个 context_ref：定位符必须是绝对路径 / URL / issue 号；摘要非空。
 * 「取法」（比如「见 xxx 文档第 3 节」）不是定位符，一律拒。
 *
 * @param {unknown} ref
 * @returns {{ ok: true, value: { locator: string, digest: string } } | { ok: false, problem: string }}
 */
export function normalizeContextRef(ref) {
  if (!ref || typeof ref !== 'object') return { ok: false, problem: '必须是 { locator, digest } 对象' }
  const locator = typeof ref.locator === 'string' ? ref.locator.trim() : ''
  const digest = typeof ref.digest === 'string' ? ref.digest.trim() : ''

  const isLocator =
    ABSOLUTE_PATH.test(locator) || URL_LIKE.test(locator) || ISSUE_NUMBER.test(locator) || REPO_ISSUE.test(locator)
  if (!isLocator) {
    return { ok: false, problem: `定位符必须能直接打开（绝对路径 / URL / issue 号），收到：${locator || '（空）'}` }
  }
  if (digest === '') return { ok: false, problem: '摘要不能为空' }
  return { ok: true, value: { locator, digest } }
}

/**
 * 校验 cancel_path 指向的东西真的存在（§五 第 11 条 / §八「撤销路径必须可点」）。
 *
 * @param {unknown} cancelPath
 * @param {{ commandExists?: (ref: string) => boolean }} [env]
 * @returns {{ ok: true } | { ok: false, problems: Array<{ path: string, problem: string }> }}
 */
export function validateCancelPath(cancelPath, env = {}) {
  const problems = []
  if (!cancelPath || typeof cancelPath !== 'object') {
    return { ok: false, problems: [{ path: 'cancel_path', problem: '必须是 { kind, ref } 对象' }] }
  }
  if (!['command', 'button'].includes(cancelPath.kind)) {
    problems.push({ path: 'cancel_path.kind', problem: '只能是 command 或 button' })
  }
  const ref = typeof cancelPath.ref === 'string' ? cancelPath.ref.trim() : ''
  if (ref === '') problems.push({ path: 'cancel_path.ref', problem: '必须指向一个真的能点的东西，不写概念' })
  if (ref !== '' && typeof env.commandExists === 'function' && env.commandExists(ref) !== true) {
    problems.push({ path: 'cancel_path.ref', problem: `指向的命令/按钮不存在：${ref}` })
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true }
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/**
 * 逐字段校验整单。
 *
 * @param {unknown} candidate
 * @param {{ commandExists?: (ref: string) => boolean, availableTools?: string[] }} [env]
 * @returns {{ ok: true, record: object } | { ok: false, code: string, message: string, fields: Array<{ path: string, problem: string }> }}
 */
export function validateWorkOrder(candidate, env = {}) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return fail(CODES.TASK_CONTRACT_INVALID, '任务书必须是对象。', {
      fields: [{ path: '(root)', problem: '不是对象' }],
    })
  }

  const problems = []
  const push = (path, problem) => problems.push({ path, problem })

  // 1 meta（§五 第 1 条）
  const meta = candidate.meta
  if (!meta || typeof meta !== 'object') {
    push('meta', '必须是对象')
  } else {
    if (typeof meta.id !== 'string' || meta.id.trim() === '') push('meta.id', '不能为空')
    if (!Number.isInteger(meta.rev) || meta.rev < 1) push('meta.rev', '必须是正整数')
    if (typeof meta.created_at !== 'string' || meta.created_at.trim() === '') push('meta.created_at', '不能为空')
    if (typeof meta.updated_at !== 'string' || meta.updated_at.trim() === '') push('meta.updated_at', '不能为空')
    if (typeof meta.origin_session !== 'string' || meta.origin_session.trim() === '') {
      push('meta.origin_session', '不能为空（回报回哪个会话）')
    }
    if (!Number.isInteger(meta.schema_version)) push('meta.schema_version', '必须是整数')
  }

  // schema_version（顶层与 meta 必须一致）
  if (!Number.isInteger(candidate.schema_version)) {
    push('schema_version', '必须是整数')
  } else if (candidate.schema_version > MAX_READABLE_SCHEMA_VERSION) {
    return fail(CODES.SCHEMA_TOO_NEW, `任务书 schema_version=${candidate.schema_version} 高于本实现可读的 ${MAX_READABLE_SCHEMA_VERSION}。`, {
      fields: [{ path: 'schema_version', problem: '版本过新，本实现只读不写' }],
    })
  } else if (meta && typeof meta === 'object' && candidate.schema_version !== meta.schema_version) {
    push('schema_version', '必须等于 meta.schema_version')
  }

  if (typeof candidate.status !== 'string' || candidate.status.trim() === '') push('status', '不能为空')

  // 2 goal（§五 第 2 条）
  if (typeof candidate.goal !== 'string' || candidate.goal.trim() === '') push('goal', '一句话目标产物不能为空')

  // 3 done_when（§五 第 3 条）
  const doneWhen = validateDoneWhen(candidate.done_when)
  if (!doneWhen.ok) problems.push(...doneWhen.problems)

  // 4 not_doing / boundary / must_hold / may_vary（§五 第 4 条）
  for (const key of ['not_doing', 'boundary', 'must_hold', 'may_vary']) {
    if (!isStringArray(candidate[key])) push(key, '必须是字符串数组（允许为空数组）')
  }

  // 5 write_scope（§五 第 5 条）：只校验形状，不判重叠
  if (!Array.isArray(candidate.write_scope)) {
    push('write_scope', '必须是数组（允许为空数组）')
  } else {
    candidate.write_scope.forEach((scope, index) => {
      if (!scope || typeof scope !== 'object') push(`write_scope[${index}]`, '必须是 { repo, paths } 对象')
      else {
        if (typeof scope.repo !== 'string' || scope.repo.trim() === '') push(`write_scope[${index}].repo`, '不能为空')
        if (!isStringArray(scope.paths)) push(`write_scope[${index}].paths`, '必须是字符串数组')
      }
    })
  }

  // 6 assumptions（§五 第 6 条）
  if (!isStringArray(candidate.assumptions)) push('assumptions', '必须是字符串数组（允许为空数组）')

  // 7 context_refs（§五 第 7 条）
  if (!Array.isArray(candidate.context_refs)) {
    push('context_refs', '必须是数组')
  } else {
    candidate.context_refs.forEach((ref, index) => {
      const normalized = normalizeContextRef(ref)
      if (!normalized.ok) push(`context_refs[${index}]`, normalized.problem)
    })
  }

  // 8 / 9 external_side_effect + publish_target
  if (typeof candidate.external_side_effect !== 'boolean') {
    push('external_side_effect', '必须是布尔')
  }
  const target = candidate.publish_target
  if (candidate.external_side_effect === true) {
    if (!target || typeof target !== 'object') push('publish_target', 'external_side_effect=true 时必填 { action, target }')
    else {
      if (typeof target.action !== 'string' || target.action.trim() === '') push('publish_target.action', '不能为空')
      if (typeof target.target !== 'string' || target.target.trim() === '') push('publish_target.target', '不能为空')
    }
  } else if (target !== null && target !== undefined) {
    push('publish_target', 'external_side_effect=false 时必须为 null')
  }

  // 10 reversibility
  if (!REVERSIBILITY.includes(candidate.reversibility)) {
    push('reversibility', `必须是 ${REVERSIBILITY.join(' / ')}`)
  }

  // 11 cancel_path
  const cancelPath = validateCancelPath(candidate.cancel_path, env)
  if (!cancelPath.ok) problems.push(...cancelPath.problems)

  // 12 tools_allow（传了宿主枚举就做子集校验）
  if (!isStringArray(candidate.tools_allow)) {
    push('tools_allow', '必须是字符串数组')
  } else if (Array.isArray(env.availableTools)) {
    const unknown = candidate.tools_allow.filter((tool) => !env.availableTools.includes(tool))
    if (unknown.length > 0) push('tools_allow', `不在宿主枚举里：${unknown.join('、')}`)
  }

  // 13 open_questions
  if (!isStringArray(candidate.open_questions)) push('open_questions', '必须是字符串数组（允许为空数组）')

  if (problems.length > 0) {
    return fail(CODES.TASK_CONTRACT_INVALID, `任务书有 ${problems.length} 处不合约（任务书 §五）。`, { fields: problems })
  }

  return { ok: true, record: JSON.parse(JSON.stringify(candidate)) }
}
