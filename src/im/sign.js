/**
 * 三家 IM 的签名校验 —— 六个纯函数，各一正一反。
 * 为什么这一层必须存在，且必须**先于**任何身份反查：
 *   P0 传输层验签  →  P1 去重  →  P2 反查身份（sender 只在这一步被当成"待核对的声明"）
 *     它签的**不是** body，是 body 里的 `encrypt` 字段 —— 所以必须先把 body 解析出来取 encrypt。
 *   1. **时间窗**。三家协议都带 timestamp，不校验它等于签名可以被无限重放 ——
 *   2. **常量时间比较**。逐字节 `===` 在字符串上通常提前返回，泄漏「前几位对了」。
 *   3. **缺参数就是失败**，不是"跳过校验"。任何一处 `if (x)` 短路都会变成
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/** 允许的时钟偏差（毫秒）。三家协议都用秒级时间戳。 */
export const SIGN_WINDOW_MS = 5 * 60 * 1000

/**
 * 三家平台的 id。取值范围与 src/org/model.js 的 IM_CHANNEL_IDS 有交集但不相等：
 * 那边是「可以配哪些渠道」，这边是「哪些渠道有入站协议」。飞书与 Lark 共用一套协议，
 * 企业微信与微信是两个东西（个人微信没有 webhook 入站），所以这里刻意不写 weixin。
 */
export const IM_PLATFORMS = Object.freeze(['feishu', 'dingtalk', 'wecom'])

/**
 * 常量时间字符串比较。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqual(a, b) {
  const left = typeof a === 'string' ? a : ''
  const right = typeof b === 'string' ? b : ''
  if (left === '' || right === '') return false
  const bufA = Buffer.from(left, 'utf8')
  const bufB = Buffer.from(right, 'utf8')
  if (bufA.length !== bufB.length) return false
  try {
    return timingSafeEqual(bufA, bufB)
  } catch {
    return false
  }
}

/**
 * 时间戳是否在允许窗口内。
 * @param {string|number} timestamp 秒级时间戳
 * @param {number} [now] 毫秒
 * @param {number} [windowMs]
 * @returns {{ ok: true, at: number } | { ok: false, reason: string }}
 */
export function checkTimestamp(timestamp, now = Date.now(), windowMs = SIGN_WINDOW_MS) {
  const raw = typeof timestamp === 'number' ? String(Math.trunc(timestamp)) : String(timestamp ?? '').trim()
  if (raw === '') return { ok: false, reason: '缺时间戳' }
  if (!/^\d{1,11}$/.test(raw)) {
    return { ok: false, reason: `时间戳只认秒级十进制（收到「${raw.slice(0, 16)}」）；毫秒级会绕过时间窗` }
  }
  const at = Number(raw) * 1000
  const drift = Math.abs(now - at)
  if (drift > windowMs) {
    return { ok: false, reason: `时间戳超出 ±${Math.round(windowMs / 1000)} 秒窗口（偏差 ${Math.round(drift / 1000)} 秒）` }
  }
  return { ok: true, at }
}

/**
 * 头字段读取。头名大小写不敏感（HTTP 头本来就大小写不敏感，
 * node 会把它们小写化，但这几个函数要吃「手搓的测试对象」，所以自己归一）。
 * @param {object} headers
 * @param {string} name
 * @returns {string}
 */
export function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const wanted = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue
    const value = headers[key]
    if (typeof value === 'string') return value.trim()
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim()
    return ''
  }
  return ''
}

