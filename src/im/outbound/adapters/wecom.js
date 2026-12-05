/**
 * 企业微信群机器人出站适配器。
 *
 * 两个纯函数，不碰网络、不读盘、不看环境变量：
 *   buildPayload(文本, 目标)   → 一次请求的形状
 *   normalizeResult(HTTP 响应) → 发出去没有
 *
 * ── 成功判据为什么不是 HTTP 200 ───────────────────────────────────
 *
 * 企业微信的群机器人接口在**业务失败时也回 200**：body 是 `{errcode: 93000, errmsg: '...'}`，
 * HTTP 状态码一栏看着一切正常。只看 status 的话，「key 失效」「内容超长」
 * 「机器人被移出群」这三种都会被记成发送成功，而用户那边什么都没收到 ——
 * 这类错误在日志里永远是绿的，只能靠用户投诉发现。
 * 所以本文件只认 `errcode === 0`，其余一律失败，并把 errcode / errmsg 原样带出。
 *
 * ── 字节上限 4096 的来处 ─────────────────────────────────────────
 *
 * 群机器人 markdown 消息正文上限 4096 字节（官方「群机器人配置说明」）。
 * 是**字节**不是字符：一个汉字 3 字节，按字符数算会在 1365 字处才报警，
 * 而实际 1365 字已经 4095 字节，再加一个标点就超。
 */

export const WECOM_PLATFORM = 'wecom'
export const WECOM_MAX_BYTES = 4096
export const WECOM_HOST = 'qyapi.weixin.qq.com'
export const WECOM_PATH = '/cgi-bin/webhook/send'

/**
 * 这些 errcode 属于「等一下再试会好」，其余都是「再试也没用」。
 * 区分它们的唯一目的是别把「key 失效」重试三次 —— 那三次只会让日志更脏。
 */
const RETRYABLE_ERRCODES = new Set([
  -1, // 系统繁忙
  45009, // 接口调用超过限制
  45033, // 并发超过限制
])

/**
 * 校验并拼出 webhook 地址。四段都要对：协议 / 主机 / 路径 / key。
 * 少一段就是「把 key 发到别人家去」这一类事故。
 *
 * @param {object} credential
 * @returns {{ ok: true, url: string } | { ok: false, code: string, message: string }}
 */
function webhookOf(credential) {
  const given = typeof credential.webhook === 'string' ? credential.webhook.trim() : ''
  const key = typeof credential.key === 'string' ? credential.key.trim() : ''

  if (given !== '') {
    let url
    try {
      url = new URL(given)
    } catch {
      return { ok: false, code: 'E_WECOM_BAD_WEBHOOK', message: `企业微信 webhook 不是合法 URL：${given}` }
    }
    if (url.protocol !== 'https:') {
      return { ok: false, code: 'E_WECOM_BAD_WEBHOOK', message: '企业微信 webhook 必须是 https' }
    }
    if (url.hostname !== WECOM_HOST) {
      return { ok: false, code: 'E_WECOM_BAD_WEBHOOK', message: `企业微信 webhook 主机必须是 ${WECOM_HOST}，收到 ${url.hostname}` }
    }
    if (url.pathname !== WECOM_PATH) {
      return { ok: false, code: 'E_WECOM_BAD_WEBHOOK', message: `企业微信 webhook 路径必须是 ${WECOM_PATH}，收到 ${url.pathname}` }
    }
    if (!url.searchParams.get('key')) {
      return { ok: false, code: 'E_WECOM_BAD_WEBHOOK', message: '企业微信 webhook 缺 key 查询参数' }
    }
    return { ok: true, url: url.toString() }
  }

  if (key === '') {
    return {
      ok: false,
      code: 'E_WECOM_NO_KEY',
      message: '企业微信群机器人出站缺凭据：im.wecom.key（或 im.wecom.webhook）必须配，否则不知道该发到哪个群',
    }
  }
  return { ok: true, url: `https://${WECOM_HOST}${WECOM_PATH}?key=${encodeURIComponent(key)}` }
}

/**
 * 拼一次群机器人请求。
 *
 * @param {string} text 已经按字节切好的**一片**
 * @param {{ chatType?: string, to?: string, credential?: object }} [target]
 * @returns {{ ok: true, maxBytes: number, request: { url: string, method: string, headers: object, body: object } }
 *   | { ok: false, code: string, message: string }}
 */
export function buildPayload(text, target = {}) {
  const content = typeof text === 'string' ? text : String(text ?? '')
  if (content === '') {
    return { ok: false, code: 'E_WECOM_EMPTY', message: '企业微信群机器人不接受空正文' }
  }

  const credential = target.credential && typeof target.credential === 'object' ? target.credential : {}
  const hook = webhookOf(credential)
  if (hook.ok !== true) return hook

  // 群机器人的投递目标由 webhook 的 key 决定，请求体里没有「发给谁」这一栏。
  // 所以 to / chatType 在这里**不参与拼装** —— 这是与另外四家最明显的形状差异：
  // 那边是按 to 拼 URL 或塞进 body，这边 to 为空不算错。
  return {
    ok: true,
    maxBytes: WECOM_MAX_BYTES,
    request: {
      url: hook.url,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { msgtype: 'markdown', markdown: { content } },
    },
  }
}

/**
 * 判一次响应。
 *
 * @param {{ status?: number, body?: unknown }} response
 * @returns {{ ok: true, code: '0', message: string, messageId: string }
 *   | { ok: false, code: string, message: string, retryable: boolean }}
 */
export function normalizeResult(response = {}) {
  const status = Number.isFinite(response.status) ? response.status : 0
  const body = response.body

  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      code: 'E_WECOM_BAD_BODY',
      message: `企业微信回了非 JSON 响应（HTTP ${status}）：${String(body ?? '').slice(0, 160)}`,
      retryable: status === 0 || status === 429 || status >= 500,
    }
  }

  const errcode = body.errcode
  if (errcode === 0) {
    return { ok: true, code: '0', message: 'ok', messageId: '' }
  }

  const retryable = RETRYABLE_ERRCODES.has(errcode) || status === 429 || status >= 500
  return {
    ok: false,
    code: errcode === undefined || errcode === null ? 'E_WECOM_NO_ERRCODE' : String(errcode),
    message: typeof body.errmsg === 'string' && body.errmsg !== ''
      ? body.errmsg
      : `企业微信返回 errcode=${String(errcode)}（HTTP ${status}）`,
    retryable,
  }
}
