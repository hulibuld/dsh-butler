/**
 * 共享令牌与会话 token。
 *
 * 两件事放一起，因为它们共用同一条比较路径与同一条「怎么表示一个秘密」的约定：
 * 落盘只存哈希，不存明文。
 *
 * 与 `hash.js` 的分工：
 *   - 口令**是人记的**，所以要慢（scrypt，~85ms），防离线爆破；
 *   - 令牌**是机器生成的**，本身就有 128+ 位熵，不需要慢哈希，但比较必须常量时间。
 *     拿 scrypt 去比一个 32 字节随机串只会在每次请求上烧 85ms —— 那不是纵深，是自伤。
 *
 * 所以共享令牌用 SHA-256 摘要存、用 `equalBytes` 比。
 */

import { createHash, randomUUID } from 'node:crypto'

import { equalBytes } from './hash.js'

/** 会话 token 的落盘前缀。换结构时改这个，旧 token 自然失效而不是被误读。 */
export const TOKEN_PREFIX = 'butler_sess_'

/** 共享令牌摘要的落盘前缀。 */
export const SHARED_TOKEN_PREFIX = 'sha256:'

/**
 * 算共享令牌摘要。
 * @param {string} token
 * @returns {string} `sha256:<hex>`
 */
export function digestSharedToken(token) {
  if (typeof token !== 'string' || token === '') {
    throw new TypeError('digestSharedToken: 令牌必须是非空字符串')
  }
  return `${SHARED_TOKEN_PREFIX}${createHash('sha256').update(token, 'utf8').digest('hex')}`
}

/**
 * 解析共享令牌摘要。与 `hash.js` 的 `parseStoredHash` 同一条纪律：
 * 解不出预期长度就是配置坏了，不许进比较（空串会退化成「空凭据判通过」）。
 * @param {unknown} stored
 * @returns {{ ok: true, digest: Buffer } | { ok: false, code: 'empty' | 'malformed', reason: string }}
 */
export function parseSharedTokenDigest(stored) {
  if (typeof stored !== 'string' || stored === '') {
    return { ok: false, code: 'empty', reason: '存侧令牌摘要为空（等于没设令牌）' }
  }
  if (!stored.startsWith(SHARED_TOKEN_PREFIX)) {
    return { ok: false, code: 'malformed', reason: `存侧令牌摘要缺少 ${SHARED_TOKEN_PREFIX} 前缀` }
  }
  const hex = stored.slice(SHARED_TOKEN_PREFIX.length)
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return { ok: false, code: 'malformed', reason: '摘要不是 64 位小写 hex（sha256）' }
  }
  return { ok: true, digest: Buffer.from(hex, 'hex') }
}

/**
 * 校验共享令牌。
 * @param {unknown} presented 请求带来的明文令牌
 * @param {unknown} stored `sha256:<hex>`
 * @returns {{ ok: true } | { ok: false, code: 'bad-config' | 'bad-credential', reason: string }}
 */
export function verifySharedToken(presented, stored) {
  const parsed = parseSharedTokenDigest(stored)
  if (!parsed.ok) return { ok: false, code: 'bad-config', reason: parsed.reason }

  const raw = typeof presented === 'string' ? presented : ''
  if (raw === '') {
    // 空请求也走一次等代价比较，不让「没带」比「带错了」快。
    equalBytes(parsed.digest, parsed.digest)
    return { ok: false, code: 'bad-credential', reason: '没带令牌' }
  }
  const digest = Buffer.from(createHash('sha256').update(raw, 'utf8').digest('hex'), 'hex')
  return equalBytes(digest, parsed.digest)
    ? { ok: true }
    : { ok: false, code: 'bad-credential', reason: '令牌不匹配' }
}

/**
 * 签发一个会话 token。
 *
 * 用 `randomUUID`：36 字符、122 位随机数，160 位熵以下但远超暴力枚举范围，
 * 且宿主环境里零依赖。不必上 hkdf —— hkdf 解决的是「从一个秘密派生多个用途的密钥」，
 * 这里没有主秘密可派生，直接从 CSPRNG 取才是对的。
 * @returns {string} `butler_sess_<uuid>`
 */
export function issueSessionToken() {
  return `${TOKEN_PREFIX}${randomUUID()}`
}

/**
 * token 形状校验。**这不是安全边界**，是「别把随便什么字符串拿去查表」的过滤器：
 * 真正的判定是「token 在不在会话表里」，而表的键来自 `issueSessionToken`。
 * @param {unknown} token
 * @returns {boolean}
 */
export function looksLikeSessionToken(token) {
  if (typeof token !== 'string') return false
  if (!token.startsWith(TOKEN_PREFIX)) return false
  const rest = token.slice(TOKEN_PREFIX.length)
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(rest)
}
