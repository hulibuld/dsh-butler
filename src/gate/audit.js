/**
 * 门禁审计 —— 规则表拦下或转人工时，落一条可回查的记录。
 *
 * 三条约束决定了这个文件长这样：
 *
 *   ① **每条记录必须能指回「是哪条规则拦的」**（`rule` 字段）。
 *      没有它，运维看到十次 deny 也不知道该改哪一条 —— 那这份审计只证明了
 *      「有事发生」，没有证明「谁干的」。
 *
 *   ② **参数摘要必须脱敏**。审计文件落在 `$DSH_HOME/butler/audit/` 下，
 *      它和工单同级、会被界面的审计页读出来给人看。一次 `bash -c 'curl -H
 *      "Authorization: Bearer sk-xxxx"'` 的完整命令行原样进审计，等于把凭据
 *      从内存搬到了另一个更长久的介质上，还顺手展示在 UI 里。
 *
 *   ③ **摘要必须有长度上限**。一条 base64 贴进去的命令行可以上兆；
 *      审计是 append-only 的 jsonl，每次都被整行读出 —— 一条超长记录会让
 *      审计页在那一天永远打不开。
 *
 * 脱敏与截断的顺序不能反：先脱敏再截断。反过来的话，截断可能把一个
 * `token=abc...` 切在中间，让脱敏规则匹配不上，残缺的凭据照样进盘。
 */

/** 参数摘要的上限（字符数）。 */
export const AUDIT_SUMMARY_MAX = 200

/**
 * 疑似凭据的键名。命中就把**值**换成 `***`。
 *
 * 为什么按键名而不按值猜：值没有形状。`sk-` 前缀只是 OpenAI 一家的约定，
 * 而这里的调用会带任何 token。键名是唯一稳定的信号 —— 运维写 `password=` 时
 * 他的意图就是「这是密码」。
 */
export const SECRET_KEY_PATTERN = /token|password|passwd|secret|apikey|api[_-]?key|credential|authorization|bearer|cookie|session[_-]?id/i

/** 值里的内联凭据写法：`password=xxx`、`token: xxx`、`"token":"xxx"`（JSON）。 */
const INLINE_SECRET = /((?:token|password|passwd|secret|apikey|api[_-]?key|credential|authorization|cookie|session[_-]?id)["']?\s*[=:]\s*)(["']?)([^\s"'&,;}]+)\2/gi
/** `Authorization: Bearer xxx` 里的 scheme 后面的那一串。 */
const BEARER_SECRET = /(\bbearer\s+)([A-Za-z0-9._~+/-]{8,}=*)/gi
/** `--password xxx` / `--token xxx` 这种「下一个词就是值」的写法。 */
const FLAG_SECRET = /(--?(?:token|password|passwd|secret|api-?key|apikey)\s+)([^\s]+)/gi

/** 替换用的占位。选 `***` 是因为它不含任何能被子串匹配再吃掉一次的字符。 */
export const REDACTED = '***'

/**
 * 把一段文本里的疑似凭据替换成 `***`。
 *
 * 三条模式的顺序有理由：先 `--flag value`（最具体），再 `Bearer xxx`（认 scheme），
 * 最后 `key=value`（最泛）。反过来的话 `key=` 那条会先把 `--token sk-xxx`
 * 的 `token sk-xxx` 这一段吃掉一部分，留下半个凭据尾巴。
 *
 * @param {string} text
 * @returns {string}
 */
export function redact(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return ''
  return raw
    .replace(FLAG_SECRET, `$1${REDACTED}`)
    .replace(BEARER_SECRET, `$1${REDACTED}`)
    .replace(INLINE_SECRET, `$1$2${REDACTED}$2`)
}

/** 截断标记。它的长度算进上限 —— 「200 字以内」说的是整段摘要，不是正文部分。 */
export const TRUNCATED_MARK = '…（已截断）'

/**
 * 从参数里摘出一段摘要：摊平 → 脱敏 → 截断。
 *
 * 截断在脱敏**之后**，且上限含标记本身。两条都不是排版问题：
 *   · 反序的话，截断可能把 `token=abcdef...` 切在中间，脱敏规则匹配不上，
 *     半截凭据照样进盘；
 *   · 上限不含标记的话，`summarize(x, 200)` 会返回 206 个字符，
 *     调用方按 200 去切另一处时两边对不齐。
 *
 * @param {unknown} args
 * @param {number} [max]
 * @returns {string}
 */
export function summarize(args, max = AUDIT_SUMMARY_MAX) {
  const limit = Number.isInteger(max) && max > 0 ? max : AUDIT_SUMMARY_MAX
  let text = ''
  if (typeof args === 'string') text = args
  else if (args === null || args === undefined) text = ''
  else {
    try {
      text = JSON.stringify(args)
    } catch {
      text = String(args)
    }
  }
  const redacted = redact(text)
  if (redacted.length <= limit) return redacted
  if (limit <= TRUNCATED_MARK.length) return redacted.slice(0, limit)
  return `${redacted.slice(0, limit - TRUNCATED_MARK.length)}${TRUNCATED_MARK}`
}

/**
 * 造一条审计记录（**纯函数，不落盘**）。
 *
 * 为什么分开：落盘要走 `core/audit.js` 的 `recordAudit`（它负责 emitChanged 与
 * 目录建立），而「记录里该有什么字段」是纯的、可单测的。混在一起的话，
 * 测字段就得先造目录。
 *
 * `layer` 这个键刻意**不出现**。`adjudicate-gate.js:338` 拼的是
 * `layer=${decision.layer}`，而规则表的结论没有 `decision` 对象 ——
 * 照抄那行会写出 `layer=undefined`，这是最难查的一类审计：日志看着有内容，
 * 但那一段是无意义的。规则表这条路径把来源写成 `rule=<ruleId>`，并且
 * 断言里明确禁止 `layer=undefined` 出现。
 *
 * @param {{
 *   action: 'allow'|'ask'|'deny',
 *   ruleId?: string,
 *   tool?: string,
 *   args?: unknown,
 *   reason?: string,
 *   at?: string,
 *   actor?: string,
 * }} input
 * @returns {object}
 */
export function buildAuditEntry(input = {}) {
  const action = input.action === 'allow' || input.action === 'ask' || input.action === 'deny' ? input.action : 'ask'
  const ruleId = typeof input.ruleId === 'string' && input.ruleId.trim() !== '' ? input.ruleId.trim() : '<unnamed>'
  const tool = typeof input.tool === 'string' ? input.tool.trim() : ''
  const entry = {
    actor: typeof input.actor === 'string' && input.actor.trim() !== '' ? input.actor.trim() : 'gate',
    action: 'tool.gate',
    target: tool,
    decision: action === 'deny' ? 'denied' : (action === 'ask' ? 'asked' : 'allowed'),
    gate: 'gate-rules',
    // 这一行就是「来源」，不要改键名：界面审计页按 gate/rule 两列并排显示。
    rule: ruleId,
    ruleAction: action,
    summary: summarize(input.args),
  }
  if (typeof input.reason === 'string' && input.reason.trim() !== '') entry.reason = input.reason.trim()
  if (typeof input.at === 'string' && input.at !== '') entry.at = input.at
  return entry
}
