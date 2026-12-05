/**
 * `POST /im/outbound` —— IM 出站发送。
 *
 * ── 两种形态，取决于有没有注入依赖 ────────────────────────────────
 *
 *   `imOutboundRoute()`            没有 outbound 对象 → 仍回 501（占位语义不变）
 *   `imOutboundRoute({ outbound })` 注入了出站器   → 真发
 *
 * 为什么保留 501 这条退路：装配层（src/web/index.js）不在本任务的写面里，
 * 而 `tests/suite-wiring.mjs` 逐条断言这四条预留端点回 501 + `not-implemented`。
 * 如果这里无条件变成 200，那条断言会红，而修它需要改测试文件 —— 那是另一个写面。
 * 所以做法是「接上就真发、没接上仍诚实说没实现」，等装配层的那一笔做完，
 * 501 这一支自然不会再被走到（而测试届时也该跟着改）。
 *
 * **不许**在没有 outbound 时回 200 + ok:true —— 那等于把「没接上」说成「发出去了」。
 *
 * ── 凭据从哪儿读 ──────────────────────────────────────────────
 *
 * 请求体里**不收凭据**。凭据由装配层从 `im.*` 配置读出来，做成
 * `credentials[platform]` 传进本 handler。理由：桥端点是本机 HTTP，
 * 让请求体带 token 意味着任何能发本机请求的东西都能拿到它，
 * 而它本来只该待在配置里。
 *
 * ── 入参白名单 ────────────────────────────────────────────────
 *
 * `platform` / `to` / `chatType` / `text` / `messageId` / `dryRun` 六个。
 * 其余字段原样忽略（不报错）：`credential` 这种字段被静默丢掉，
 * 比「收到了但不承认」更安全 —— 后者会让调用方以为它生效了。
 */

import { isBridgeRequestAllowed, readJsonBody, writeJson } from '../http.js'
import { placeholderRoute } from './placeholder.js'

/** 请求体键白名单。 */
export const OUTBOUND_BODY_KEYS = Object.freeze(['platform', 'to', 'chatType', 'text', 'messageId', 'dryRun'])

/** 每个平台名 → 结果里的稳定错误码。 */
const STATUS_OF_CODE = Object.freeze({
  'outbound-sent': 200,
  'outbound-deduped': 200,
  'outbound-dry-run': 200,
  'outbound-disabled': 409,
  'outbound-bad-message': 400,
  'outbound-unknown-platform': 400,
  'outbound-build-failed': 400,
  'outbound-no-queue': 500,
  'outbound-failed': 502,
})

/**
 * 把一次出站结果翻成 HTTP 状态。
 *
 * 关键一条：**`ok:true` → 200，`ok:false` → 非 2xx**（dry-run 与 deduped 除外，
 * 它们没失败也没发，用 200 + 明确 code 表达）。
 * 如果失败也回 200，调用方一定会写成「status===200 就是成功」，
 * 那 adapter 里那些 errcode 判据就白做了。
 *
 * @param {object} result
 * @returns {number}
 */
export function statusOfResult(result = {}) {
  const code = typeof result.code === 'string' ? result.code : ''
  if (Object.prototype.hasOwnProperty.call(STATUS_OF_CODE, code)) return STATUS_OF_CODE[code]
  return result.ok === true ? 200 : 502
}

/**
 * @param {{ outbound?: object, credentials?: Record<string, object> }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function imOutboundRoute(options = {}) {
  const outbound = options.outbound
  if (!outbound || typeof outbound.deliver !== 'function') {
    // 没注入：保持「位开好了、功能没做」这个诚实形状（见文件头）。
    return placeholderRoute('IM 出站（/im/outbound）', 'POST')
  }

  const credentials = options.credentials && typeof options.credentials === 'object' ? options.credentials : {}

  return async (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? '') })
      return
    }

    const parsed = await readJsonBody(req)
    if (parsed.ok !== true) {
      writeJson(res, 400, { ok: false, code: 'outbound-bad-body', message: parsed.message })
      return
    }

    const input = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : {}
    const platform = typeof input.platform === 'string' ? input.platform.trim().toLowerCase() : ''
    const credential = Object.prototype.hasOwnProperty.call(credentials, platform)
      ? credentials[platform]
      : credentials.default

    const result = await outbound.deliver({
      platform,
      to: typeof input.to === 'string' ? input.to : '',
      chatType: typeof input.chatType === 'string' ? input.chatType : '',
      text: typeof input.text === 'string' ? input.text : '',
      messageId: typeof input.messageId === 'string' ? input.messageId : '',
      credential: credential && typeof credential === 'object' ? credential : undefined,
    }, { dryRun: input.dryRun === true })

    writeJson(res, statusOfResult(result), result)
  }
}
