/**
 * IM 入站的唯一处理链 —— 被动接收，零轮询。
 * 五道闸，顺序不可换：
 *   P0 验签 → P1 归一 → P2 去重 → P3 反查身份 → P4 触发规则
 * 两处易错：去重必须在身份之前（重投只付一次读盘代价）；重复投递必须回 200
 */

import { SIGN_WINDOW_MS, nonceOf, verifySignature } from './sign.js'
import { normalizeInbound } from './normalize.js'
import { checkEnvelope, resolveMember } from './identity.js'
import { auditEntryOf, decideTrigger } from './trigger.js'
import { createDedupe } from './dedupe.js'

export { createDedupe, DEFAULT_DEDUPE_LIMIT, DEFAULT_NONCE_LIMIT, DEDUPE_FILE_NAME, dedupePath } from './dedupe.js'
export { IM_PLATFORMS, checkTimestamp, headerOf, safeEqual, verifyDingTalk, verifyFeishu, verifySignature, verifyWeCom } from './sign.js'
// SIGN_WINDOW_MS 由上面的 import 引入并被 P2 的 nonce 窗口直接用，这里再导出一次。
export { SIGN_WINDOW_MS }
export { ENVELOPE_KEYS, normalizeDingTalk, normalizeFeishu, normalizeInbound, normalizeWeCom } from './normalize.js'
export { ACTIVE_STATUS, checkAllowlist, checkEnvelope, resolveMember } from './identity.js'
export { TRIGGER_CODES, auditEntryOf, decideTrigger } from './trigger.js'

/** 入站结果码。前端与测试都按它判，不按中文句子。 */
export const IM_INBOUND_CODES = Object.freeze({
  answered: 'im-answered',
  deduped: 'im-deduped',
  // 重放：同一个 nonce 在签名时间窗内又出现了一次。与 deduped 分开 ——
  // deduped 是"同一条消息又发了一遍"（正常，平台重投），
  // replayed 是"同一次请求被重放"（不正常，是攻击）。
  replayed: 'im-replayed',
  // nonce 表满：**不淘汰旧条目**（理由见 src/im/dedupe.js 文件头），拒绝新请求。
  nonceTableFull: 'im-nonce-table-full',
  dropped: 'im-dropped',
  badSignature: 'im-bad-signature',
  badPayload: 'im-bad-payload',
  noSecrets: 'im-no-secrets',
  handlerFailed: 'im-handler-failed',
})

/**
 * 从配置里取某个平台的密钥。取不到就是空串 —— 验签函数会据此拒掉，
 *   飞书 → encryptKey（事件订阅的 Encryption Key，不是 App Secret）
 *   钉钉 → appSecret
 *   企业微信 → token（不是 EncodingAESKey，后者是解密用的）
 * @param {object} secrets
 * @param {string} platform
 * @returns {string}
 */
export function secretOf(secrets, platform) {
  const box = secrets && typeof secrets === 'object' ? secrets : {}
  const key = platform === 'dingtalk' ? 'appSecret' : (platform === 'wecom' ? 'token' : 'encryptKey')
  const direct = typeof box[platform] === 'object' && box[platform] !== null ? box[platform][key] : box[key]
  return typeof direct === 'string' ? direct.trim() : ''
}

/**
 * 处理一条入站请求。
 * @param {object} request 请求快照
 * @param {string} request.platform 'feishu' | 'lark' | 'dingtalk' | 'wecom'
 * @param {object} [request.headers] 头（飞书用）
 * @param {object} [request.query] 查询串（企业微信用）
 * @param {object} [request.body] 已解析的 JSON（钉钉 / 企业微信用）
 * @param {string} [request.rawBody] 原始字节串（飞书签名要吃原文，不能吃重新序列化的结果）
 * @param {object} deps
 * @param {object} [deps.secrets] 各平台密钥
 * @param {object[]} [deps.members] 组织成员（带 imAccounts / roleId / status）
 * @param {string[]} [deps.allowlist] 允许说话的成员 id
 * @param {object} [deps.dedupe] createDedupe() 的产物；不给就每次新建一个（测试用）
 * @param {(input: {envelope: object, member: object, text: string}) => Promise<object>} [deps.onMessage] 真正干活的回调
 * @param {(entry: object) => void} [deps.audit] 落审计
 * @param {string} [deps.botOpenId] 飞书机器人的 open_id（判 @ 用）
 * @param {string} [deps.botName] 企业微信机器人名（判 @ 用）
 * @param {number} [deps.now] 毫秒；只给测试固定时钟
 * @returns {Promise<{ status: number, body: object }>}
 */
