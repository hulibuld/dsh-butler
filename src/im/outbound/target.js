/**
 * 出站的**分流**：一条入站信封，该不该回、回到哪儿去。
 *
 * ── 为什么这一段不和 decideTrigger 长在一个函数里 ──────────────────────
 *
 * `decideTrigger`（src/im/trigger.js）回答的是「**该不该让管家里动手**」，
 * 它的三个 drop 分支各有各的含义：白名单外（要落审计）、群里没 @（常态，不落审计）、
 * 认不出会话类型（不许当单聊）。那是**入站**的判断，改它会动到五道闸的形状，
 * 而五道闸的顺序被 docs/IM接入.md 与 suite-im-v2 钉死。
 *
 * 本文件回答另一个问题：「**回话要回到哪个会话去**」。同一个信封在这两个问题上的
 * 答案不一样，也不是一一对应 —— 比如「群里没 @」在入站是 drop（不该让管家动手），
 * 在出站是 ignore（**绝不能回**，否则等于对每条群消息都插一句嘴）。
 * 把这两件事分开写，是为了让「群里没 @ 也回了」这种错在代码结构上就无处可藏。
 *
 * ── 分流规则（三格）───────────────────────────────────────────────
 *
 *   chatType  mentionsBot  结论
 *   p2p       任意         respond → 回到 senderId（单聊本来就只有一条路，@ 与否无关；
 *                          群里 @ 人是社交动作，私聊里没有「@ 一下才该被回」这回事）
 *   group     true         respond → 回到 chatId
 *   group     false        **ignore**，reason 写明「群里没 @ 不接」
 *   ''        —            drop（认不出会话类型时宁可不说，也不猜成单聊）
 *
 * ── 为什么 ignore 与 drop 要分开 ──────────────────────────────────
 *
 *   ignore = 这一格我们**看见并决定不回**（群里没 @，正常现象）
 *   drop   = 这一格我们**没法判**（信封坏了 / 认不出会话类型）
 * 合成一个词之后，运营看审计会以为「群里没 @」与「信封坏了」是同一类问题，
 * 而前者一天几百次、后者是故障。这个区分与 trigger.js 里 audit:true/false 是同一个心思。
 */

import { TRIGGER_CODES, decideTrigger } from '../trigger.js'

/** 出站分流的结果码。 */
export const TARGET_CODES = Object.freeze({
  respond: 'respond',
  ignore: 'ignore',
  drop: 'drop',
})

/**
 * 「群里没 @ 不接」—— 这条文案被测试逐字断言（acceptance 要求写明）。
 * 放在常量里而不是两处各写一遍字符串，免得改一处漏另一处。
 */
export const REASON_GROUP_NOT_MENTIONED = '群里没 @ 不接：群消息必须 @ 机器人，私聊不需要'

/**
 * 判一条信封回不回、回到哪儿。
 *
 * @param {{
 *   envelope: object,
 *   member?: object|null,
 *   allowlist?: string[],
 * }} input
 * @returns {
 *   | { action: 'respond', code: 'respond', chatType: 'p2p'|'group', to: string, text: string, reason: string }
 *   | { action: 'ignore', code: string, chatType: string, to: '', text: string, reason: string }
 *   | { action: 'drop', code: string, chatType: string, to: '', text: string, reason: string }
 * }
 */
export function decideOutboundTarget(input = {}) {
  const envelope = input.envelope && typeof input.envelope === 'object' ? input.envelope : null
  const text = envelope && typeof envelope.text === 'string' ? envelope.text : ''
  const chatType = envelope && typeof envelope.chatType === 'string' ? envelope.chatType : ''

  const verdict = decideTrigger({
    envelope,
    member: input.member ?? null,
    allowlist: Array.isArray(input.allowlist) ? input.allowlist : [],
  })

  // 入站说「可以动」，出站才谈「回哪儿」。反过来（出站先算目标）会让
  // 白名单外的人也能拿到一个 to —— 那等于把「能不能理他」交给取 id 的代码去判。
  if (verdict.ok === true) {
    if (chatType === 'p2p') {
      const to = envelope && typeof envelope.senderId === 'string' ? envelope.senderId.trim() : ''
      if (to === '') {
        return {
          action: 'drop',
          code: 'drop-no-target',
          chatType,
          to: '',
          text: '',
          reason: '单聊回话缺 senderId：不知道该回到哪个会话，宁可不回',
        }
      }
      return { action: 'respond', code: TARGET_CODES.respond, chatType, to, text, reason: '单聊：直接回，不需要 @' }
    }
    if (chatType === 'group') {
      const to = envelope && typeof envelope.chatId === 'string' ? envelope.chatId.trim() : ''
      if (to === '') {
        return {
          action: 'drop',
          code: 'drop-no-target',
          chatType,
          to: '',
          text: '',
          reason: '群聊回话缺 chatId：不知道该回到哪个群，宁可不回',
        }
      }
      return { action: 'respond', code: TARGET_CODES.respond, chatType, to, text, reason: '群里 @ 了：回到这个群' }
    }
    // decideTrigger 已经把认不出的 chatType 挡在 respond 之外；走到这里说明两边口径漂了。
    return {
      action: 'drop',
      code: 'drop-unknown-chat',
      chatType,
      to: '',
      text: '',
      reason: `认不出会话类型（chatType=${JSON.stringify(chatType)}），不猜成单聊`,
    }
  }

  // 群里没 @：这是**正常现象**，不是故障。出站这边必须显式说「不回」，
  // 而不是靠「没人调 deliver」这种沉默来保证 —— 沉默不是规则，是运气。
  if (verdict.code === TRIGGER_CODES.dropNotAt) {
    return {
      action: 'ignore',
      code: 'ignore-not-mentioned',
      chatType,
      to: '',
      text: '',
      reason: REASON_GROUP_NOT_MENTIONED,
    }
  }

  return {
    action: 'drop',
    code: typeof verdict.code === 'string' ? verdict.code : 'drop-unknown',
    chatType,
    to: '',
    text: '',
    reason: typeof verdict.reason === 'string' ? verdict.reason : '入站判定不通过',
  }
}
