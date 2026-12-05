/** 三家入站报文 → 一个统一信封。 messageId    平台给的消息 id；去重的唯一依据。空串 = 没有可去重的 id（下游必须拒） */

/** 信封的键。测试与下游都按它对齐。 */
export const ENVELOPE_KEYS = Object.freeze([
  'platform',
  'messageId',
  'chatId',
  'chatType',
  'senderId',
  'senderName',
  'text',
  'mentionsBot',
  'at',
])

/**
 * @param {object} spec
 * @returns {object}
 */
function envelopeOf(spec) {
  return {
    platform: spec.platform,
    messageId: spec.messageId,
    chatId: spec.chatId,
    chatType: spec.chatType,
    senderId: spec.senderId,
    senderName: spec.senderName,
    text: spec.text,
    mentionsBot: spec.mentionsBot === true,
    at: spec.at,
  }
}

/**
 * 从一个可能嵌套很深的对象里按路径取字符串。取不到就是空串，不抛。
 * @param {unknown} source
 * @param {string[]} path
 * @returns {string}
 */
function pick(source, path) {
  let cursor = source
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return ''
    cursor = cursor[key]
  }
  if (typeof cursor === 'string') return cursor.trim()
  if (typeof cursor === 'number' && Number.isFinite(cursor)) return String(cursor)
  return ''
}

/**
 * 飞书 / Lark 的 event 回调。
 *                  content: '{"text":"@_user_1 你好"}', mentions: [{ key, name, id: { open_id } }] } } }
 * 两处必须按原文处理，不能"顺手美化"：
 *   1. `content` 是**字符串化的 JSON**，不是对象。直接当对象读会拿到 undefined。
 *   2. 正文里 @ 人是以 `@_user_1` 这种占位符出现的，真实名字在 mentions[].name。
 * @param {object} payload
 * @param {{ botOpenId?: string, now?: string }} [options]
 * @returns {{ ok: true, envelope: object } | { ok: false, reason: string }}
 */
export function normalizeFeishu(payload, options = {}) {
  const event = payload && typeof payload === 'object' ? payload.event : undefined
  if (!event || typeof event !== 'object') {
    return { ok: false, reason: '飞书回调里没有 event 对象（可能是 URL 校验请求，或不是事件订阅 v2）' }
  }
  const message = event.message && typeof event.message === 'object' ? event.message : {}
  const sender = event.sender && typeof event.sender === 'object' ? event.sender : {}

  const messageId = pick(message, ['message_id']) || pick(payload, ['header', 'event_id'])
  if (messageId === '') return { ok: false, reason: '飞书回调里没有 message_id（也没有 header.event_id），无法去重' }

  const chatTypeRaw = pick(message, ['chat_type'])
  const chatType = chatTypeRaw === 'p2p' ? 'p2p' : (chatTypeRaw === 'group' ? 'group' : '')

  // 机器人自己的 open_id：mentions 里出现它就算 @ 了。没配就只能靠占位符前缀判。
  const botOpenId = typeof options.botOpenId === 'string' ? options.botOpenId.trim() : ''
  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  const mentionsBot = mentions.some((item) => {
    const openId = pick(item, ['id', 'open_id'])
    if (botOpenId !== '') return openId === botOpenId
    return pick(item, ['name']).includes('机器人') || pick(item, ['key']) === '@_all'
  })

  let text = ''
  const content = message.content
  if (typeof content === 'string' && content !== '') {
    try {
      const parsed = JSON.parse(content)
      text = typeof parsed?.text === 'string' ? parsed.text : ''
    } catch {
      // content 不是 JSON：按原文当正文，不丢消息。截断由下游按长度处理。
      text = content
    }
  } else if (content && typeof content === 'object' && typeof content.text === 'string') {
    text = content.text
  }

  // 把 @_user_1 这类占位符换成真实名字；换不掉的（mentions 里没有对应 key）原样留着，
  // 但把开头的 @ 前缀去掉——它只表示"叫了某人"，不是正文的一部分。
  const byKey = new Map()
  for (const item of mentions) {
    const key = pick(item, ['key'])
    const name = pick(item, ['name'])
    if (key !== '' && name !== '') byKey.set(key, name)
  }
  for (const [key, name] of byKey) text = text.split(key).join('@' + name)
  text = text.trim()

  return {
    ok: true,
    envelope: envelopeOf({
      platform: 'feishu',
      messageId,
      chatId: pick(message, ['chat_id']),
      chatType,
      senderId: pick(sender, ['sender_id', 'open_id']) || pick(sender, ['sender_id', 'user_id']),
      senderName: pick(sender, ['sender_id', 'user_id']) || pick(sender, ['sender_id', 'open_id']),
      text,
      mentionsBot,
      at: typeof options.now === 'string' ? options.now : new Date().toISOString(),
    }),
  }
}