export async function handleInbound(request, deps = {}) {
  const platform = typeof request?.platform === 'string' ? request.platform.trim().toLowerCase() : ''
  const now = Number.isFinite(deps.now) ? deps.now : Date.now()
  const audit = typeof deps.audit === 'function' ? deps.audit : () => {}

  if (platform === '') {
    return { status: 400, body: { ok: false, code: IM_INBOUND_CODES.badPayload, message: '没有平台：入站请求必须来自 feishu / lark / dingtalk / wecom' } }
  }

  // ── P0 验签 ────────────────────────────────────────────────────────
  const secrets = deps.secrets && typeof deps.secrets === 'object' ? deps.secrets : {}
  const secret = secretOf(secrets, platform)
  if (secret === '') {
    // 没配密钥 = 这个渠道没接入。回 503 而不是 200：
    // 回 200 会让平台认为投递成功，用户以为接好了，实际一条都没进来。
    return {
      status: 503,
      body: { ok: false, code: IM_INBOUND_CODES.noSecrets, message: `渠道 ${platform} 还没配密钥，入站未启用（不跳过验签）` },
    }
  }

  const body = request?.body && typeof request.body === 'object' ? request.body : {}
  const query = request?.query && typeof request.query === 'object' ? request.query : {}

  let verified
  if (platform === 'dingtalk') {
    // 钉钉把 sign 与 timestamp 放在 body 里；用 body 里那几个字段验签，
    // 验不过就整包丢 —— 验签之前解析出来的其它字段一个都不参与身份判定。
    verified = verifySignature(platform, { params: body, appSecret: secret, now })
  } else if (platform === 'wecom') {
    verified = verifySignature(platform, { query, token: secret, encrypt: typeof body.encrypt === 'string' ? body.encrypt : '', now })
  } else {
    verified = verifySignature(platform, {
      headers: request?.headers,
      rawBody: typeof request?.rawBody === 'string' ? request.rawBody : JSON.stringify(body),
      encryptKey: secret,
      now,
    })
  }
  if (verified.ok !== true) {
    return { status: 400, body: { ok: false, code: IM_INBOUND_CODES.badSignature, message: verified.reason } }
  }

  // ── P1 归一 ────────────────────────────────────────────────────────
  const normalized = normalizeInbound(platform, body, { botOpenId: deps.botOpenId, botName: deps.botName })
  if (normalized.ok !== true) {
    return { status: 400, body: { ok: false, code: IM_INBOUND_CODES.badPayload, message: normalized.reason } }
  }
  const envelope = normalized.envelope
  const shape = checkEnvelope(envelope)
  if (shape.ok !== true) {
    return { status: 400, body: { ok: false, code: IM_INBOUND_CODES.badPayload, message: shape.reason } }
  }

  // ── P2 去重：二维组合判定 ──────────────────────────────────────────
  //
  // 判据不是"nonce 命中就拒"。平台原样重投（同 nonce、同 message_id）是
  // **正常行为**，判成攻击会丢消息；只有「旧 nonce + 新 message_id」才是重放。
  // 四格判定表见 src/im/dedupe.js 的 judgeInbound 注释。
  const dedupe = deps.dedupe || createDedupe()

  const nonce = nonceOf(platform, request)
  const judged = dedupe.judgeInbound({
    platform: envelope.platform,
    chatId: envelope.chatId,
    messageId: envelope.messageId,
    nonce,
    windowMs: SIGN_WINDOW_MS,
  })

  if (judged.action === 'deny') {
    // 400 而不是 200：这是"这个请求不该被接受"。回 200 会让攻击者看不出被拦。
    return {
      status: 400,
      body: {
        ok: false,
        code: judged.code === 'nonce-replay' ? IM_INBOUND_CODES.replayed : IM_INBOUND_CODES.nonceTableFull,
        message: judged.reason,
      },
    }
  }
  if (judged.action === 'dedupe') {
    // 200：平台重投时我们已处理过，让它别再投了。
    return { status: 200, body: { ok: true, code: IM_INBOUND_CODES.deduped, messageId: envelope.messageId, deduped: true } }
  }
  // nonce 为空（钉钉协议里没有）时，重放防护只靠 message_id 表 + 签名时间窗 ——
  // 这一点写在 docs/IM接入.md，不留给读者猜。

  // ── P3 身份反查（只有走到这里才算「传输层已经证明过来源」）───────────
  const resolved = resolveMember({
    members: deps.members,
    platform: envelope.platform,
    senderId: envelope.senderId,
    verified: true,
  })
  const member = resolved.ok === true ? resolved.member : null

  // ── P4 触发规则 ────────────────────────────────────────────────────
  const verdict = decideTrigger({ envelope, member, allowlist: deps.allowlist })
  if (verdict.ok !== true) {
    if (verdict.audit === true) {
      const entry = auditEntryOf({ envelope, verdict, member, at: new Date(now).toISOString() })
      try {
        audit(entry)
      } catch {
        // 审计写不进去不能把「丢弃」变成「放行」。
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        code: IM_INBOUND_CODES.dropped,
        messageId: envelope.messageId,
        dropCode: verdict.code,
        // 回应里带原因便于运维看日志；但**不回给平台发言人**——静默就是静默。
        reason: verdict.reason,
      },
    }
  }

  // ── 干活的回调 ─────────────────────────────────────────────────────
  if (typeof deps.onMessage !== 'function') {
    // 没有承接方：明确说「接上了但没人干」，不回 ok:true 假装处理过。
    return {
      status: 503,
      body: { ok: false, code: IM_INBOUND_CODES.noSecrets, message: '入站接上了但没有承接方（onMessage 未注入），这条消息没人处理' },
    }
  }

  try {
    const handled = await deps.onMessage({ envelope, member, text: verdict.text })
    return {
      status: 200,
      body: {
        ok: true,
        code: IM_INBOUND_CODES.answered,
        messageId: envelope.messageId,
        memberId: member && member.id ? member.id : '',
        result: handled && typeof handled === 'object' ? handled : { ok: true },
      },
    }
  } catch (error) {
    return {
      status: 500,
      body: {
        ok: false,
        code: IM_INBOUND_CODES.handlerFailed,
        messageId: envelope.messageId,
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}
