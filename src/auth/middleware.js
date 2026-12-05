/**
 * 认证中间件 —— 四态裁决。
 *
 * 这一层**在 `isBridgeRequestAllowed` 之后**，是纵深不是替代。两者挡的东西正交：
 *
 *   http.js  `isBridgeRequestAllowed`          本层
 *   ────────────────────────────────────────   ──────────────────────────────
 *   判「请求从哪来」（Host / Origin /          判「谁在发」（口令 / 令牌 / TOTP /
 *   sec-fetch-site / loopback）                会话）
 *   挡：跨站 CSRF、DNS rebinding、             挡：SSH 端口转发进来的连接
 *       非 loopback 的远程连接、               （remoteAddress 就是 127.0.0.1，
 *       畸形 Host/Origin                        围栏直接放行）、
 *                                               本机任意进程 / 任意系统用户、
 *                                               同机另一个标签页
 *
 * 所以**顺序不能换**：本层的凭据比较要烧 CPU（scrypt ~85ms），放在围栏后面，
 * 未认证的跨站洪水在 403 就断掉，不会把 85ms 花在一个注定被拒的请求上。
 * 而反过来，围栏也替代不了本层 —— 带着有效 cookie 的跨站请求一样要被打回来源层。
 *
 * ══ 四态，不是 boolean ══
 *
 *   { verdict: 'disabled' }                    这一层不存在
 *   { verdict: 'exempt', reason }              开了，但这条路径按设计免认证
 *   { verdict: 'allow', via }                  放行，且说清**凭什么**放行
 *   { verdict: 'deny', code }                  拒，且说清**为什么**拒
 *
 * 为什么必须是四态（三条硬理由，都是本仓库踩过的）：
 *
 *   1. **`disabled` 与 `allow` 同形 = 配置静默失效。** 实测：
 *        auth 写在 butler.auth 下（错了一层缩进）
 *        → normalizeConfig 对未知键「原样忽略」（patch 头注释自己写了这条设计）
 *        → 归一化后 enabled=false
 *        → 装配仍然 ok=true
 *      也就是「配置错一层缩进，锁就静默消失，所有测试还是绿的」。
 *      四态之后，`mode=password` 的用例断言 `via === 'password'`，错层立刻变 `disabled`，测试红。
 *
 *   2. **`exempt` 与 `allow` 同形 = 免认证名单被无声扩大。** 见 `EXEMPT_PATHS`。
 *
 *   3. **`deny` 的原因必须可分辨。** `bad-credential`（401）与 `bad-config`（500）
 *      混成一个「拒」，运维会以为有人在爆破，而实际上是自己的 hash 串写坏了。
 */

import { describeStoredHash, verifyPassword } from './hash.js'
import { createRateLimiter, sourceOf } from './ratelimit.js'
import { looksLikeSessionToken, verifySharedToken } from './token.js'
import { verifyTotp } from './totp.js'

/**
 * 免认证路径 —— **精确相等**，不是前缀，不是 startsWith。
 *
 * 为什么必须精确：`/health` 做前缀匹配会连带免掉 `/health-admin`、`/health.json`、
 * `/health/../advance` 这一串想得到和想不到的路径。「免认证名单被无声扩大」是本仓库
 * 最喜欢的缺陷形态 —— 它不报错，只是把门开大了一点。
 *
 * 为什么必须是**写死的常量**、不许从配置读：从配置读等于留一个
 * 「把 `/advance` 加进免认证名单」的开关；而这个开关的默认值一旦解析失败
 * 退化成空数组、或者退化成「全匹配」，就是全线免认证。免认证名单只能靠改代码来改，
 * 因为改代码会进 diff、会过审查。
 */
export const EXEMPT_PATHS = Object.freeze(['/health'])

