/**
 * 自动审批的速率配额 —— 调用侧闭包，**不是**纯函数。
 *
 * 为什么必须放在这里而不是 `rules.js` 的 `match()` 里：
 *   `match()` 的契约是「给定 {name, arguments} 出三值，不读全局、不读时间」。
 *   配额本质是「最近一个窗口内放过几次」，它必须读时钟、必须持有跨调用状态。
 *   塞进 `match()` 的那一刻，纯函数就不纯了，而它不纯的后果不是「代码不好看」：
 *   同一个调用在第二次与第一次会得到不同结论，`decide()` 就不再是可复算的，
 *   §判定表 那张 9 行表也就没法拿来做回归 —— 每行跑第二次结果就变了。
 *
 * 为什么 autoApprove 必须有配额（这条是整个任务里最要紧的一句话）：
 *   没有配额时，`autoApprove` 命中 = 直接 allow，而 allow 会走 `proceed()` 把
 *   三层裁决连同模型审查一起跳过。规则写宽一格（比如 `bash`），它就是
 *   **一个静默的全放行开关**，而且不会有任何异常声响：日志里全是 allow，
 *   没有 warn，没有 deny，审计只有「都放过了」。配额是唯一能把这个开关
 *   变回「有上限的便利」的东西。
 *
 * 为什么这里用单调计数器而不是滑动窗口数组：
 *   固定窗口（windowMs 内最多 limit 次）已经够用，且它的行为可以一句说完，
 *   能被测试钉死。滑动窗口要说清「边界处算不算」，说不清就会在
 *   limit=3、第 4 次刚好跨窗口时得到一个人人各有理解的结果。
 *   代价是窗口边界处可能连放 2×limit 次 —— 这一点写在下面的注释里，
 *   并且在 §第 N+1 次 的断言里用「同一窗口内」框住，不假装它不存在。
 */

/** 缺省窗口长度：一分钟。 */
export const DEFAULT_WINDOW_MS = 60_000
/** 缺省额度：每个窗口 5 次。故意小 —— 配额是兜底，不是主路径。 */
export const DEFAULT_LIMIT = 5

/**
 * 造一个配额计数器。
 *
 * @param {{ limit?: number, windowMs?: number, now?: () => number }} [options]
 *   `now` 可注入：测试要能在不 sleep 的前提下跨窗口，也让「第 N+1 次」这类
 *   断言不依赖真实时钟（真实时钟会让这条断言变成偶发失败的源头）。
 * @returns {(key: string) => { allowed: boolean, used: number, limit: number, resetAt: number }}
 */
export function createQuota(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : DEFAULT_LIMIT
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? options.windowMs : DEFAULT_WINDOW_MS
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  /** key → { count, resetAt }。key 是工具名（配额按工具分，不按调用方分）。 */
  const buckets = new Map()

  /**
   * 试一次。**会消耗额度**（成功与失败都计数），所以它是「取用」不是「查询」。
   * 查询用 `peek()`。
   * @param {string} key
   */
  function take(key) {
    const name = typeof key === 'string' ? key : ''
    const at = now()
    const bucket = buckets.get(name)
    if (!bucket || at >= bucket.resetAt) {
      const resetAt = at + windowMs
      // limit === 0 时连第一次都不放：那是「配了 autoApprove 但配额为零」，
      // 语义应当是「一次都不自动批」，而不是「无限」。
      buckets.set(name, { count: 1, resetAt })
      return { allowed: limit > 0, used: 1, limit, resetAt }
    }
    bucket.count += 1
    return { allowed: bucket.count <= limit, used: bucket.count, limit, resetAt: bucket.resetAt }
  }

  /** 只看不取。测试与端点试算用。 */
  function peek(key) {
    const name = typeof key === 'string' ? key : ''
    const at = now()
    const bucket = buckets.get(name)
    if (!bucket || at >= bucket.resetAt) {
      return { allowed: limit > 0, used: 0, limit, resetAt: bucket ? bucket.resetAt : at + windowMs }
    }
    return { allowed: bucket.count < limit, used: bucket.count, limit, resetAt: bucket.resetAt }
  }

  /** 清空。卸载与测试用。 */
  function reset() {
    buckets.clear()
  }

  return { take, peek, reset, limit, windowMs }
}
