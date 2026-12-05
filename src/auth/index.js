/**
 * 认证层入口 —— 这一层只做「导出 + 一次装配」，不含判定逻辑。
 *
 * 为什么要有这个文件：`src/web/index.js` 装配桥时要能一行拿到「中间件 + 健康检查」，
 * 而不必知道下面拆了五个文件。判定的唯一真源在 `middleware.js`
 * （四态裁决只许有一处实现，两处就会有两套结论）。
 */

import { createAuthMiddleware, createSessionStore, EXEMPT_PATHS, isExemptPath, readCookie, SESSION_COOKIE, sessionCookie } from './middleware.js'
import { createRateLimiter, sourceOf } from './ratelimit.js'
import { issueSessionToken } from './token.js'

export {
  createAuthMiddleware,
  createSessionStore,
  createRateLimiter,
  EXEMPT_PATHS,
  isExemptPath,
  issueSessionToken,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  sourceOf,
}
export { describeStoredHash, equalBytes, hashPassword, parseStoredHash, verifyPassword } from './hash.js'
export { digestSharedToken, looksLikeSessionToken, verifySharedToken } from './token.js'
export { counterFor, hotp, totpAt, totpWindowCodes, verifyTotp } from './totp.js'

/**
 * 从归一化配置造一个认证中间件。配置缺失时返回 `disabled` 态的实现，不抛。
 *
 * 不抛的理由：认证是**可选**能力（`auth.enabled` 默认 false）。装配期因为
 * 「没配认证」而抛错，会让默认部署直接起不来 —— 那是把可选能力做成必填。
 *
 * @param {object} [authConfig] 归一化后的 `config.auth`
 * @param {{ now?: () => number, store?: object, limiter?: object }} [deps]
 * @returns {ReturnType<typeof createAuthMiddleware>}
 */
export function createAuth(authConfig, deps = {}) {
  return createAuthMiddleware({ auth: authConfig ?? { enabled: false, mode: 'none' }, ...deps })
}

export { writeDecision } from './respond.js'