/**
 * 飞书 / Lark 的签名。
 * @param {{ headers: object, rawBody: string, encryptKey: string, now?: number, windowMs?: number }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifyFeishu({ headers, rawBody, encryptKey, now = Date.now(), windowMs = SIGN_WINDOW_MS }) {
  const secret = typeof encryptKey === 'string' ? encryptKey : ''
  if (secret === '') return { ok: false, reason: '飞书验签缺 encryptKey：没配密钥就无法验签，不许跳过' }

  const signature = headerOf(headers, 'x-lark-signature')
  if (signature === '') return { ok: false, reason: '缺 X-Lark-Signature 头' }
  const timestamp = headerOf(headers, 'x-lark-request-timestamp')
  const nonce = headerOf(headers, 'x-lark-request-nonce')
  if (timestamp === '') return { ok: false, reason: '缺 X-Lark-Request-Timestamp 头' }
  if (nonce === '') return { ok: false, reason: '缺 X-Lark-Request-Nonce 头' }

  const clock = checkTimestamp(timestamp, now, windowMs)
  if (clock.ok !== true) return clock

  const body = typeof rawBody === 'string' ? rawBody : ''
  const expected = createHash('sha256').update(timestamp + nonce + secret + body, 'utf8').digest('hex')
  if (!safeEqual(signature.toLowerCase(), expected)) {
    return { ok: false, reason: '飞书签名不匹配（body 被改过，或 encryptKey 不对）' }
  }
  return { ok: true }
}

/**
 * 钉钉的签名。
 * **必须先解析 body 才能验签**，而这与「先验签再信任 body」并不矛盾：
 * @param {{ params: object, appSecret: string, now?: number, windowMs?: number }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifyDingTalk({ params, appSecret, now = Date.now(), windowMs = SIGN_WINDOW_MS }) {
  const secret = typeof appSecret === 'string' ? appSecret : ''
  if (secret === '') return { ok: false, reason: '钉钉验签缺 appSecret：没配密钥就无法验签，不许跳过' }

  const source = params && typeof params === 'object' ? params : {}
  const sign = typeof source.sign === 'string' ? source.sign.trim() : ''
  if (sign === '') return { ok: false, reason: '缺 sign 参数' }
  const timestamp = source.timestamp
  if (timestamp === undefined || timestamp === null || timestamp === '') return { ok: false, reason: '缺 timestamp 参数' }

  const clock = checkTimestamp(timestamp, now, windowMs)
  if (clock.ok !== true) return clock

  const stamp = typeof timestamp === 'number' ? String(Math.trunc(timestamp)) : String(timestamp).trim()
  const expected = createHmac('sha256', secret).update(`${stamp}\n${secret}`, 'utf8').digest('base64')
  if (!safeEqual(sign, expected)) {
    return { ok: false, reason: '钉钉签名不匹配（timestamp 被改过，或 appSecret 不对）' }
  }
  return { ok: true }
}

/**
 * 企业微信的签名。
 * @param {{ query: object, token: string, encrypt: string, now?: number, windowMs?: number }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifyWeCom({ query, token, encrypt, now = Date.now(), windowMs = SIGN_WINDOW_MS }) {
  const secret = typeof token === 'string' ? token : ''
  if (secret === '') return { ok: false, reason: '企业微信验签缺 token：没配密钥就无法验签，不许跳过' }

  const source = query && typeof query === 'object' ? query : {}
  const signature = typeof source.msg_signature === 'string' ? source.msg_signature.trim() : ''
  if (signature === '') return { ok: false, reason: '缺 msg_signature 参数' }
  const timestamp = source.timestamp
  const nonce = source.nonce
  if (timestamp === undefined || timestamp === null || timestamp === '') return { ok: false, reason: '缺 timestamp 参数' }
  if (nonce === undefined || nonce === null || String(nonce).trim() === '') return { ok: false, reason: '缺 nonce 参数' }
  const cipher = typeof encrypt === 'string' ? encrypt : ''
  if (cipher === '') return { ok: false, reason: '企业微信验签缺 encrypt：它签的是这个字段，不是整个 body' }

  const clock = checkTimestamp(timestamp, now, windowMs)
  if (clock.ok !== true) return clock

  const stamp = typeof timestamp === 'number' ? String(Math.trunc(timestamp)) : String(timestamp).trim()
  const joined = [secret, stamp, String(nonce).trim(), cipher].sort().join('')
  const expected = createHash('sha1').update(joined, 'utf8').digest('hex')
  if (!safeEqual(signature.toLowerCase(), expected)) {
    return { ok: false, reason: '企业微信签名不匹配（encrypt 被改过，或 token 不对）' }
  }
  return { ok: true }
}

/**
 * 从一次入站请求里取出 nonce —— **只给去重层用，不参与判定**。
 *
 * 为什么单独一个函数而不是让 verify* 返回它：验签函数的返回形状是
 * `{ ok, reason }` 两态，被三家共用、被十几条断言按形状钉着。往里塞第三个字段，
 * 就要改所有读它的地方，而"验签通过"与"nonce 是什么"本来是两件事。
 *
 * 三个平台的 nonce 在不同位置：
 *   飞书  → 头 `X-Lark-Request-Nonce`
 *   钉钉  → **没有 nonce 字段**（它用 timestamp + sign，协议本身不带 nonce）
 *   企微  → query `nonce`
 *
 * 钉钉返回空串 —— 这是协议事实，不是漏读。空串时去重层会跳过 nonce 检查
 * （见 src/im/index.js 的 P2 段），那时重放防护只靠 message_id 表 + 时间戳窗口。
 * 这一点写在 docs/IM接入.md，不留给读者猜。
 *
 * @param {string} platform
 * @param {{ headers?: object, query?: object }} request
 * @returns {string}
 */
export function nonceOf(platform, request = {}) {
  if (platform === 'feishu' || platform === 'lark') {
    return headerOf(request.headers, 'x-lark-request-nonce')
  }
  if (platform === 'wecom') {
    const source = request.query && typeof request.query === 'object' ? request.query : {}
    return typeof source.nonce === 'string' ? source.nonce.trim() : ''
  }
  // 钉钉协议里没有 nonce。
  return ''
}

/**
 * 按平台分派。三个平台名之外的输入直接拒 —— 不猜、不兜底到「最像的那家」。
 * @param {string} platform
 * @param {object} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifySignature(platform, input = {}) {
  if (platform === 'feishu' || platform === 'lark') return verifyFeishu(input)
  if (platform === 'dingtalk') return verifyDingTalk(input)
  if (platform === 'wecom') return verifyWeCom(input)
  return { ok: false, reason: `没有这个平台的入站协议：「${String(platform)}」只支持 ${IM_PLATFORMS.join(' / ')}（飞书与 lark 同一套）` }
}
