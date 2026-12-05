/**
 * 占位端点的公共件。
 *
 * 为什么单独一个模块：四条预留端点（kb/admin、im/outbound、gate/rules、sessions）
 * 各在自己的文件里，但「怎么回一个诚实的 501」必须只有一份实现。
 * 四份复制粘贴的后果不是省事，是四条端点的错误码与守卫迟早不一致。
 *
 * 本模块只做两件事：
 *   ① 来源围栏（与真实端点同一条规则，不因为是占位就放松）
 *   ② 回 501 + `code: 'not-implemented'`
 */

import { isBridgeRequestAllowed, writeJson } from '../http.js'

/**
 * 占位端点的稳定错误码。客户端按它判「这块还没做」，
 * 而不是按 HTTP 文案或 status 猜。
 */
export const PLACEHOLDER_CODE = 'not-implemented'

/**
 * 造一条诚实返回 501 的占位 handler。
 *
 * 三条刻意：
 *
 * 1. **501 而不是 200 + ok:true。** 200 会让「没接上」与「接上了」同形：
 *    客户端拿到 200 就以为功能可用，用户点进去看到空数据，报的是「没有数据」
 *    而不是「这个功能还没做」。这是两种完全不同的排查方向。
 *
 * 2. **守卫照旧。** 占位端点也是端点。来源围栏不能因为「反正没实现」就松掉 ——
 *    松掉之后，等真去实现的人会照着这个错的样子继续写。
 *
 * 3. **方法与来源分开判。** `guard()` 是把「来源」和「只收 POST」合成一个布尔的老闸，
 *    而占位端点里有 GET。所以这里调 `isBridgeRequestAllowed`（只看来源）
 *    再自己判方法。不去改 `guard()` —— 它上面挂着所有既有端点，改它等于一次改全部。
 *
 * @param {string} label 人话名字，进 message，方便从界面文案反查是哪条端点
 * @param {string} method 允许的方法，`|` 分隔，如 `'GET|POST'`
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function placeholderRoute(label, method) {
  const allowed = method.split('|').map((item) => item.trim()).filter((item) => item !== '')
  return async (req, res) => {
    if (!isBridgeRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (!allowed.includes(req.method)) {
      writeJson(res, 405, { error: 'method not allowed: ' + (req.method ?? '') })
      return
    }
    writeJson(res, 501, {
      ok: false,
      code: PLACEHOLDER_CODE,
      message: `${label} 还没有实现：这条端点是预留位，返回 501 表示「位开好了、功能没做」。`,
      allowedMethods: allowed,
    })
  }
}
