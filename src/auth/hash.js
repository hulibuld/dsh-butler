/**
 * 口令哈希 —— scrypt，落盘串自带算法参数。
 *
 * 三条都是实测逼出来的，不是风格偏好：
 *
 *   1. **参数必须存进串里。** 串的形状是 `scrypt$N$r$p$salt$hash`。
 *      只存 salt 与 hash、把 N/r/p 留在代码常量里，看起来更省事，代价是
 *      「以后调参」= 所有存量凭据一次性全判错，而且错法是「口令明明对却登不进」，
 *      排查方向会指向口令而不是参数。凭据类的算法参数是凭据的一部分。
 *
 *   2. **maxmem 必须显式传。** node 默认 maxmem 恰好 32 MiB，而 N=32768 r=8
 *      需要 128*32768*8 = 32 MiB —— 差一点点，实测直接抛
 *      `ERR_CRYPTO_INVALID_SCRYPT_PARAMS`。这里按 128*N*r*2 算（默认 64 MiB）。
 *
 *   3. **存侧解不出 ≥16 字节就直接拒，不许进比较。** 实测两行连起来是致命的：
 *        `Buffer.from('', 'hex').length === 0`
 *        `timingSafeEqual(Buffer.alloc(0), Buffer.alloc(0)) === true`
 *      所以「auth.enabled=true 但 hash 是空串」会退化成「空凭据判通过」。
 *      注意这不是「校验逻辑写错」，是**校验的前提不存在时仍然返回通过**。
 *      verify 的第一行就是这道闸。
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/** 落盘串的算法标签。改成别的值等于承认「旧串不再可读」，必须同步迁移。 */
export const HASH_ALGORITHM = 'scrypt'

/** 存侧解出的 hash 少于这么多字节，一律判 deny（见文件头第 3 条）。 */
export const MIN_HASH_BYTES = 16

/** 盐长度。16 字节足够，且与 `randomBytes` 对齐。 */
export const SALT_BYTES = 16

/** 默认参数。N=32768 在本机实测 ~85 ms，登录可接受；131072 会到 344 ms。 */
export const DEFAULT_PARAMS = Object.freeze({ N: 32768, r: 8, p: 1 })

/**
 * 参数上界。存在的理由不是洁癖：`verify()` 会拿**存侧串里的参数**去算，
 * 一个被改过的串写成 N=2^30 就能让一次登录吃掉几十 GB —— 那是拿凭据文件当 DoS 面。
 */
const PARAM_BOUNDS = Object.freeze({ N: [1024, 1024 * 1024], r: [1, 32], p: [1, 16] })

/**
 * scrypt 的内存需求（字节）：128 * N * r。
 * @param {number} N
 * @param {number} r
 * @returns {number}
 */
export function scryptMemBytes(N, r) {
  return 128 * N * r
}

/**
 * 该参数组合需要的最小 maxmem。取两倍，留出 node 内部开销的余量。
 * @param {number} N
 * @param {number} r
 * @returns {number}
 */
export function requiredMaxmem(N, r) {
  return scryptMemBytes(N, r) * 2
}

/**
 * @param {number} value
 * @param {[number, number]} bound
 * @returns {boolean}
 */
function within(value, bound) {
  return Number.isInteger(value) && value >= bound[0] && value <= bound[1]
}

/**
 * 参数是否可信（用于 `verify` 读存侧串、以及 `hash` 的前置检查）。
 * @param {{N: number, r: number, p: number}} params
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkParams(params) {
  const N = params?.N
  const r = params?.r
  const p = params?.p
  if (!within(N, PARAM_BOUNDS.N)) return { ok: false, reason: `N 越界（${String(N)}）` }
  // scrypt 要求 N 是 2 的幂。
  if ((N & (N - 1)) !== 0) return { ok: false, reason: `N 必须是 2 的幂（${String(N)}）` }
  if (!within(r, PARAM_BOUNDS.r)) return { ok: false, reason: `r 越界（${String(r)}）` }
  if (!within(p, PARAM_BOUNDS.p)) return { ok: false, reason: `p 越界（${String(p)}）` }
  return { ok: true }
}

/**
 * 造口令哈希串。
 * @param {string} password 明文口令（只在内存里活这一次，不落任何文件）
 * @param {{ N?: number, r?: number, p?: number }} [params]
 * @returns {string} `scrypt$N$r$p$salt$hash`（salt / hash 是 base64url）
 */