/**
 * 这条路径是否免认证。
 *
 * 归一化只做两件无害的事：去掉 query / hash，去掉末尾斜杠。
 * **不做** `decodeURIComponent`、**不做** 路径折叠（`..`/`.`）——
 * 那两种归一化恰恰是让「看起来是 /health」变成「其实是 /advance」的手法。
 * 宁可让 `/health%2F..%2Fadvance` 判成「不是 /health」（于是要走认证），也不要反过来。
 *
 * @param {string} pathname 已由调用方剥掉 query 的路径
 * @param {readonly string[]} [exempt]
 * @returns {boolean}
 */
export function isExemptPath(pathname, exempt = EXEMPT_PATHS) {
  if (typeof pathname !== 'string' || pathname === '') return false
  const stripped = pathname.split('?')[0].split('#')[0]
  // 只去掉末尾斜杠：`/health/` 与 `/health` 是同一个端点（宿主注册时会归一）。
  const trimmed = stripped.length > 1 && stripped.endsWith('/') ? stripped.replace(/\/+$/, '') : stripped
  return exempt.includes(trimmed)
}

/**
 * 四种凭据来源，按可信度/成本排序。
 * `session` 排第一：它是**登录之后**的产物，已经过一轮完整校验，不该每次都重算 scrypt。
 */
export const CREDENTIAL_SOURCES = Object.freeze(['session', 'shared-token', 'password', 'totp'])

/**
 * 从请求里取 cookie。
 *
 * 自己解析而不是引依赖（本包 dependencies 是 `{}`）。
 * 只做最小解析：取第一个同名 cookie，值原样返回（不 decode）。
 * 不 decode 的理由：token 是 `butler_sess_<uuid>`，全是 URL 安全字符；
 * 而 decode 会让 `%2e%2e` 这类串在后面的比较里「变成另一样东西」。
 *
 * @param {object} req
 * @param {string} name
 * @returns {string}
 */
export function readCookie(req, name) {
  const header = req?.headers?.cookie
  if (typeof header !== 'string' || header === '') return ''
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    return part.slice(eq + 1).trim()
  }
  return ''
}

/** 会话 cookie 名。改这个等于让所有已签发会话失效。 */
export const SESSION_COOKIE = 'butler_session'

/** 会话 cookie 属性。验收要求逐字包含这三项。 */
export const SESSION_COOKIE_ATTRIBUTES = Object.freeze({
  HttpOnly: true,
  SameSite: 'Strict',
  Path: '/',
})

/**
 * 拼 `Set-Cookie` 的值。
 *
 * `Secure` **不加**：本插件按设计只监听 loopback（`BRIDGE_TRUST` 恒为空），
 * 而 loopback 上通常是明文 http。加了 `Secure` 浏览器会直接丢弃这个 cookie，
 * 表现是「登录成功但下一次请求又是未认证」——一个纯自伤的配置。
 * 将来真要上 TLS 终止，由那一层改写，不在这里猜。
 *
 * @param {string} token
 * @param {number} maxAgeSec
 * @returns {string}
 */
export function sessionCookie(token, maxAgeSec) {
  const { HttpOnly, SameSite, Path } = SESSION_COOKIE_ATTRIBUTES
  const parts = [`${SESSION_COOKIE}=${token}`, `Path=${Path}`]
  if (HttpOnly) parts.push('HttpOnly')
  parts.push(`SameSite=${SameSite}`)
  if (Number.isFinite(maxAgeSec) && maxAgeSec > 0) parts.push(`Max-Age=${Math.floor(maxAgeSec)}`)
  return parts.join('; ')
}

/**
 * 会话表 —— 内存里的 token → { expiresAt }。
 *
 * 为什么在内存、不落盘：会话是「本次进程存活期间的有效性」。落盘会让
 * 「重启后旧 token 仍然有效」，而重启往往正是因为怀疑被入侵。
 * 代价是重启后所有人要重新登录 —— 这个代价是对的。
 *
 * @param {{ now?: () => number }} [options]
 */
