/**
 * TOTP —— RFC 6238，HMAC-SHA1，30 秒步长，6 位码，±1 窗口。
 *
 * 为什么不用现成库：本包 dependencies 是 `{}`（零依赖是硬约束），而 TOTP 的
 * 全部实现就是「HMAC + 取 4 字节 + 取模」这三步。
 *
 * 三个最容易写错的点，各自有基准向量钉住（见 tests/suite-auth.mjs）：
 *
 *   1. **步长取 floor(T/30)，不是 T。** 同一窗口内的不同秒数必须得到同一个码。
 *      判据：T=1700000059 与 T=1700000060 的 ctr 都是 56666668，now 码必须一致。
 *
 *   2. **偏移量取 HS[19] & 0x0f，不是 HS[0]。** 取错位置不会报错，只会让所有码都对不上，
 *      而「对不上」在测试里看起来像「算法不对」，排查方向会跑偏。
 *
 *   3. **动态截断要先 & 0x7f 去掉符号位。** 漏掉这一步，约一半的时间窗口会得到负数，
 *      取模后是负码，`padStart` 之后看起来像正常码 —— 半天查不出来。
 *
 * 官方向量（RFC 6238 附录 B，ASCII secret "12345678901234567890"）：
 *   T=59 → ctr=1 → HS[19]&0x0f=11 → S=1094287082 → 8 位 94287082 → 6 位 287082
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

/** 步长（秒）。RFC 6238 默认 30。 */
export const TOTP_STEP_SECONDS = 30

/** 输出位数。 */
export const TOTP_DIGITS = 6

/** ±1 窗口：接受上一个、当前、下一个步长的码。给的时钟偏差余量。 */
export const TOTP_WINDOW = 1

/** 允许的最大窗口。再宽就等于把「两步验证」降级成「六步验证」。 */
export const MAX_TOTP_WINDOW = 3

/**
 * base32 解码。
 *
 * 认证器 App（Google Authenticator / 1Password / 微软）给的 secret 一律是 base32
 * （RFC 4648，字母表 A–Z + 2–7，常见带 `=` padding 与空格分组）。这里同时接受
 * 原始 ASCII secret（RFC 向量的形态），靠 `isBase32` 分流 —— 判错了不会静默：
 * 解出的字节数不对时 `decodeSecret` 会显式报错。
 *
 * @param {string} text
 * @returns {Buffer}
 */
export function decodeBase32(text) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const cleaned = String(text).toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '')
  let bits = 0
  let value = 0
  const out = []
  for (const char of cleaned) {
    const index = alphabet.indexOf(char)
    if (index === -1) throw new Error(`base32 里有非法字符：${char}`)
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((value >>> bits) & 0xff)
    }
  }
  return Buffer.from(out)
}

/**
 * 这段字符串是不是「看起来像 base32」（只含 base32 字母表与空白/padding）。
 * @param {string} text
 * @returns {boolean}
 */
export function isBase32(text) {
  return /^[A-Za-z2-7\s=-]+$/.test(text) && /[A-Za-z2-7]/.test(text)
}

/**
 * secret → 密钥字节。
 *
 * 分流规则：显式 `{ encoding }` 优先；否则「像 base32 就按 base32 解」。
 * 这条默认是为了让运维从认证器 App 复制的 secret **直接可用**——那是绝大多数人的来源。
 * RFC 向量那种纯数字 ASCII secret（`12345678901234567890`）含 0/1/8/9，不是合法 base32，
 * 所以会自动走 ascii 分支，无需调用方操心。
 *
 * @param {string} secret
 * @param {{ encoding?: 'base32' | 'ascii' }} [options]
 * @returns {Buffer}
 */
export function decodeSecret(secret, options = {}) {
  const raw = typeof secret === 'string' ? secret.replace(/\s/g, '') : ''
  if (raw === '') throw new Error('TOTP secret 为空')
  const encoding = options.encoding ?? (isBase32(raw) ? 'base32' : 'ascii')
  const buffer = encoding === 'base32' ? decodeBase32(raw) : Buffer.from(raw, 'ascii')
  if (buffer.length === 0) throw new Error('TOTP secret 解出 0 字节')
  return buffer
}

/**
 * 时间（秒）→ 步长计数。
 * @param {number} seconds
 * @returns {number}
 */
export function counterFor(seconds) {
  return Math.floor(seconds / TOTP_STEP_SECONDS)
}

/**
 * 单个步长的码。
 *
 * @param {Buffer} key
 * @param {number} counter
 * @returns {string} 6 位十进制，前导零保留
 */
export function hotp(key, counter) {
  // 计数器是 8 字节大端无符号整数，负数写不进去（`writeBigUInt64BE(-1n)` 抛
  // ERR_OUT_OF_RANGE）。**底层函数不该把「输入非法」和「函数坏了」混成一个信号** ——
  // 抛出去调用方分不清是参数问题还是实现问题，而 TOTP 的上下文里只有一个正确答案：
  // 「这个计数器对应的时间根本不存在，算出来的码不可能匹配」。
  //
  // 所以负数在这里折算成一个不可能被用户输入的串：直接返回 6 个 `-`。
  // 为什么不用 `''` 或 `undefined`：调用方（`verifyTotp`）会拿它跟用户提交的
  // 6 位数字做 `timingSafeEqual`，两个 Buffer 长度不等会抛 —— 那等于把异常
  // 又推回去一层。用等长的非法串，比较照常进行、结果必然 false，
  // 而长度相等保证了 timingSafeEqual 不抛。
  if (!Number.isInteger(counter) || counter < 0) {
    return '-'.repeat(TOTP_DIGITS)
  }
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac('sha1', key).update(message).digest()

  // 动态截断（RFC 4226 §5.3）：低 4 位当偏移，取 4 字节，去掉符号位。
  const offset = mac[mac.length - 1] & 0x0f
  const truncated = ((mac[offset] & 0x7f) << 24)
    | (mac[offset + 1] << 16)
    | (mac[offset + 2] << 8)
    | mac[offset + 3]

  const modulo = 10 ** TOTP_DIGITS
  return String(truncated % modulo).padStart(TOTP_DIGITS, '0')
}

