/**
 * 出站的默认网络实现 —— 只用 node:https，不引任何依赖。
 *
 * 一件事：把一个 `{ url, method, headers, body }` 发出去，返回 `{ status, body }`，
 * 其中 body 能解析成 JSON 就解析，不能就原样给字符串。
 *
 * ── 为什么它不在 adapters 里 ──────────────────────────────────────────
 *
 * 适配器是纯函数（任务书硬约束：函数本身不碰网络）。把 https 塞进适配器，
 * 「凭据从 config 读、函数不碰网络」这条就不成立了，测试也没法断言 dry-run 时零请求。
 * 所以网络只在这一个文件里，且**全链路可注入**：deliver 的 deps.request 拿到的就是
 * 一个 `(request) => Promise<response>`，测试传一个计数桩进去。
 *
 * ── 与 scripts/wechat-bridge.mjs 的 defaultRequest 有什么不同 ─────────
 *
 * 那个是为一次性 CLI 写的：固定 POST、固定 content-type、超时写死。
 * 这里是网关的一部分，要按适配器给的 method / headers / body 原样发，
 * 也要把「响应体不是 JSON」这种情况原样交给 normalizeResult 去判
 * —— 有些平台出错时回 HTML 502 页，那也得进判据，不能被这里吞成 null。
 */

import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'

/** 默认超时。出站是用户等着看回话的动作，不该无限挂着。 */
export const DEFAULT_TIMEOUT_MS = 10000

/**
 * 发一次请求。
 *
 * @param {{ url: string, method?: string, headers?: object, body?: unknown, timeoutMs?: number }} input
 * @returns {Promise<{ status: number, body: unknown, raw: string }>}
 */
export function defaultRequest(input = {}) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = new URL(String(input.url ?? ''))
    } catch {
      reject(new Error(`出站 URL 不合法：${String(input.url ?? '')}`))
      return
    }

    const payload = typeof input.body === 'string' ? input.body : JSON.stringify(input.body ?? {})
    const headers = { ...(input.headers && typeof input.headers === 'object' ? input.headers : {}) }
    headers['content-length'] = String(Buffer.byteLength(payload, 'utf8'))

    const send = target.protocol === 'http:' ? httpRequest : httpsRequest
    const req = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method: input.method ?? 'POST',
        headers,
        timeout: Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = raw
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, raw })
        })
      },
    )
    // 一次性超时（不是周期性定时器）：只在这一次请求的生命周期里存在。
    req.on('timeout', () => req.destroy(new Error('出站请求超时')))
    req.on('error', reject)
    req.end(payload)
  })
}
