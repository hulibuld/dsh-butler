/**
 * 个人微信出站适配器。
 *
 * 两个纯函数：buildPayload(文本, 目标) 与 normalizeResult(HTTP 响应)。
 *
 * ── 这一家的形状与另外四家不同在哪里 ────────────────────────────
 *
 * 个人微信**没有官方出站 API**。飞书/钉钉/企微/QQ 都有厂商给的固定主机与路径，
 * 而个人微信只能走一个**自备的本机或内网网关**（各家协议框架都会起一个 HTTP 口）。
 * 所以本适配器的凭据不是「厂商的 token」，而是：
 *
 *   im.weixin.endpoint   网关的完整地址（必须显式给，没有默认值）
 *   im.weixin.token      网关要求的鉴权头（可空 = 网关不要鉴权）
 *
 * 后果有两条，都写在这里而不是留给读代码的人猜：
 *   1. **没有默认 endpoint**。空着就返回失败，不会回落到任何第三方公网服务 ——
 *      「默认帮你发到某个云」是这一类适配器最容易出的隐私事故。
 *   2. **判据按网关的两套常见形状分支**（`{code:0}` 与 `{status:'ok',retcode:0}`），
 *      与 QQ 一样不按 HTTP 200 兜底：网关把「发送失败」写进 body 是常态。
 *
 * ── 为什么 http:// 在这里是允许的 ─────────────────────────────
 *
 * 企业微信只认 https 是因为它的 webhook 在公网。这一家的网关通常在 127.0.0.1
 * 或内网机房的 3000 端口上，强制 https 会让绝大多数实际部署发不出去。
 * 折中是：http 只在主机是本机/内网时允许，公网主机必须 https —— 免得
 * 「聊天内容明文过公网」变成一次默认配置。
 */

export const WEIXIN_PLATFORM = 'weixin'
export const WEIXIN_MAX_BYTES = 2048
export const WEIXIN_DEFAULT_PATH = '/message/send'

/**
 * 主机是否属于本机 / 私有网段。这类地址上允许明文 http。
 * @param {string} hostname
 * @returns {boolean}
 */
function isLocalHost(hostname) {
  const host = typeof hostname === 'string' ? hostname.trim().toLowerCase() : ''
  if (host === '') return false
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true
  if (host === '0.0.0.0') return true
  if (/^127\./.test(host)) return true
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  return false
}

/**
 * @param {object} target
 * @returns {{ ok: true, url: string, token: string } | { ok: false, code: string, message: string }}
 */
function endpointOf(target) {
  const credential = target.credential && typeof target.credential === 'object' ? target.credential : {}
  const raw = typeof credential.endpoint === 'string' ? credential.endpoint.trim() : ''
  const token = typeof credential.token === 'string' ? credential.token.trim() : ''

  if (raw === '') {
    return {
      ok: false,
      code: 'E_WEIXIN_NO_ENDPOINT',
      message: '个人微信出站缺网关地址：im.weixin.endpoint 必须显式配（个人微信没有官方 API，本层不会回落到任何公网服务）',
    }
  }

  let url
  try {
    url = new URL(raw)
  } catch {
    return { ok: false, code: 'E_WEIXIN_BAD_ENDPOINT', message: `个人微信网关地址不是合法 URL：${raw}` }
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, code: 'E_WEIXIN_BAD_ENDPOINT', message: `个人微信网关只接受 http/https，收到 ${url.protocol}` }
  }
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {
    return {
      ok: false,
      code: 'E_WEIXIN_PLAINTEXT',
      message: `个人微信网关在公网主机 ${url.hostname} 上必须用 https：明文过公网等于把聊天内容裸奔`,
    }
  }
  if (url.pathname === '' || url.pathname === '/') url.pathname = WEIXIN_DEFAULT_PATH

  return { ok: true, url: url.toString(), token }
}

/**
 * @param {string} text 已经按字节切好的**一片**
 * @param {{ chatType?: string, to?: string, credential?: object }} [target]
 * @returns {{ ok: true, maxBytes: number, request: object } | { ok: false, code: string, message: string }}
 */