export function createSessionStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  /** @type {Map<string, { expiresAt: number, issuedAt: number }>} */
  const sessions = new Map()

  /**
   * 剪掉过期项。每次读都剪，避免定时器（本包的纪律：不新增定时器）。
   */
  function sweep() {
    const at = now()
    for (const [token, record] of sessions) {
      if (record.expiresAt <= at) sessions.delete(token)
    }
  }

  return {
    /**
     * @param {string} token
     * @param {number} ttlMin
     * @returns {{ expiresAt: number, issuedAt: number }}
     */
    issue(token, ttlMin) {
      const at = now()
      const record = { issuedAt: at, expiresAt: at + ttlMin * 60 * 1000 }
      sessions.set(token, record)
      return record
    },

    /**
     * @param {string} token
     * @returns {{ ok: true, expiresAt: number } | { ok: false }}
     */
    verify(token) {
      sweep()
      const record = sessions.get(token)
      if (record === undefined) return { ok: false }
      if (record.expiresAt <= now()) {
        sessions.delete(token)
        return { ok: false }
      }
      return { ok: true, expiresAt: record.expiresAt }
    },

    /** @param {string} token */
    revoke(token) {
      sessions.delete(token)
    },

    revokeAll() {
      sessions.clear()
    },

    size() {
      sweep()
      return sessions.size
    },
  }
}

/**
 * 造认证中间件。
 *
 * @param {object} options
 * @param {object} options.auth 归一化后的 `config.auth`
 * @param {object} [options.store] 会话表（测试可注入）
 * @param {object} [options.limiter] 限速器（测试可注入）
 * @param {() => number} [options.now] 毫秒时间源
 * @returns {(req: object) => object}
 */
