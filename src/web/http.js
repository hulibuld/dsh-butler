/**
 * 宿主桥的 HTTP 原语 —— guard / JSON 读写 / 来源校验。
 *
 * 逐条照 `dsh-free-search/lib/index.js` 的同名实现（1265–1345、1605），
 * 语义与字符串一字不改，理由见 `docs/契约-客户端桥-2026-11-11.md` §2：
 *   1. 先来源再方法 —— 顺序反过来，外部来源能用 405 探测端点存在；
 *   2. loopback 的 Host 必须配 loopback 的 remoteAddress，不看 trust 列表；
 *   3. 本插件 `bridgeTrust` 恒为 `{ hosts: [], publicHost: '' }`（只收本机访问）。
 */

/** 64 KiB，与 `dsh-free-search` 的 MAX_JSON_BODY_BYTES 同值。 */
export const MAX_JSON_BODY_BYTES = 64 * 1024

/** 本插件的信任表：不放行任何非 loopback 来源（计划书 §五 没有可配置信任主机）。 */
export const BRIDGE_TRUST = Object.freeze({ hosts: Object.freeze([]), publicHost: '' })

/**
 * `new URL("http://" + authority)`；畸形 authority 返回 null。
 *
 * @param {string} authority
 * @returns {URL | null}
 */
export function parseAuthority(authority) {
  try {
    return new URL(`http://${authority}`)
  } catch {
    return null
  }
}

/**
 * @param {unknown} address
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  const value = String(address ?? '')
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1' || /^127\./.test(value)
}

/**
 * @param {string} hostname
 * @returns {boolean}
 */
export function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * 与宿主 isTrustedAuthority 同规则：无端口条目匹配任意端口，带端口条目精确匹配。
 *
 * @param {URL} hostUrl
 * @param {string} entry
 * @returns {boolean}
 */
function matchesTrustedAuthority(hostUrl, entry) {
  const entryUrl = parseAuthority(entry)
  if (entryUrl === null) return false
  return entryUrl.port === '' ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host
}

/**
 * 桥的来源围栏（六道闸，契约 §2.2）。
 *
 * @param {object} request node:http IncomingMessage
 * @param {{ hosts: string[], publicHost: string }} [trust]
 * @returns {boolean}
 */
export function isBridgeRequestAllowed(request, trust = BRIDGE_TRUST) {
  const host = request?.headers?.host
  if (typeof host !== 'string') return false
  const hostUrl = parseAuthority(host)
  if (hostUrl === null) return false
  // 跨站发起的请求一律拒绝（防 confused deputy）；同源请求才继续看 Host。
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== hostUrl.host) return false
    } catch {
      return false
    }
  }
  const socket = request.socket ?? {}
  if (isLoopbackHostname(hostUrl.hostname)) return isLoopbackAddress(socket.remoteAddress)
  if ((trust.hosts ?? []).some((entry) => matchesTrustedAuthority(hostUrl, entry))) return true
  if (trust.publicHost && matchesTrustedAuthority(hostUrl, trust.publicHost)) return true
  // 直接绑定非 loopback 地址时，Host 就是绑定地址。
  const localAddress = socket.localAddress
  if (typeof localAddress === 'string' && localAddress !== '0.0.0.0' && localAddress !== '::') {
    const local = parseAuthority(localAddress.includes(':') ? `[${localAddress}]` : localAddress)
    if (local !== null && local.hostname === hostUrl.hostname) return true
  }
  return false
}

/**
 * @param {object} res
 * @param {number} status
 * @param {object} body
 */
export function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'referrer-policy': 'no-referrer' })
  res.end(payload)
}

/**
 * 读请求体并解析 JSON。
 *
 * 返回 `{ ok:true, value }` 或 `{ ok:false, code:'bridge-bad-request', message }`。
 * 「超 64 KiB」与「解析失败」共用同一条 400 文案（契约 §2.3）——两者对调用方没有区别：
 * 都没得到一个可用的 JSON body。
 *
 * **0 字节是合法的空 body，不是坏 JSON**：此时返回 `{ ok:true, value: undefined }`，
 * 由调用方决定「没有 body」是什么意思。`readObjectBody` 把它当 `{}`（契约 §1.3
 * 「`{}`（或省略）」），这正是 `fetch(url, { method:'POST' })` 不带 body 的情形。
 * 空串 `''` 走的也是这里（0 个 chunk），所以「省略」与「空串」语义一致。
 *
 * 只放行**空**：`'{'` 这类坏 JSON 仍然抛进 catch 返回 400，`null` / `[]` / `"x"`
 * 这类合法但非对象的 JSON 由 `readObjectBody` 另判 400。别在这里放宽这些边界。
 *
 * @param {object} req
 * @returns {Promise<{ ok: true, value: unknown } | { ok: false, code: string, message: string }>}
 */
export async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_JSON_BODY_BYTES) {
      return { ok: false, code: 'bridge-bad-request', message: 'malformed JSON body' }
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  // 空 body：没有任何字节。不能落到 JSON.parse('') —— 那会抛，把「省略」误判成「坏 JSON」。
  if (raw === '') return { ok: true, value: undefined }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false, code: 'bridge-bad-request', message: 'malformed JSON body' }
  }
}

/**
 * 数据端点的 guard：先来源后方法（契约 §2.1）。
 *
 * @param {object} req
 * @param {object} res
 * @param {{ trust?: { hosts: string[], publicHost: string } }} [options]
 * @returns {boolean} true = 进 handler；false = 已写完响应
 */
export function guard(req, res, options = {}) {
  if (!isBridgeRequestAllowed(req, options.trust ?? BRIDGE_TRUST)) {
    writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
    return false
  }
  if (req.method !== 'POST') {
    writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? '') })
    return false
  }
  return true
}

/**
 * `/events` 的 guard：同一套来源校验，方法白名单换成 GET / HEAD（契约 §2.4）。
 *
 * 只返回布尔值，不写 JSON —— SSE 端点自己写 405 空响应（照 client-hmr:141）。
 *
 * @param {object} req
 * @param {{ trust?: { hosts: string[], publicHost: string } }} [options]
 * @returns {boolean}
 */
export function eventsRequestAllowed(req, options = {}) {
  return isBridgeRequestAllowed(req, options.trust ?? BRIDGE_TRUST)
}