/**
 * 钉钉的机器人回调。
 * @param {object} payload
 * @param {{ now?: string }} [options]
 * @returns {{ ok: true, envelope: object } | { ok: false, reason: string }}
 */
export function normalizeDingTalk(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: '钉钉回调不是对象' }

  const messageId = pick(payload, ['msgId'])
  if (messageId === '') return { ok: false, reason: '钉钉回调里没有 msgId，无法去重' }

  const kind = pick(payload, ['conversationType'])
  const chatType = kind === '1' ? 'p2p' : (kind === '2' ? 'group' : '')

  const atUsers = Array.isArray(payload.atUsers) ? payload.atUsers : []
  // 两个信号取或：isInAtList 是钉钉自己算的（更准），atUsers 是名单（更细）。
  // 只信 isInAtList 会在某些卡片消息上拿到 undefined；只信 atUsers 会把 @所有人 漏掉。
  const mentionsBot = payload.isInAtList === true || atUsers.length > 0

  const text = pick(payload, ['text', 'content'])

  return {
    ok: true,
    envelope: envelopeOf({
      platform: 'dingtalk',
      messageId,
      chatId: pick(payload, ['conversationId']),
      chatType,
      senderId: pick(payload, ['senderStaffId']) || pick(payload, ['senderId']),
      senderName: pick(payload, ['senderNick']),
      text,
      mentionsBot,
      at: typeof options.now === 'string' ? options.now : new Date().toISOString(),
    }),
  }
}

/**
 * 企业微信的明文报文（已经解过密的那一层）。
 * @param {object} payload
 * @param {{ now?: string }} [options]
 * @returns {{ ok: true, envelope: object } | { ok: false, reason: string, needsDecrypt?: boolean }}
 */
export function normalizeWeCom(payload, options = {}) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: '企业微信报文不是对象' }
  if (typeof payload.encrypt === 'string' && payload.FromUserName === undefined) {
    return {
      ok: false,
      needsDecrypt: true,
      reason: '企业微信的 body 是密文（encrypt 字段）：签名已经验过，但解密要在本层之外做，明文没给到',
    }
  }

  const messageId = pick(payload, ['MsgId'])
  if (messageId === '') return { ok: false, reason: '企业微信报文里没有 MsgId，无法去重' }

  const msgType = pick(payload, ['MsgType']).toLowerCase()
  if (msgType !== '' && msgType !== 'text') {
    return { ok: false, reason: `企业微信只处理 text 消息，收到的是「${msgType}」` }
  }

  const chatId = pick(payload, ['ChatId'])
  const text = pick(payload, ['Content'])
  // @ 的判定：企业微信@人是在正文里以 "@机器人名" 出现，没有结构化的 mentions 列表。
  // 因此这里以「配置了机器人名且正文里出现」为准；没配机器人名就返回 false ——
  // 宁可群里不响应（人去私聊），也不要对每条群消息都响应一次。
  const botName = typeof options.botName === 'string' ? options.botName.trim() : ''
  const mentionsBot = botName !== '' && text.includes('@' + botName)

  return {
    ok: true,
    envelope: envelopeOf({
      platform: 'wecom',
      messageId,
      chatId,
      chatType: chatId === '' ? 'p2p' : 'group',
      senderId: pick(payload, ['FromUserName']),
      senderName: pick(payload, ['FromUserName']),
      text: mentionsBot && botName !== '' ? text.split('@' + botName).join('').trim() : text,
      mentionsBot,
      at: typeof options.now === 'string' ? options.now : new Date().toISOString(),
    }),
  }
}

/**
 * 按平台分派归一。
 * @param {string} platform
 * @param {object} payload
 * @param {object} [options]
 * @returns {{ ok: true, envelope: object } | { ok: false, reason: string }}
 */
export function normalizeInbound(platform, payload, options = {}) {
  if (platform === 'feishu' || platform === 'lark') return normalizeFeishu(payload, options)
  if (platform === 'dingtalk') return normalizeDingTalk(payload, options)
  if (platform === 'wecom') return normalizeWeCom(payload, options)
  return { ok: false, reason: `没有这个平台的归一器：${String(platform)}` }
}