export function createAuthMiddleware(options) {
  const auth = options?.auth ?? {}
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  const store = options?.store ?? createSessionStore({ now })
  const limiter = options?.limiter ?? createRateLimiter({
    maxFailPerMin: auth.maxFailPerMin,
    lockMinutes: auth.lockMinutes,
    now,
  })

  /**
   * TOTP 重放防护：上次成功用过的 step counter（单调递增）。
   *
   * 为什么放在 middleware 而不是 totp.js：`totp.js` 是纯函数（同一输入永远同一输出），
   * 把「记住上次用了哪个 counter」这种状态塞进去，它就不再可并发、也不可重放测试。
   * 状态归调用方管，这里就是调用方。
   *
   * 为什么是「单调递增」而不是「记已用码集合」（这两种都防同码重复，前者更强）：
   *   · 记码集合只防「同一个码用两次」。攻击者在**同一个窗口**里猜出另一个合法码，
   *     集合里没有它，照样放行 —— 而同一个 30 秒窗口内本该只可能提交一次。
   *   · 单调判据来自 TOTP 的设计前提：时间只能往前走。新 counter 必须**严格大于**
   *     上次用过的，否则就是重放。这条判据一个变量就够，不需要 TTL 与清理。
   *
   * 陷阱与处理：**会误拒「码填晚了」的合法用户** —— 他用的是窗口内的旧码
   * （counter 比上次小），但时间上是新的尝试。所以外层先判 drift：
   * 只有「落在当前或更晚窗口」才更新水位；往回走的那次直接判重放。
   * 这两件事分开写，断言才分得清「防住了重放」与「没误伤合法用户」。
   */
  /**
   * 每个来源各自的计数器状态。
   *
   * ## 为什么必须按来源隔离（这是第二个真漏洞，已实测）
   *
   * 早先这里是两个**全局**变量（`lastUsedCounter` 与 `usedCounters`）。后果：
   *
   *   A 用准时钟登录              → allow
   *   B 的时钟慢 30s，用漂移码登录 → deny bad-credential   ← 被 A 堵死
   *
   * A 的水位挡住了 B 的合法漂移码。本机是单管理员场景所以不炸，但只要有第二个人
   * 持有 TOTP（或同一个人换设备），先登录的那个就会把另一个堵死。
   *
   * 而这段代码的原始注释写的是「不会误拒『码填晚了』的合法用户」—— 注释与实现矛盾，
   * 因为「合法用户」在跨来源时不止一个人。
   *
   * 修法：按 `sourceOf(req)` 分桶，与限速器用**同一个来源键**。
   * 同一个人仍是单调水位（这正是防重放要的），不同人互不影响。
   */
  const totpStateBySource = new Map()

  /**
   * 取某个来源的计数器状态，没有就建一个。
   * 缺 source（拿不到来源）时退化成单个共享桶 —— 那和修前行为一致，不假装隔离。
   * @param {string} source
   */
  const totpStateOf = (source) => {
    const key = typeof source === 'string' && source !== '' ? source : '__no-source__'
    let state = totpStateBySource.get(key)
    if (!state) {
      state = { lastUsedCounter: null, usedCounters: new Set() }
      totpStateBySource.set(key, state)
    }
    return state
  }

  /**
   * 用过的 counter 集合（带窗口期清理）。
   *
   * ## 为什么光有 `lastUsedCounter` 不够（这是一个真漏洞，已实测）
   *
   * `lastUsedCounter` 是**单调水位**，它只能表达「时间走到哪儿了」，
   * 表达不了「这个 counter 已经用过」。两条属性在 drift>=0 时恰好重合
   * （用了就一定推进水位），在 drift<0 时**分离**：
   *
   *   drift<0 时不能推进水位（推进了会作废未来窗口），
   *   但必须记住「这一个用过了」。
   *
   * 修前实测（服务端时钟固定在 at+30，反复提交 at 的码，即 drift=-1）：
   *
   *   A 首次即 drift=-1，同码 5 次 → 放行 5/5    ← 洞
   *   B 对照 drift=0，同码 2 次    → 第 2 次拒     ← 守住了
   *
   * 根因：`lastUsedCounter` 初值 null，而 `counter <= null` 恒为假，
   * 于是 drift<0 分支在「水位从未推进」时对每一次提交都放行。
   *
   * ## 为什么不用「只把 drift<0 也登记进水位」
   *
   * 那会把 `lastUsedCounter` 往回推，等于作废未来所有窗口 —— 用户下一分钟
   * 拿新码反而被拒。所以两件事必须两个容器：水位管「时间向前」，
   * 集合管「用过没有」。
   *
   * ## 清理
   *
   * 只留窗口附近的 counter：`counter < lastUsedCounter - KEEP` 的条目不会再被
   * 任何合法请求问到（比水位早太多的码早已被 drift 判定拒掉），直接删。
   * 不清理会让这个 Set 随登录次数无限增长。
   */
  /** 只留窗口附近的 counter；不清理会随登录次数无限增长。 */
  const USED_COUNTER_KEEP = 64

  /**
   * 用过就登记，并清掉比水位早太多的条目。
   * @param {{ lastUsedCounter: number | null, usedCounters: Set<number> }} state
   * @param {number} counter
   */
  const rememberCounter = (state, counter) => {
    state.usedCounters.add(counter)
    const floor = (state.lastUsedCounter ?? counter) - USED_COUNTER_KEEP
    for (const used of state.usedCounters) {
      if (used < floor) state.usedCounters.delete(used)
    }
  }

  /**
   * 判一次 TOTP 结果是不是重放，并在放行时推进水位。
   * @param {number} counter verifyTotp 给出的命中 counter
   * @param {number} drift verifyTotp 给出的漂移（-window..+window）
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  function checkAndAdvanceTotpCounter(counter, drift, source) {
    if (!Number.isInteger(counter)) {
      return { ok: false, reason: 'TOTP 结果没有给出 counter，无法判重放。' }
    }

    // 每个来源各自一份状态：A 的水位不该挡住 B 的合法漂移码（已实测的第二个漏洞）。
    const state = totpStateOf(source)

    if (drift < 0) {
      // 往回走：水位不动（推进了就作废未来窗口），但**必须查已用集合** ——
      // 光查水位的话，水位从未推进时（首次即 drift<0）每一次都放行（已实测的第一个漏洞）。
      if (state.usedCounters.has(counter)) {
        return { ok: false, reason: '这个 TOTP 码已经被用过了（重放）。' }
      }
      if (state.lastUsedCounter !== null && counter <= state.lastUsedCounter) {
        return { ok: false, reason: '这个 TOTP 码已经被用过了（重放）。' }
      }
      rememberCounter(state, counter)
      return { ok: true }
    }

    if (state.lastUsedCounter !== null && counter <= state.lastUsedCounter) {
      return { ok: false, reason: '这个 TOTP 码已经被用过了（重放）。' }
    }
    if (state.usedCounters.has(counter)) {
      return { ok: false, reason: '这个 TOTP 码已经被用过了（重放）。' }
    }
    state.lastUsedCounter = counter
    rememberCounter(state, counter)
    return { ok: true }
  }

  /**
   * 配置层已经拒过一遍（见 config.js），这里再判一次 —— 纵深，不是重复。
   *
   * 理由：config 层拒不掉的情况是「配置是别处生成/注入的，绕过了校验」；
   * verify 层拒不掉的情况是「根本走不到 verify 就被别的东西放了」。两道都在才叫纵深。
   *
   * @returns {{ ok: true } | { ok: false, reason: string }}
   */
  function checkConfigured() {
    if (auth.mode === 'password') {
      return describeStoredHash(auth.passwordHash)
    }
    if (auth.mode === 'shared-token') {
      const value = auth.sharedTokenHash
      if (typeof value !== 'string' || value === '') {
        return { ok: false, reason: 'shared-token 模式下 sharedTokenHash 为空' }
      }
      return { ok: true }
    }
    if (auth.mode === 'totp') {
      const secret = auth.totpSecret
      if (typeof secret !== 'string' || secret.trim() === '') {
        return { ok: false, reason: 'totp 模式下 totpSecret 为空' }
      }
      return { ok: true }
    }
    return { ok: false, reason: `未知 auth.mode：${String(auth.mode)}` }
  }

  /**
   * 核心裁决。
   *
   * @param {object} req
   * @param {{ pathname: string, credential?: { password?: string, totp?: string, sharedToken?: string } }} input
   * @returns {object} 四态之一
   */
  function judge(req, input) {
    // ── 态 1：这一层不存在 ──
    // 必须有自己的标签。合成 allow 就等于「没开」与「开了但过了」同形，
    // 而那正是本仓库反复出现的缺陷类。
    if (auth.enabled !== true) {
      return {
        verdict: 'disabled',
        // `passthrough: true` 是「这一层没开」在**返回值上**的唯一可观测信号。
        //
        // 为什么必须有它：`disabled` 按设计不写 HTTP 响应（见 statusFor：
        // disabled / exempt / allow 都返回 null）。所以调用点若只看
        // 「writeDecision 有没有写响应」，`disabled` 与 `allow` **完全同形** ——
        // 一个是「没设防」，一个是「验证通过」，两件事在下游看起来一模一样。
        //
        // 这不是理论风险：本仓已经出现过同形的判断错误（把「没实现」当「实现了」
        // 的假 ok:true、把 unknown 当 present）。所以这里给一个显式布尔，
        // 让调用点可以不读响应就分辨「这层根本没开」。
        //
        // 注意它与 `exempt` 的区别：exempt 是「开了认证但这条路径免」，属于
        // 确实做过判断；passthrough 是「压根没开认证」。
        passthrough: true,
        // 说明「为什么这次没有认证」——给日志与 /whoami 用，不参与判定。
        reason: 'auth.enabled 不是 true',
      }
    }

    // ── 态 2：按设计免认证 ──
    // 注意 `exempt` 在 `disabled` 之后判：既没开认证又在免认证路径上，
    // 事实是「这一层不存在」，报 disabled 才是真的。
    if (isExemptPath(input?.pathname)) {
      return { verdict: 'exempt', reason: 'exempt-path' }
    }

    // ── 配置本身坏了：不许当成「凭据不对」 ──
    // 先判配置再判凭据，顺序有意义：配置坏时，任何凭据都不该被判「对」或「错」，
    // 因为「对」和「错」这两个判断本身都不成立。
    const configured = checkConfigured()
    if (!configured.ok) {
      return { verdict: 'deny', code: 'bad-config', reason: configured.reason }
    }

    // ── 会话 token（最便宜，先试）──
    const cookieToken = readCookie(req, SESSION_COOKIE)
    if (cookieToken !== '' && looksLikeSessionToken(cookieToken)) {
      const session = store.verify(cookieToken)
      if (session.ok) {
        return { verdict: 'allow', via: 'session', expiresAt: session.expiresAt }
      }
    }

    // ── 其他三路需要凭据。到这一步还没凭据 → no-credential，不记失败 ──
    const credential = input?.credential ?? {}
    const hasPassword = typeof credential.password === 'string' && credential.password !== ''
    const hasTotp = typeof credential.totp === 'string' && credential.totp !== ''
    const hasSharedToken = typeof credential.sharedToken === 'string' && credential.sharedToken !== ''

    if (!hasPassword && !hasTotp && !hasSharedToken) {
      // 一个连凭据都没带的请求不算「尝试失败」：浏览器预检、探针、以及
      // 刚打开页面还没登录的那一次都会落在这里。把它记成失败，
      // 会让正常用户在第 1 分钟就被自己的刷新锁在门外。
      return { verdict: 'deny', code: 'no-credential', reason: '请求没带任何凭据' }
    }

    // ── 锁定检查：放在所有凭据校验之前 ──
    // 锁定期内即使口令正确也拒（验收原话）。放在后面就变成「先算完 85ms 的 scrypt
    // 再告诉你被锁了」——既是白烧 CPU，也给了「锁没锁」一个耗时旁路。
    const source = sourceOf(req)
    const gate = limiter.check(source)
    if (!gate.ok) {
      return {
        verdict: 'deny',
        code: 'locked',
        retryAfterSec: gate.retryAfterSec,
        reason: `失败次数超限，锁定至 ${new Date(gate.lockedUntil).toISOString()}`,
      }
    }

    // ── 共享令牌 ──
    if (hasSharedToken) {
      const result = verifySharedToken(credential.sharedToken, auth.sharedTokenHash)
      if (result.ok) {
        limiter.recordSuccess(source)
        return { verdict: 'allow', via: 'shared-token' }
      }
      if (result.code === 'bad-config') {
        return { verdict: 'deny', code: 'bad-config', reason: result.reason }
      }
      return failWithLock(source, result.reason)
    }

    // ── 口令（TOTP 模式下作为第一因子） ──
    if (auth.mode === 'password' || auth.mode === 'totp') {
      if (!hasPassword) {
        return failWithLock(source, '缺口令')
      }
      const result = verifyPassword(credential.password, auth.passwordHash)
      if (!result.ok) {
        if (result.code === 'bad-config') {
          return { verdict: 'deny', code: 'bad-config', reason: result.reason }
        }
        return failWithLock(source, result.reason)
      }
      // 口令对了。密码模式到此为止；TOTP 模式还要第二因子。
      if (auth.mode === 'password') {
        limiter.recordSuccess(source)
        return { verdict: 'allow', via: 'password' }
      }
      // ── 两因子：口令对、码也要对 ──
      // 刻意**不**在这里 recordSuccess：第二因子还没过。
      // 也刻意不在口令阶段单独记失败 —— 否则「口令对但码错」会被记成口令失败，
      // 而那不是事实。
      if (!hasTotp) {
        return failWithLock(source, '缺 TOTP 码')
      }
      // 凭据校验不许有任何异常冒到 HTTP 层。
      //
      // 为什么必须包：verifyTotp 里做 HMAC、base32 解码、BigInt 转换，任何一步都可能抛
      // （实测真实发生过一次：counter 为负时 `writeBigUInt64BE(-1n)` 抛 RangeError）。
      // 那个异常一旦冒到路由层就变成 500 —— 而 500 的语义是「服务器坏了」，
      // 真相是「这个码不对」或「secret 配错了」。两者要人做的事完全不同：
      // 前者让人重试，后者让人去改配置。混成 500 会让人把配置问题当成服务故障查。
      //
      // 兜底判 deny/bad-config 而不是 bad-credential：能抛出来的，多半是 secret
      // 或时间戳这类配置/环境问题，不是「用户打错了码」。判 bad-credential 会
      // 把「配置坏了」记成「有人在试密码」，还会触发限速锁定 —— 那会把运维自己锁在外面。
      let totp
      try {
        totp = verifyTotp(auth.totpSecret, credential.totp, { at: Math.floor(now() / 1000) })
      } catch (error) {
        return {
          verdict: 'deny',
          code: 'bad-config',
          reason: `TOTP 校验异常（按配置问题处理，不计入限速）：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (!totp.ok) {
        if (totp.code === 'bad-config') {
          return { verdict: 'deny', code: 'bad-config', reason: totp.reason }
        }
        return failWithLock(source, totp.reason)
      }
      // 码是对的，但可能是重放：同一个码（或同窗口内更早的码）不许用第二次。
      // 判在这里而不是 verifyTotp 里，因为那是纯函数、不该持有状态。
      const replay = checkAndAdvanceTotpCounter(totp.counter, totp.drift, source)
      if (!replay.ok) {
        // 重放按 bad-credential 记失败：它在语义上就是「凭据无效」，
        // 而且必须计入限速 —— 否则攻击者可以无限次重放同一个已泄露的码。
        return failWithLock(source, replay.reason)
      }
      limiter.recordSuccess(source)
      return { verdict: 'allow', via: 'totp', drift: totp.drift }
    }

    // ── totp 模式下只给了码、没给口令 ──
    // 这一路单列，因为它的正确回应是「还缺第一因子」，不是「码错了」。
    if (auth.mode === 'totp' && hasTotp && !hasPassword) {
      return failWithLock(source, '只有 TOTP 码，缺口令')
    }

    return { verdict: 'deny', code: 'bad-credential', reason: `凭据与 mode=${String(auth.mode)} 不匹配` }
  }

  /**
   * 记一次失败并返回 deny。锁到上限时把 code 换成 locked ——
   * 客户端据此回 429 而不是 401，这两个码在客户端是两条不同的分支。
   * @param {string} source
   * @param {string} reason
   * @returns {object}
   */
  function failWithLock(source, reason) {
    const outcome = limiter.recordFailure(source)
    if (outcome.locked) {
      return {
        verdict: 'deny',
        code: 'locked',
        retryAfterSec: outcome.retryAfterSec,
        reason: `${reason}；失败次数超限，已锁定`,
      }
    }
    return { verdict: 'deny', code: 'bad-credential', reason, remainingAttempts: outcome.remainingAttempts }
  }

  /**
   * 裁决 → HTTP 状态码。
   *
   * `disabled` 与 `exempt` 都映射到 `null`（= 不写响应、放行到下一层）。
   * **这是刻意的**：`disabled` 若回 401，客户端会弹一个要「根本不存在的密码」的框 ——
   * 用户永远填不对，而那看起来像 bug 而不是「没开」。
   *
   * @param {object} decision
   * @returns {number | null}
   */
  function statusFor(decision) {
    switch (decision?.verdict) {
      case 'disabled':
      case 'exempt':
        return null
      case 'allow':
        return null
      case 'deny':
        if (decision.code === 'locked') return 429
        if (decision.code === 'bad-config') return 500
        return 401
      default:
        // 未知裁决当成拒：默认 fail-closed。新增 verdict 时忘了更新这里，
        // 表现是「新状态被拒」，不是「新状态被放行」。
        return 500
    }
  }

  return {
    judge,
    statusFor,
    store,
    limiter,
    /** 供测试与诊断读，不参与判定。 */
    describe() {
      return {
        enabled: auth.enabled === true,
        mode: String(auth.mode ?? 'none'),
        exempt: EXEMPT_PATHS,
        sessions: store.size(),
      }
    },
  }
}
