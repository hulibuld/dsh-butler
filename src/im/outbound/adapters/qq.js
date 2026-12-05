/**
 * QQ 出站适配器。
 *
 * 两个纯函数：buildPayload(文本, 目标) 与 normalizeResult(HTTP 响应)。
 *
 * ── 为什么这一家要同时认两套形状 ─────────────────────────────────
 *
 * QQ 的群/私聊发消息有两类实现，报文长得不一样，而它们都自称「QQ」：
 *
 *   ① 官方机器人 API（api.sgroup.qq.com/v2/...）
 *      成功：HTTP 200 + `{ id: '...', timestamp: ... }`，**body 里没有 code**
 *      失败：`{ code: 11244, message: '...' }`
 *
 *   ② OneBot 兼容层（各种 QQ 框架的 HTTP 上报口）
 *      成功：`{ status: 'ok', retcode: 0, data: { message_id: ... } }`
 *      失败：`{ status: 'failed', retcode: 100, data: null }`
 *
 * 判据必须按形状分支，不能「有 retcode 就看 retcode，否则 HTTP 200 就算成」——
 * 后者等于给 ① 的开了一条「只要 200 就绿」的路，而 11244（主动消息超出额度）
 * 正是回 200 的那种失败。
 *
 * ── 目标怎么进 URL ────────────────────────────────────────────
 *
 * `to` 是会话 id：群聊 `group_openid`、私聊 `user_openid`（官方 API 的叫法）。
 * chatType 决定走哪条路径 —— 这两条路径不同，塞错一条就是「发到不存在的会话」，
 * 平台回 404 而不是参数错误，排查时会被当成网络问题。
 */

export const QQ_PLATFORM = 'qq'
export const QQ_MAX_BYTES = 4000
export const QQ_HOST = 'api.sgroup.qq.com'

const RETRYABLE_CODES = new Set([
  11253, // 接口调用超过限制
  500, // 服务内部错误
])

/**
 * @param {object} target
 * @returns {{ ok: true, path: string, kind: 'group'|'c2c' } | { ok: false, code: string, message: string }}
 */
function routeOf(target) {
  const chatType = typeof target.chatType === 'string' ? target.chatType.trim() : ''
  const to = typeof target.to === 'string' ? target.to.trim() : ''
  if (to === '') {
    return { ok: false, code: 'E_QQ_NO_TARGET', message: 'QQ 出站缺目标会话：target.to 为空（群 openid 或用户 openid）' }
  }
  if (chatType === 'group') return { ok: true, path: `/v2/groups/${encodeURIComponent(to)}/messages`, kind: 'group' }
  if (chatType === 'p2p') return { ok: true, path: `/v2/users/${encodeURIComponent(to)}/messages`, kind: 'c2c' }
  return {
    ok: false,
    code: 'E_QQ_NO_CHAT_TYPE',
    message: `QQ 出站认不出会话类型（chatType=${JSON.stringify(chatType)}）：群走 /v2/groups、私聊走 /v2/users，不猜`,
  }
}

/**
 * @param {string} text 已经按字节切好的**一片**
 * @param {{ chatType?: string, to?: string, credential?: object, msgId?: string, msgSeq?: number }} [target]
 * @returns {{ ok: true, maxBytes: number, request: object } | { ok: false, code: string, message: string }}
 */
export function buildPayload(text, target = {}) {
  const content = typeof text === 'string' ? text : String(text ?? '')
  if (content === '') {
    return { ok: false, code: 'E_QQ_EMPTY', message: 'QQ 不接受空正文' }
  }

  const credential = target.credential && typeof target.credential === 'object' ? target.credential : {}
  const token = typeof credential.accessToken === 'string' ? credential.accessToken.trim() : ''
  if (token === '') {
    return {
      ok: false,
      code: 'E_QQ_NO_TOKEN',
      message: 'QQ 出站缺凭据：im.qq.accessToken 必须配（官方机器人 API 的 AppAccessToken）',
    }
  }

  const route = routeOf(target)
  if (route.ok !== true) return route

  const body = { content, msg_type: 0 }
  // msg_id 是「回哪条消息」的被动回复凭据，msg_seq 是同一 msg_id 下多片的序号。
  // 官方 API 的被动回复窗口有限，超窗就变成主动消息（有额度限制）——
  // 这两个字段由调用方给，本层不猜、不自己编号。
  if (typeof target.msgId === 'string' && target.msgId !== '') body.msg_id = target.msgId
  if (Number.isFinite(target.msgSeq)) body.msg_seq = Math.trunc(target.msgSeq)

  return {
    ok: true,
    maxBytes: QQ_MAX_BYTES,
    request: {
      url: `https://${QQ_HOST}${route.path}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `QQBot ${token}`,
      },
      body,
    },
  }
}

/**
 * 判一次响应。两套形状按**有没有 retcode** 分支，不按 HTTP 状态兜底。
 *
 * @param {{ status?: number, body?: unknown }} response
 * @returns {{ ok: true, code: '0', message: string, messageId: string } | { ok: false, code: string, message: string, retryable: boolean }}
 */
export function normalizeResult(response = {}) {
  const status = Number.isFinite(response.status) ? response.status : 0
  const body = response.body

  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      code: 'E_QQ_BAD_BODY',
      message: `QQ 回了非 JSON 响应（HTTP ${status}）：${String(body ?? '').slice(0, 160)}`,
      retryable: status === 0 || status === 429 || status >= 500,
    }
  }

  // ① OneBot 形状：retcode 是唯一判据，status 只是它的可读副本。
  if (body.retcode !== undefined && body.retcode !== null) {
    if (body.retcode === 0) {
      const data = body.data && typeof body.data === 'object' ? body.data : {}
      return {
        ok: true,
        code: '0',
        message: 'ok',
        messageId: data.message_id === undefined || data.message_id === null ? '' : String(data.message_id),
      }
    }
    return {
      ok: false,
      code: String(body.retcode),
      message: typeof body.message === 'string' && body.message !== ''
        ? body.message
        : (typeof body.wording === 'string' && body.wording !== '' ? body.wording : `QQ 返回 retcode=${String(body.retcode)}（HTTP ${status}）`),
      retryable: status === 429 || status >= 500,
    }
  }

  // ② 官方 API 形状：成功没有 code，失败才有。
  if (body.code !== undefined && body.code !== null && body.code !== 0) {
    return {
      ok: false,
      code: String(body.code),
      message: typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `QQ 返回 code=${String(body.code)}（HTTP ${status}）`,
      retryable: RETRYABLE_CODES.has(body.code) || status === 429 || status >= 500,
    }
  }

  // 到这里既没有 retcode 也没有非零 code：只有 2xx **且** body 里有 id 才算发出去。
  // 缺 id 的 200 是「平台收到了但没建消息」，记成功会让日志骗人。
  if (status >= 200 && status < 300 && typeof body.id === 'string' && body.id !== '') {
    return { ok: true, code: '0', message: 'ok', messageId: body.id }
  }

  return {
    ok: false,
    code: 'E_QQ_UNCONFIRMED',
    message: `QQ 回了 HTTP ${status} 但没有 retcode、没有 message id：不能判定已发出`,
    retryable: status === 0 || status === 429 || status >= 500,
  }
}
