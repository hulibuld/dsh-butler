/**
 * 登录限速与锁定。
 *
 * 形状：**滑动一分钟窗口**（数失败次数）+ **锁定截止时刻**（到点自动解）。
 *
 * 四个刻意的决定：
 *
 *   1. **失败才计数，成功不清零 —— 成功清的是「失败计数」而不是「锁定」。**
 *      如果成功也清锁定，那攻击者只要在爆破之间夹一次自己的成功登录就能无限续命。
 *      现实里攻击者没有口令，但这条一旦写反，后面的「锁定」就是个装饰。
 *
 *   2. **锁定期内即使口令正确也拒。** 这是验收原话。代价是「管理员把自己锁在门外」，
 *      所以 `lockMinutes` 默认只有 5 分钟，且没有任何「超级口令」后门 ——
 *      有后门就等于没有锁定。
 *
 *   3. **按来源分桶，但来源数有上限。** 不限上限的话，伪造来源头就能把内存打爆
 *      （每来一个新来源就长一个条目）。上限到了就淘汰最老的 —— 淘汰带来的
 *      「刚被淘汰的攻击者重新开始计数」是已知代价，比 OOM 好。
 *
 *   4. **返回剩余秒数是 429 的必要信息。** 不说要等多久，客户端只能盲重试；
 *      盲重试正好把「已经被锁」变成「持续敲打」。
 *
 * 时间一律由调用方注入（`now`），不在模块里读 `Date.now()` ——
 * 否则「锁定 5 分钟到期」这件事在测试里要真等 5 分钟。
 */

/** 计数窗口：1 分钟。与验收原话「1 分钟内失败超过 N 次」逐字对应。 */
export const FAIL_WINDOW_MS = 60 * 1000

/** 最多跟多少个来源。见文件头第 3 条。 */
export const MAX_TRACKED_SOURCES = 2048

/**
 * @typedef {object} RateLimiterOptions
 * @property {number} maxFailPerMin
 * @property {number} lockMinutes
 * @property {() => number} [now] 毫秒时间源
 */

/**
 * @param {RateLimiterOptions} options
 */
export function createRateLimiter(options) {
  const maxFail = Number.isFinite(options?.maxFailPerMin) ? options.maxFailPerMin : 5
  const lockMs = (Number.isFinite(options?.lockMinutes) ? options.lockMinutes : 5) * 60 * 1000
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()

  /**
   * source → { failures: number[], lockedUntil: number }
   * `failures` 是时间戳数组（毫秒），只留窗口内的。
   * @type {Map<string, { failures: number[], lockedUntil: number }>}
   */
  const buckets = new Map()

  /**
   * 取（或建）桶，并把窗口外的失败时间戳剪掉。
   * @param {string} source
   * @returns {{ failures: number[], lockedUntil: number }}
   */
  function bucketOf(source) {
    const key = String(source ?? '')
    let bucket = buckets.get(key)
    const at = now()
    if (bucket === undefined) {
      // 超上限时淘汰最老的那个（Map 保持插入序，第一个就是最老的）。
      if (buckets.size >= MAX_TRACKED_SOURCES) {
        const oldest = buckets.keys().next()
        if (!oldest.done) buckets.delete(oldest.value)
      }
      bucket = { failures: [], lockedUntil: 0 }
      buckets.set(key, bucket)
    }
    bucket.failures = bucket.failures.filter((stamp) => at - stamp < FAIL_WINDOW_MS)
    return bucket
  }

  return {
    /**
     * 现在能不能尝试登录。
     * @param {string} source
     * @returns {{ ok: true } | { ok: false, retryAfterSec: number, lockedUntil: number }}
     */
    check(source) {
      const bucket = bucketOf(source)
      const at = now()
      if (bucket.lockedUntil > at) {
        return {
          ok: false,
          retryAfterSec: Math.max(1, Math.ceil((bucket.lockedUntil - at) / 1000)),
          lockedUntil: bucket.lockedUntil,
        }
      }
      return { ok: true }
    },

    /**
     * 记一次失败；返回记完之后的锁定状态。
     * @param {string} source
     * @returns {{ locked: boolean, remainingAttempts: number, retryAfterSec: number }}
     */
    recordFailure(source) {
      const bucket = bucketOf(source)
      const at = now()
      bucket.failures.push(at)
      if (bucket.failures.length > maxFail) {
        // 超过阈值 → 锁。锁定时长从「这一次失败」起算，不从第一次失败起算，
        // 否则一个缓慢滴漏的攻击者永远等不到锁生效。
        bucket.lockedUntil = at + lockMs
        return {
          locked: true,
          remainingAttempts: 0,
          retryAfterSec: Math.max(1, Math.ceil(lockMs / 1000)),
        }
      }
      return {
        locked: false,
        remainingAttempts: maxFail - bucket.failures.length,
        retryAfterSec: 0,
      }
    },

    /**
     * 记一次成功。
     *
     * **只清失败计数，不解锁。** 见文件头第 1 条。
     * @param {string} source
     */
    recordSuccess(source) {
      const bucket = bucketOf(source)
      bucket.failures = []
    },

    /** 清掉一个来源的全部状态（测试与运维用）。 */
    reset(source) {
      buckets.delete(String(source ?? ''))
    },

    /** 清空。 */
    resetAll() {
      buckets.clear()
    },

    /** 当前跟踪的来源数（测试用，验上限真的生效）。 */
    size() {
      return buckets.size
    },
  }
}

/**
 * 从请求取来源标识。
 *
 * 用 `socket.remoteAddress` 而不是任何 header：header 由客户端随便写，
 * 拿它当限速键等于「攻击者想被算成谁就算成谁」——那正好是绕过限速的最短路径。
 * @param {object} req
 * @returns {string}
 */
export function sourceOf(req) {
  const address = req?.socket?.remoteAddress
  return typeof address === 'string' && address !== '' ? address : 'unknown'
}