export function hashPassword(password, params = {}) {
  if (typeof password !== 'string' || password === '') {
    throw new TypeError('hashPassword: 口令必须是非空字符串')
  }
  const N = params.N ?? DEFAULT_PARAMS.N
  const r = params.r ?? DEFAULT_PARAMS.r
  const p = params.p ?? DEFAULT_PARAMS.p
  const checked = checkParams({ N, r, p })
  if (!checked.ok) throw new RangeError(`hashPassword: ${checked.reason}`)

  const salt = randomBytes(SALT_BYTES)
  const derived = scryptSync(password, salt, 32, { N, r, p, maxmem: requiredMaxmem(N, r) })
  return [
    HASH_ALGORITHM,
    String(N),
    String(r),
    String(p),
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$')
}

/**
 * 解析落盘串。**只做解析，不做判断** —— 判断在 verify 里，且只有一处。
 * @param {unknown} stored
 * @returns {{ ok: true, N: number, r: number, p: number, salt: Buffer, hash: Buffer }
 *          | { ok: false, code: string, reason: string }}
 */
export function parseStoredHash(stored) {
  if (typeof stored !== 'string' || stored === '') {
    return { ok: false, code: 'empty', reason: '存侧 hash 是空串（等于没设凭据）' }
  }
  const parts = stored.split('$')
  if (parts.length !== 6) {
    return { ok: false, code: 'malformed', reason: `存侧 hash 段数不是 6（实际 ${parts.length}）` }
  }
  const [algorithm, rawN, rawR, rawP, rawSalt, rawHash] = parts
  if (algorithm !== HASH_ALGORITHM) {
    return { ok: false, code: 'malformed', reason: `存侧 hash 的算法标签不是 ${HASH_ALGORITHM}` }
  }
  const N = Number(rawN)
  const r = Number(rawR)
  const p = Number(rawP)
  const checked = checkParams({ N, r, p })
  if (!checked.ok) return { ok: false, code: 'malformed', reason: checked.reason }

  // base64url 解码对非法字符是**静默跳过**的（不是抛），所以必须自己回读核对：
  // 否则 `!!!!` 会解成 0 字节，正好落进上面那条「空 buffer 判相等」的陷阱。
  const salt = decodeBase64Url(rawSalt)
  const derived = decodeBase64Url(rawHash)
  if (salt === undefined) return { ok: false, code: 'bad-hex', reason: '盐不是合法 base64url' }
  if (derived === undefined) return { ok: false, code: 'bad-hex', reason: 'hash 不是合法 base64url' }
  if (derived.length < MIN_HASH_BYTES) {
    return { ok: false, code: 'too-short', reason: `解出 ${derived.length} 字节，不足 ${MIN_HASH_BYTES}` }
  }
  return { ok: true, N, r, p, salt, hash: derived }
}

/**
 * 严格 base64url 解码：编码回去必须与原文相同，否则判非法。
 * @param {string} text
 * @returns {Buffer | undefined}
 */
function decodeBase64Url(text) {
  if (typeof text !== 'string' || text === '') return undefined
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return undefined
  const buffer = Buffer.from(text, 'base64url')
  if (buffer.length === 0) return undefined
  // 回读核对：拦掉「长度对但尾部 bits 不规范」这类能解出东西的坏串。
  return buffer.toString('base64url') === text ? buffer : undefined
}

/**
 * 常量时间字节比较。
 *
 * `timingSafeEqual` 不等长**抛** `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH`，不返回 false
 * （实测）。所以长度不符时先做一次等长的假比较把时间补齐，再返回 false ——
 * 否则「长度错」与「内容错」在响应耗时上可分，等于把长度做成一个旁路。
 *
 * @param {Buffer} a
 * @param {Buffer} b
 * @returns {boolean}
 */
export function equalBytes(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) return false
  // 两个 0 字节 buffer 会被 timingSafeEqual 判相等 —— 先各自拒掉。
  if (a.length === 0 || b.length === 0) return false
  if (a.length !== b.length) {
    // 假比较：拿 a 和自己比，长度必然相等，耗时与真比较同级。
    try {
      timingSafeEqual(a, a)
    } catch {
      /* 假比较只为消耗时间，失败也不影响结论 */
    }
    return false
  }
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

/**
 * 校验口令。
 *
 * 返回对象而不是 boolean：调用方需要区分「凭据不对」与「服务端没配好」——
 * 前者回 401，后者回 500 并进日志。同形会让运维以为有人在爆破。
 *
 * @param {string} password
 * @param {unknown} stored `scrypt$N$r$p$salt$hash`
 * @returns {{ ok: true } | { ok: false, code: 'bad-config' | 'bad-credential', reason: string }}
 */
export function verifyPassword(password, stored) {
  // ── 第一行就是那道闸：存侧解不出 ≥16 字节，直接 deny，绝不进比较 ──
  const parsed = parseStoredHash(stored)
  if (!parsed.ok) return { ok: false, code: 'bad-config', reason: parsed.reason }

  if (typeof password !== 'string' || password === '') {
    // 空口令也要走一次等代价的派生，否则「空口令」比「错误口令」快一个量级。
    scryptSync('', parsed.salt, parsed.hash.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: requiredMaxmem(parsed.N, parsed.r),
    })
    return { ok: false, code: 'bad-credential', reason: '口令为空' }
  }

  let derived
  try {
    derived = scryptSync(password, parsed.salt, parsed.hash.length, {
      N: parsed.N,
      r: parsed.r,
      p: parsed.p,
      maxmem: requiredMaxmem(parsed.N, parsed.r),
    })
  } catch (error) {
    return { ok: false, code: 'bad-config', reason: `scrypt 失败：${error?.code ?? error?.message ?? 'unknown'}` }
  }
  if (derived.length !== parsed.hash.length) {
    return { ok: false, code: 'bad-credential', reason: '派生长度与存侧不一致' }
  }
  return equalBytes(derived, parsed.hash)
    ? { ok: true }
    : { ok: false, code: 'bad-credential', reason: '口令不匹配' }
}

/**
 * 存侧串是否「可用」—— 供 config 层做早拒，与 verify 共用同一份解析。
 *
 * 为什么要共用：格式知识只该有一处。config 里另写一个正则判「像不像 scrypt 串」，
 * 就会出现两个判据、两套结论（配置层说行、运行期判 deny），而这正是本仓库
 * 反复出现的缺陷类。
 *
 * @param {unknown} stored
 * @returns {{ ok: true, params: { N: number, r: number, p: number } } | { ok: false, reason: string }}
 */
export function describeStoredHash(stored) {
  const parsed = parseStoredHash(stored)
  if (!parsed.ok) return { ok: false, reason: parsed.reason }
  return { ok: true, params: { N: parsed.N, r: parsed.r, p: parsed.p } }
}
