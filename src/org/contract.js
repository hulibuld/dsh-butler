/**
 * 权限闸门的**字段契约** —— 给 HTTP 层与客户端照抄的那一页。
 * 两处必须一起看：
 *   1. 请求侧只认一个字段名：`confirmed`（布尔 true）。不收 `confirm`、`ok`、
 *   2. `ask` 的拒绝必须**可区分**于「出错」：码是 `E_IRREVERSIBLE_NEEDS_CONFIRM`，
 *   3. `deny` 落 403，不是 400 也不是 500。400 的意思是「你给的东西不对」，
 *      用户会去改参数；而 deny 是「你不许」，改参数没用，得换人或提档。
 */

/**
 * HTTP 状态码 → 语义。四档，不许合并。
 * 这张表是 t8 实现 `writeFailure` 时的唯一依据。合并任意两行，
 * 都会让用户看到一句错误的话——而错误的话会让他做错误的动作。
 */
export const HTTP_SEMANTICS = Object.freeze({
  400: { code: 'bridge-bad-request', meaning: '请求写错', userSees: '你给的东西不对（参数 / 字段名 / 取值）', action: '改请求再发' },
  403: { code: 'forbidden', meaning: '身份明确、判定为拒', userSees: '你不许做这件事', action: '换人，或让有权限的人来做' },
  409: { code: 'E_IRREVERSIBLE_NEEDS_CONFIRM', meaning: '可以，但先确认一次', userSees: '这一步要你点一下确认', action: '带上 confirmed: true 重发' },
  500: { code: 'bridge-failed', meaning: '服务器自身出错', userSees: '出错了，请报障', action: '报障；不要重复点' },
})

/**
 * 闸门字段契约。
 * `requestField` 是请求侧唯一认的字段名；`responseFields` 是拒绝时回包里
 * **必须**带的三项，让客户端能自己判断该弹确认框还是该弹「你不许」。
 */
export const GATE_CONTRACT = Object.freeze({
  /** 请求侧：确认字段 */
  requestField: Object.freeze({
    name: 'confirmed',
    type: 'boolean',
    /** 只有严格等于 true 才算确认过；'true' 字符串、1、'yes' 一律不算。 */
    acceptOnly: 'true',
    why: "布尔 true 是唯一无歧义的写法。收 'true' 字符串会让 'false' 字符串也变成真值，"
      + '这是前端最常见的坑，而权限面上踩这个坑等于免确认。',
  }),

  /** 拒绝时回包里必须有的三项 */
  responseFields: Object.freeze([
    { name: 'decision', values: ['deny', 'ask'], why: '客户端据此二选一：弹确认框（ask）还是弹「你不许」（deny）' },
    { name: 'action', type: 'string', why: '哪个动作被拦，便于界面把提示写在对应按钮上' },
    { name: 'mode', type: 'string', why: '当前档位，让人知道「为什么这次要确认」而不是「为什么老出错」' },
  ]),

  /** 哪些动作在 ask 时是「可补确认」的，哪些补了也没用（deny 无出口） */
  askIsSatisfiable: true,
})

/**
 * 诊断一条拒绝是否「可满足」。
 * 这条断言存在的理由：一个 ask 如果不能被打败，它就不是 ask，是 deny 的伪装。
 * C35 就是这种伪装——四个按钮全灭且无法补字段。
 * @param {{code?: string, decision?: string, action?: string, mode?: string}} failure
 * @returns {{ satisfiable: boolean, reason: string }}
 */
export function isSatisfiable(failure) {
  if (!failure || typeof failure !== 'object') {
    return { satisfiable: false, reason: '没有拒绝体，无法判断' }
  }
  if (failure.decision === 'deny') {
    return { satisfiable: false, reason: 'deny 是终态：补任何字段都没用，这是设计意图' }
  }
  if (failure.decision !== 'ask') {
    return { satisfiable: false, reason: `拒绝体没带 decision（收到 ${String(failure.decision)}），客户端不知道该弹什么` }
  }
  if (failure.code !== HTTP_SEMANTICS[409].code) {
    return { satisfiable: false, reason: `ask 的码应为 ${HTTP_SEMANTICS[409].code}，收到 ${String(failure.code)}；落 500 会让用户去报障而不是再点一次` }
  }
  if (typeof failure.action !== 'string' || failure.action === '') {
    return { satisfiable: false, reason: '没带 action，界面不知道该把确认框绑在哪个按钮上' }
  }
  return { satisfiable: true, reason: `带 confirmed: true 重发即可通过（当前档位 ${String(failure.mode)}）` }
}

/**
 * 检查一份拒绝体是否符合契约。给 t8 的实现在返回前自查用。
 * @param {object} failure writeFailure 要发出去的那个对象
 * @returns {{ ok: true } | { ok: false, problems: string[] }}
 */
export function checkGateFailure(failure) {
  if (!failure || typeof failure !== 'object') return { ok: false, problems: ['拒绝体不是对象'] }
  if (failure.ok !== false) return { ok: false, problems: ["拒绝体必须带 ok: false（信封口径）"] }

  const problems = []
  for (const field of GATE_CONTRACT.responseFields) {
    const value = failure[field.name]
    if (value === undefined || value === null || value === '') {
      problems.push(`缺 ${field.name}：${field.why}`)
      continue
    }
    if (field.values && !field.values.includes(value)) {
      problems.push(`${field.name} 只能是 ${field.values.join(' / ')}，收到 ${String(value)}`)
    }
  }
  if (failure.decision === 'ask' && failure.code !== HTTP_SEMANTICS[409].code) {
    problems.push(`ask 必须用 ${HTTP_SEMANTICS[409].code}，否则 HTTP 层会落 500`)
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems }
}

/**
 * 构造一份符合契约的拒绝体。服务层用它，而不是各处手拼对象——
 * 手拼必然漏字段，漏了就是 C35 那种「按钮全灭且无法补」。
 * @param {{decision: 'deny'|'ask', action: string, mode: string, message: string}} spec
 * @returns {object}
 */
export function gateFailure({ decision, action, mode, message }) {
  const status = decision === 'deny' ? 403 : 409
  const semantics = HTTP_SEMANTICS[status]
  return {
    ok: false,
    code: semantics.code,
    message,
    decision,
    action,
    mode,
    httpStatus: status,
    nextStep: {
      install: '（无需安装）',
      where: decision === 'deny'
        ? '这个动作对你这个岗位 / 档位不开放：换人做，或由有权限的人调档'
        : `带上 ${GATE_CONTRACT.requestField.name}: true 重发这一次`,
      back: semantics.action,
    },
  }
}
