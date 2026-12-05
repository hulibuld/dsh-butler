/**
 * 触发规则 —— 什么情况下这条入站消息值得让管家里动手。
 *   1. 白名单外 → **静默丢弃**（不回话、不报错，但要落一条审计）
 *   2. 群聊里没 @ 机器人 → 静默丢弃（不落审计：这是常态，不是信号）
 *   3. 单聊 → 直接响应
 *   4. 群聊里 @ 了 → 响应，并且把正文里剩下的那部分当问题
 * （要看频率）。这两件事都只能从审计里看出来，界面上永远看不见——因为静默了。
 */

/** 判定结果码。给调用方与测试一个稳定的字符串，不用中文句子当判据。 */
export const TRIGGER_CODES = Object.freeze({
  respond: 'respond',
  dropNotAt: 'drop-not-at',
  dropNotAllowed: 'drop-not-allowed',
  dropBadEnvelope: 'drop-bad-envelope',
  dropUnknownChat: 'drop-unknown-chat',
})

/**
 * @typedef {{ ok: true, action: 'respond', text: string } | { ok: false, action: 'drop', code: string, reason: string, audit: boolean }} TriggerVerdict
 */

/**
 * 判一条信封该不该触发。
 * 入参里没有 `members` —— 身份反查在 identity.js，本函数只吃「已经认出来的人」。
 * 这样「谁是谁」与「该不该理他」不会长在一个函数里，各自可以单独测。
 * @param {{ envelope: object, member: object|null, allowlist: string[], botMentionRequired?: boolean }} input
 * @returns {TriggerVerdict}
 */
export function decideTrigger({ envelope, member, allowlist }) {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, action: 'drop', code: TRIGGER_CODES.dropBadEnvelope, reason: '没有信封', audit: false }
  }
  if (typeof envelope.messageId !== 'string' || envelope.messageId === '') {
    return { ok: false, action: 'drop', code: TRIGGER_CODES.dropBadEnvelope, reason: '没有 messageId', audit: false }
  }

  // ① 白名单。**排在 @ 判定之前**：白名单外的人在群里 @ 了机器人，
  // 也不该往下走一步 —— 否则「@ 一下就能进」就等于没有白名单。
  const list = Array.isArray(allowlist) ? allowlist.filter((item) => typeof item === 'string' && item !== '') : []
  const memberId = member && typeof member.id === 'string' ? member.id : ''
  if (memberId === '' || list.length === 0 || !list.includes(memberId)) {
    return {
      ok: false,
      action: 'drop',
      code: TRIGGER_CODES.dropNotAllowed,
      reason: memberId === ''
        ? '认不出是谁（不在组织里或账号没绑）'
        : (list.length === 0 ? '这条渠道没有白名单，默认谁都不理' : `成员 ${memberId} 不在白名单里`),
      audit: true,
    }
  }

  const chatType = typeof envelope.chatType === 'string' ? envelope.chatType : ''
  if (chatType === 'p2p') {
    return { ok: true, action: 'respond', text: typeof envelope.text === 'string' ? envelope.text : '' }
  }
  if (chatType === 'group') {
    if (envelope.mentionsBot !== true) {
      return {
        ok: false,
        action: 'drop',
        code: TRIGGER_CODES.dropNotAt,
        reason: '群里没 @ 机器人',
        // 常态，不落审计 —— 一个二十人的群一天几百条消息，全记下来只会把真信号淹掉。
        audit: false,
      }
    }
    return { ok: true, action: 'respond', text: typeof envelope.text === 'string' ? envelope.text : '' }
  }

  // chatType 认不出：**不当单聊处理**。默认成单聊等于「群里的每条消息都回」，
  // 那是最容易踩的隐私坑（把群聊当成一对一）。
  return {
    ok: false,
    action: 'drop',
    code: TRIGGER_CODES.dropUnknownChat,
    reason: `认不出会话类型（chatType=${JSON.stringify(chatType)}），不按单聊处理`,
    audit: false,
  }
}

/**
 * 把一次丢弃翻成审计条目。只在 verdict.audit === true 时调用。
 * @param {{ envelope: object, verdict: object, member: object|null, at?: string }} input
 * @returns {object}
 */
export function auditEntryOf({ envelope, verdict, member, at }) {
  const when = typeof at === 'string' && at !== '' ? at : new Date().toISOString()
  const platform = typeof envelope?.platform === 'string' ? envelope.platform : ''
  const sender = typeof envelope?.senderId === 'string' ? envelope.senderId : ''
  return {
    at: when,
    actor: member && typeof member.id === 'string' && member.id !== '' ? member.id : `im:${platform}:${sender}`,
    action: 'im.inbound',
    target: typeof envelope?.messageId === 'string' ? envelope.messageId : '',
    decision: 'dropped',
    gate: 'im-trigger',
    platform,
    code: typeof verdict?.code === 'string' ? verdict.code : '',
    reason: typeof verdict?.reason === 'string' ? verdict.reason : '',
  }
}
