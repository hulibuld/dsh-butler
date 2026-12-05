/**
 * 飞书 / Lark 出站适配器。
 *
 * 两个纯函数，不碰网络：buildPayload(文本, 目标) 与 normalizeResult(HTTP 响应)。
 *
 * ── 与另外四家最不一样的一处：正文是**字符串化的 JSON** ──────────────
 *
 * 飞书的 `content` 字段要求 `"{\"text\":\"...\"}"` 这种**字符串**，不是对象。
 * 这一点在入站侧已经踩过一次（normalize.js 的注释写着「content 是字符串化的 JSON，
 * 不是对象，直接当对象读会拿到 undefined」），出站是同一个坑的镜像：
 * 塞对象进去平台回 230001 invalid param，而错误文案里不会说「你该 JSON.stringify」。
 *
 * ── 成功判据 ─────────────────────────────────────────────────
 *
 * 看 `code === 0`。飞书失败时 HTTP 常见 200 + `{code: 99991663, msg: '...'}`，
 * 也有 400 + code 的情形 —— 两处的判据必须是同一个字段，否则「哪种失败算失败」
 * 会随 HTTP 状态变，同一类错误时好时坏。
 *
 * ── receive_id_type 必须和 receive_id 对得上 ─────────────────────
 *
 * 飞书要求显式声明 id 类型（open_id / chat_id / user_id …），
 * 声明的类型与实际给的 id 不匹配时回 230002；所以类型从 target.chatType 推，
 * 推不出来就拒 —— 猜一个类型等于把「发给谁」这件事交给运气。
 */

export const FEISHU_PLATFORM = 'feishu'
export const FEISHU_MAX_BYTES = 30000
export const FEISHU_HOST = 'open.feishu.cn'
export const FEISHU_PATH = '/open-apis/im/v1/messages'

const RETRYABLE_CODES = new Set([
  99991400, // 请求超时
  99991401, // 服务内部错误
  230020, // 触发限流
])

/**
 * 从 chatType 推 receive_id_type。
 * p2p → open_id（会话对端是一个人），group → chat_id（会话本身是一个群）。
 *
 * @param {object} target
 * @returns {{ ok: true, receiveIdType: string, receiveId: string } | { ok: false, code: string, message: string }}
 */
function destinationOf(target) {
  const chatType = typeof target.chatType === 'string' ? target.chatType.trim() : ''
  const to = typeof target.to === 'string' ? target.to.trim() : ''
  if (to === '') {
    return { ok: false, code: 'E_FEISHU_NO_TARGET', message: '飞书出站缺目标会话：target.to 为空' }
  }
  if (chatType === 'group') return { ok: true, receiveIdType: 'chat_id', receiveId: to }
  if (chatType === 'p2p') return { ok: true, receiveIdType: 'open_id', receiveId: to }
  return {
    ok: false,
    code: 'E_FEISHU_NO_CHAT_TYPE',
    message: `飞书出站认不出会话类型（chatType=${JSON.stringify(chatType)}）：不知道 receive_id 是 open_id 还是 chat_id，不猜`,
  }
}

/**
 * @param {string} text 已经按字节切好的**一片**
 * @param {{ chatType?: string, to?: string, credential?: object }} [target]
 * @returns {{ ok: true, maxBytes: number, request: object } | { ok: false, code: string, message: string }}
 */
export function buildPayload(text, target = {}) {
  const content = typeof text === 'string' ? text : String(text ?? '')
  if (content === '') {
    return { ok: false, code: 'E_FEISHU_EMPTY', message: '飞书不接受空正文' }
  }

  const credential = target.credential && typeof target.credential === 'object' ? target.credential : {}
  const token = typeof credential.tenantAccessToken === 'string' ? credential.tenantAccessToken.trim() : ''
  if (token === '') {
    return {
      ok: false,
      code: 'E_FEISHU_NO_TOKEN',
      message: '飞书出站缺凭据：im.feishu.tenantAccessToken 必须配（app_id/app_secret 换来的那个 token 不在本层换，本层不碰网络）',
    }
  }

  const destination = destinationOf(target)
  if (destination.ok !== true) return destination

  return {
    ok: true,
    maxBytes: FEISHU_MAX_BYTES,
    request: {
      // receive_id_type 走查询串，不是 body 字段 —— 放在 body 里会被忽略，
      // 表现为「永远按 open_id 解释」，即群 id 被当成用户 id，回 230002。
      url: `https://${FEISHU_HOST}${FEISHU_PATH}?receive_id_type=${destination.receiveIdType}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
      },
      body: {
        receive_id: destination.receiveId,
        msg_type: 'text',
        content: JSON.stringify({ text: content }),
      },
    },
  }
}

/**
 * @param {{ status?: number, body?: unknown }} response
 * @returns {{ ok: true, code: '0', message: string, messageId: string } | { ok: false, code: string, message: string, retryable: boolean }}
 */
export function normalizeResult(response = {}) {
  const status = Number.isFinite(response.status) ? response.status : 0
  const body = response.body

  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      code: 'E_FEISHU_BAD_BODY',
      message: `飞书回了非 JSON 响应（HTTP ${status}）：${String(body ?? '').slice(0, 160)}`,
      retryable: status === 0 || status === 429 || status >= 500,
    }
  }

  const code = body.code
  if (code === 0) {
    const messageId = body.data && typeof body.data === 'object' && typeof body.data.message_id === 'string'
      ? body.data.message_id
      : ''
    return { ok: true, code: '0', message: 'ok', messageId }
  }

  const retryable = RETRYABLE_CODES.has(code) || status === 429 || status >= 500
  return {
    ok: false,
    code: code === undefined || code === null ? 'E_FEISHU_NO_CODE' : String(code),
    message: typeof body.msg === 'string' && body.msg !== ''
      ? body.msg
      : `飞书返回 code=${String(code)}（HTTP ${status}）`,
    retryable,
  }
}