export function buildPayload(text, target = {}) {
  const content = typeof text === 'string' ? text : String(text ?? '')
  if (content === '') {
    return { ok: false, code: 'E_WEIXIN_EMPTY', message: '个人微信不接受空正文' }
  }

  const to = typeof target.to === 'string' ? target.to.trim() : ''
  if (to === '') {
    return { ok: false, code: 'E_WEIXIN_NO_TARGET', message: '个人微信出站缺目标：target.to 为空（好友 wxid 或群 id）' }
  }

  const chatType = typeof target.chatType === 'string' ? target.chatType.trim() : ''
  // 与另外四家不同：这里 chatType 只影响网关怎么解释 `to`，不影响 URL。
  // 认不出时不拒 —— 网关自己会按 id 前缀判（@chatroom 结尾就是群）；
  // 但要把 isGroup 显式写 false 之外的值留给网关，不要伪造一个 "私聊"。
  const isGroup = chatType === 'group' ? true : (chatType === 'p2p' ? false : null)

  const endpoint = endpointOf(target)
  if (endpoint.ok !== true) return endpoint

  const headers = { 'content-type': 'application/json' }
  if (endpoint.token !== '') headers.authorization = `Bearer ${endpoint.token}`

  return {
    ok: true,
    maxBytes: WEIXIN_MAX_BYTES,
    request: {
      url: endpoint.url,
      method: 'POST',
      headers,
      body: {
        to,
        content,
        type: 'text',
        ...(isGroup === null ? {} : { isGroup }),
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
      code: 'E_WEIXIN_BAD_BODY',
      message: `个人微信网关回了非 JSON 响应（HTTP ${status}）：${String(body ?? '').slice(0, 160)}`,
      retryable: status === 0 || status >= 500,
    }
  }

  const messageIdOf = () => {
    const data = body.data && typeof body.data === 'object' ? body.data : {}
    const candidate = body.messageId ?? body.message_id ?? data.messageId ?? data.message_id ?? data.id
    return candidate === undefined || candidate === null ? '' : String(candidate)
  }

  // 形状 A：`{ code: 0, message: 'ok' }`（多数 Go/Java 网关）
  if (body.code !== undefined && body.code !== null) {
    if (body.code === 0) return { ok: true, code: '0', message: 'ok', messageId: messageIdOf() }
    return {
      ok: false,
      code: String(body.code),
      message: typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `个人微信网关返回 code=${String(body.code)}（HTTP ${status}）`,
      retryable: status === 429 || status >= 500,
    }
  }

  // 形状 B：`{ status: 'ok' | 'failed', retcode: 0 }`（OneBot 风格网关）
  if (body.retcode !== undefined && body.retcode !== null) {
    if (body.retcode === 0) return { ok: true, code: '0', message: 'ok', messageId: messageIdOf() }
    return {
      ok: false,
      code: String(body.retcode),
      message: typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `个人微信网关返回 retcode=${String(body.retcode)}（HTTP ${status}）`,
      retryable: status === 429 || status >= 500,
    }
  }
  if (typeof body.status === 'string' && body.status !== '') {
    if (body.status === 'ok' || body.status === 'success') {
      return { ok: true, code: '0', message: 'ok', messageId: messageIdOf() }
    }
    return {
      ok: false,
      code: 'E_WEIXIN_STATUS_' + body.status.toUpperCase(),
      message: typeof body.message === 'string' && body.message !== ''
        ? body.message
        : `个人微信网关返回 status=${body.status}（HTTP ${status}）`,
      retryable: status === 429 || status >= 500,
    }
  }

  // 两种形状都不像：只有 2xx 且有 message id 才算发出去。
  if (status >= 200 && status < 300 && messageIdOf() !== '') {
    return { ok: true, code: '0', message: 'ok', messageId: messageIdOf() }
  }

  return {
    ok: false,
    code: 'E_WEIXIN_UNCONFIRMED',
    message: `个人微信网关回了 HTTP ${status} 但没有 code / retcode / status：不能判定已发出`,
    retryable: status === 0 || status === 429 || status >= 500,
  }
}