/**
 * 某个时刻的码。
 * @param {string} secret
 * @param {number} [seconds] 秒级时间戳（不是毫秒）
 * @param {{ encoding?: 'base32' | 'ascii' }} [options]
 * @returns {string}
 */
export function totpAt(secret, seconds = Math.floor(Date.now() / 1000), options = {}) {
  return hotp(decodeSecret(secret, options), counterFor(seconds))
}

/**
 * 校验。
 *
 * 返回值与 `hash.js` 同形（对象而不是 boolean），因为调用方要分清
 * 「码不对」与「secret 没配好」—— 前者 401，后者是配置问题。
 *
 * @param {string} secret
 * @param {string} presented 用户提交的码
 * @param {{ at?: number, window?: number, encoding?: 'base32' | 'ascii' }} [options]
 * @returns {{ ok: true, counter: number, drift: number }
 *          | { ok: false, code: 'bad-config' | 'bad-credential', reason: string }}
 */
export function verifyTotp(secret, presented, options = {}) {
  const at = options.at ?? Math.floor(Date.now() / 1000)
  const window = options.window ?? TOTP_WINDOW
  if (window < 0 || window > MAX_TOTP_WINDOW) {
    return { ok: false, code: 'bad-config', reason: `窗口必须在 0..${MAX_TOTP_WINDOW}（收到 ${window}）` }
  }

  let key
  try {
    key = decodeSecret(secret, options)
  } catch (error) {
    return { ok: false, code: 'bad-config', reason: `secret 不可用：${error?.message ?? error}` }
  }

  const code = typeof presented === 'string' ? presented.trim() : ''
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(code)) {
    return { ok: false, code: 'bad-credential', reason: `码必须是 ${TOTP_DIGITS} 位数字` }
  }

  const base = counterFor(at)
  // ±window 逐个比。命中也**不提前 return**：把所有窗口都算完再返回，否则
  // 「第 1 个窗口命中」比「第 3 个窗口命中」快，泄漏漂移量。
  //
  // 这里刻意不用 `-1` 当「没匹配」的哨兵：delta 的取值就是 -1..+1，
  // 两者会撞车（实测撞过：delta=-1 命中时被当成没命中，等于「上一个步长的码永远不被接受」，
  // 而外部表现只是「窗口好像只有一半」）。用独立的布尔当哨兵。
  //
  // **下界必须钳到 0。** counter 是 8 字节无符号整数，`hotp()` 里走
  // `writeBigUInt64BE(BigInt(counter))`，负数会直接抛 RangeError：
  //   The value of "value" is out of range. It must be >= 0n
  // 触发条件是「时间戳很小」——at < 30 时 base=0，delta=-1 就是 -1。
  // 真实世界里只有两种人会碰到：一是测试（at 传 0/15/29 这种整数），
  // 二是机器时钟被设到 1970 附近。两种都不该让校验**抛异常**：
  // 抛出去会冒到 HTTP 层变成 500，而正确答案是「这个码不匹配」。
  //
  // 钳制在设计上也是对的：counter=-1 那个窗口在 TOTP 里不存在（纪元之前），
  // 跳过它不是「少给了一次机会」，而是不承认一个不存在的时刻。
  // 注意 matchedDelta 仍按 `counter - base` 算（见下方），所以钳制后
  // at<30 时上一个窗口本来就不该命中，drift 也因此不会被伪造。
  const start = Math.max(0, base - window)
  let hit = false
  let matchedDelta = 0
  for (let counter = start; counter <= base + window; counter += 1) {
    const candidate = hotp(key, counter)
    // 等长比较（都是 6 位），用 timingSafeEqual 而不是 === 。
    const same = timingSafeEqual(Buffer.from(candidate, 'ascii'), Buffer.from(code, 'ascii'))
    if (same && !hit) {
      hit = true
      // drift 按「命中的 counter 与当前步长之差」算，不按循环变量的偏移算 ——
      // 钳制之后循环不再从 -window 起步，用循环变量会算出错的漂移量。
      matchedDelta = counter - base
    }
  }
  if (!hit) {
    return { ok: false, code: 'bad-credential', reason: '码不匹配任何窗口' }
  }
  return { ok: true, counter: base + matchedDelta, drift: matchedDelta }
}

/**
 * 该 secret 当前可用的全部码（含 ±窗口）。**只给测试与诊断用**：
 * 生产路径绝不列举候选码 —— 那等于把「怎么猜」写进代码。
 * @param {string} secret
 * @param {number} [at]
 * @param {{ window?: number, encoding?: 'base32' | 'ascii' }} [options]
 * @returns {string[]}
 */
export function totpWindowCodes(secret, at = Math.floor(Date.now() / 1000), options = {}) {
  const window = options.window ?? TOTP_WINDOW
  const key = decodeSecret(secret, options)
  const base = counterFor(at)
  const codes = []
  for (let delta = -window; delta <= window; delta += 1) codes.push(hotp(key, base + delta))
  return codes
}
