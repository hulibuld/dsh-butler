/**
 * 入站去重 —— 两张**互不合成**的存储。
 *
 * ── 为什么是两张表，而不是一张 "seen" 集合 ─────────────────────────────
 *
 * `message_id` 与 `nonce` 看起来都是"见过没有"，但它们防的攻击不是同一类，
 * 而且判据的形状相反。合成一张表之后，出问题时没法归因：
 *
 *   message_id 表   防「平台重投」与「重启后原样重放同一条」
 *                   命中 → **丢弃这条消息**（它是重复的，不是攻击）
 *                   满了 → 按时间淘汰最旧（这是缓存语义）
 *
 *   nonce 表        防「同一次合法请求被截获后改用另一个 message_id 再发一次」
 *                   命中 → **拒绝这个请求**（它是一次重放尝试，不是重复投递）
 *                   满了 → **拒绝新请求**（这是安全表，淘汰旧条目等于给攻击者
 *                          一条「把旧 nonce 挤出去再重放」的路径）
 *
 * 一个"满了淘汰最旧"对一个"满了必须拒绝"—— 这两种语义塞进同一个 Map，
 * 必然有一边是错的。而错的那一边不会报错，只会静默失效。
 *
 * ── 两张表的窗口也不同 ───────────────────────────────────────────────
 *
 *   平台重投窗口：飞书 3 秒、企微三次重试、钉钉有重试窗口 —— 都在秒级到分钟级。
 *     message_id 表按**条数**限（512 条），因为它要覆盖一天的正常流量。
 *
 *   nonce 表的窗口必须**≤ 签名时间窗**（SIGN_WINDOW_MS = 5 分钟）：
 *     超过 5 分钟的 nonce 本来就会因时间戳被拒（见 sign.js 的 checkTimestamp），
 *     存着纯属浪费内存。所以它按**时间**限，不按条数。
 *
 * ── 持久化的是 message_id 表，不持久化 nonce 表 ───────────────────────
 *
 * message_id 表要跨重启活下来：平台可能在重启那一瞬间重投，而进程内表已经清空 ——
 * 那条消息会被当成新的再跑一遍（用户看到同一条消息触发两次）。
 *
 * nonce 表**刻意不持久化**：它只覆盖 5 分钟窗口，而一次重启要跨过那个窗口才会丢数据；
 * 更要紧的是，把它写盘会让「启动时载入」这一步把一个可能已经过期的表带进来，
 * 那比空表更危险（以为在防，实际防的是昨天）。
 * 重启后的 5 分钟内，重放防护由 message_id 表（已持久化）+ 时间戳窗口共同承担。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** message_id 表的默认条数上限：最近 512 条。按每天几百条的量，够覆盖一天的重投窗口。 */
export const DEFAULT_DEDUPE_LIMIT = 512

/** nonce 表的默认条数上限。满了**拒绝新请求**，不淘汰旧的（理由见文件头）。 */
export const DEFAULT_NONCE_LIMIT = 4096

/** 去重存档文件名。与 settings.json / org.json 同级，都在 `butler/` 下。 */
export const DEDUPE_FILE_NAME = 'im-dedupe.json'

/**
 * 存档路径。`workOrderRoot` 是 `$DSH_HOME/butler/work_orders`，
 * 与 `settings.json`（src/core/settings.js:19）、`org.json`（src/knowledge/org-source.js）
 * 走同一条推导：`dirname(workOrderRoot)`。
 *
 * **不新拼字面量**：一处拼错就是"写到另一个目录去了"，而那种错不会报错，
 * 只会表现为"重启后去重没生效"。
 *
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function dedupePath(workOrderRoot) {
  const root = typeof workOrderRoot === 'string' ? workOrderRoot.trim() : ''
  if (root === '') return ''
  return join(dirname(root), DEDUPE_FILE_NAME)
}

/**
 * 造一个去重器。
 *
 * 两个模式：
 *   内存模式（默认）—— `persistPath` 为空。进程内有效，重启即忘。
 *   持久模式       —— 传 `persistPath`。启动时载入，每次占位后落盘。
 *
 * 落盘失败**不让入站请求失败**：去重是优化，不是正确性前提。
 * 失败就退回内存并 warn —— 一次磁盘满不应该让 IM 全线不可用。
 *
 * @param {{
 *   limit?: number,
 *   nonceLimit?: number,
 *   persistPath?: string,
 *   now?: () => number,
 *   onWarn?: (message: string) => void,
 * }} [options]
 * @returns {{
 *   seen: (key: string) => boolean,
 *   remember: (key: string) => boolean,
 *   forget: (key: string) => void,
 *   size: () => number,
 *   clear: () => void,
 *   keyOf: (platform: string, chatId: string, messageId: string) => string,
 *   nonceKeyOf: (platform: string, nonce: string) => string,
 *   rememberNonce: (platform: string, nonce: string) => { ok: boolean, code: string, reason: string },
 *   nonceSize: () => number,
 *   persisted: boolean,
 *   state: () => { messages: number, nonces: number, path: string },
 * }}
 */
export function createDedupe(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_DEDUPE_LIMIT
  const nonceLimit = Number.isInteger(options.nonceLimit) && options.nonceLimit > 0
    ? options.nonceLimit
    : DEFAULT_NONCE_LIMIT
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {}

  const persistPath = typeof options.persistPath === 'string' ? options.persistPath.trim() : ''
  const persisted = persistPath !== ''

  /** @type {Map<string, true>} message_id 表：保插入序，满了按顺序淘汰。 */
  const seen = new Map()
  /** @type {Map<string, number>} nonce 表：key → 写入时刻（毫秒）。满了拒绝新条目。 */
  const nonces = new Map()

  /**
   * 去重键。三段拼接，用不可见字符分隔（\u0000 不会出现在任何一家平台的 id 里），
   * 免得 `a` + `bc` 与 `ab` + `c` 拼成同一个键。
   *
   * @param {string} platform
   * @param {string} chatId
   * @param {string} messageId
   * @returns {string}
   */
  const keyOf = (platform, chatId, messageId) =>
    [String(platform ?? ''), String(chatId ?? ''), String(messageId ?? '')].join('\u0000')

  /**
   * nonce 表的键。**只按 platform + nonce**，不带时间戳：
   * 同一个 nonce 即使配一个新的时间戳（仍在 5 分钟窗内）也是重放。
   *
   * @param {string} platform
   * @param {string} nonce
   * @returns {string}
   */
  const nonceKeyOf = (platform, nonce) => [String(platform ?? ''), String(nonce ?? '')].join('\u0000')

  /**
   * 启动时载入存档。
   *
   * 读坏了就当空表（不抛）：一个坏文件不该让 IM 装不上。
   * 但**留一条 warn** —— "读坏了"和"还没存过"长得一样，不说一声就会以为在防。
   */
  const load = () => {
    if (!persisted) return
    if (!existsSync(persistPath)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(persistPath, 'utf8'))
    } catch (error) {
      onWarn('IM 去重存档读不动（当作空表）：' + (error instanceof Error ? error.message : String(error)))
      return
    }
    const keys = parsed && Array.isArray(parsed.messageKeys) ? parsed.messageKeys : []
    // 只收字符串，且按上限截断（存档可能来自一个 limit 更大的旧版本）。
    const kept = keys.filter((item) => typeof item === 'string' && item !== '').slice(-limit)
    for (const key of kept) seen.set(key, true)
  }

  /**
   * 落盘。**失败只 warn，不抛。**
   *
   * 写的是 `{ version, savedAt, messageKeys }`，只存 message_id 表的键。
   * 不存 nonce（理由见文件头最后一段）。
   */
  const save = () => {
    if (!persisted) return
    const payload = {
      version: 1,
      savedAt: new Date(now()).toISOString(),
      // 只写键不写时间：message_id 表的淘汰判据是插入序，不是时间。
      messageKeys: [...seen.keys()],
    }
    try {
      mkdirSync(dirname(persistPath), { recursive: true })
      writeFileSync(persistPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    } catch (error) {
      // 落盘失败不让入站失败：这一次的键仍在内存里，只是重启后会忘。
      onWarn('IM 去重存档写不进去（本次退回纯内存）：' + (error instanceof Error ? error.message : String(error)))
    }
  }

  const has = (key) => seen.has(key)

  /**
   * 占位 message_id。返回 **true = 这次是新的**（继续处理），false = 重复（丢弃）。
   *
   * 判断与写入在同一次同步调用里完成 —— 中间没有 await，所以不存在两条回调
   * 同时通过检查的窗口。
   *
   * @param {string} key
   * @returns {boolean}
   */
  const remember = (key) => {
    if (seen.has(key)) return false
    seen.set(key, true)
    // 超上限删最旧的一条。while 而不是 if：limit 被改小过的话一次要多删几条。
    while (seen.size > limit) {
      const oldest = seen.keys().next()
      if (oldest.done === true) break
      seen.delete(oldest.value)
    }
    save()
    return true
  }

  /**
   * 占位 nonce。**返回的是判定结果，不是布尔** —— 因为它有三种结局，
   * 而三种要回不同的东西：
   *
   *   ok:true            新 nonce，继续走
   *   code:'nonce-replay' 这个 nonce 在窗口内见过 —— **拒绝这个请求**
   *   code:'nonce-full'   nonce 表满了 —— **拒绝这个请求**（不淘汰旧的）
   *
   * 为什么满要拒：淘汰旧条目等于给攻击者一条「把旧 nonce 挤出去再重放」的路径。
   * 这条容易写反，因为「满了就淘汰最旧」是缓存的本能写法，而这里是安全表。
   *
   * 为什么按时间清而不是按条数淘汰：窗口必须 ≤ 签名时间窗（5 分钟）。
   * 超过窗口的 nonce 本来就会因时间戳被拒，留着没用。
   *
   * @param {string} platform
   * @param {string} nonce
   * @param {{ windowMs: number }} spec 必传 —— 窗口由签名层定，不在这里另设默认值
   * @returns {{ ok: true } | { ok: false, code: 'nonce-replay'|'nonce-full', reason: string }}
   */
  const rememberNonce = (platform, nonce, spec) => {
    const windowMs = Number.isInteger(spec?.windowMs) && spec.windowMs > 0 ? spec.windowMs : 0
    const at = now()

    // 先清过期的：这是"按时间窗口"的语义，不是"按条数淘汰"。
    for (const [key, stamp] of nonces) {
      if (at - stamp <= windowMs) break // Map 保插入序 = 时间序，遇到第一个未过期的就停
      nonces.delete(key)
    }

    const key = nonceKeyOf(platform, nonce)
    if (nonces.has(key)) {
      return {
        ok: false,
        code: 'nonce-replay',
        reason: `这个 nonce 在 ${Math.round(windowMs / 1000)} 秒窗口内已经用过一次：同一次合法请求被重放了`,
      }
    }
    if (nonces.size >= nonceLimit) {
      return {
        ok: false,
        code: 'nonce-full',
        reason: `nonce 表已满（${nonceLimit} 条）：**不淘汰旧条目**，请调大 nonceLimit 或排查异常流量`,
      }
    }
    nonces.set(key, at)
    return { ok: true }
  }

  /**
   * 一次入站请求的**完整去重判定** —— 把二维判定表收在一处。
   *
   * ── 为什么必须合起来判，不能"nonce 命中就拒" ──────────────────────────
   *
   * 平台重投有两种形态：
   *   ① **原样重发**：同 nonce、同 message_id、同 timestamp（飞书超时重试用这种）
   *   ② **重新签名后重发**：新 nonce、新 timestamp、同 message_id
   *
   * 如果 nonce 命中就 400，形态 ① 会被判成攻击 → **正常消息被丢**。
   * 而丢消息比"重复触发一次"严重得多：前者用户以为系统坏了，后者只是多跑一次。
   *
   * 所以判据是组合的 —— 只有「nonce 旧 而 message_id 新」才是重放：
   * 攻击者截获一次合法请求，改掉 message_id 想让它被当成新消息。
   *
   *   nonce  message_id  结论
   *   新     新           正常，都占位
   *   新     旧           平台重新签名后重投 → 200 deduped
   *   旧     旧           平台原样重投       → 200 deduped
   *   旧     新           **重放攻击**       → deny / replayed
   *
   * 顺序：先算两个 has（只查不写），再按上表决定占什么。中间没有 await，
   * 所以不存在两条回调同时通过检查的窗口。
   *
   * @param {{ platform: string, chatId: string, messageId: string, nonce: string, windowMs: number }} spec
   * @returns {{ action: 'accept' } | { action: 'dedupe', reason: string } | { action: 'deny', code: 'nonce-replay'|'nonce-full', reason: string }}
   */
  const judgeInbound = (spec) => {
    const platform = String(spec?.platform ?? '')
    const messageId = String(spec?.messageId ?? '')
    const nonce = String(spec?.nonce ?? '')
    const windowMs = Number.isInteger(spec?.windowMs) && spec.windowMs > 0 ? spec.windowMs : 0

    const msgKey = keyOf(platform, spec?.chatId, messageId)
    const messageSeen = seen.has(msgKey)

    // nonce 为空 = 该平台协议里没有 nonce（钉钉）或客户端没给。
    // 这时重放防护只靠 message_id + 签名时间窗（写在 docs/IM接入.md）。
    let nonceSeen = false
    if (nonce !== '') {
      const at = now()
      // 先清过期：窗口必须 ≤ 签名时间窗，过期的本来就进不来。
      for (const [key, stamp] of nonces) {
        if (at - stamp <= windowMs) break
        nonces.delete(key)
      }
      nonceSeen = nonces.has(nonceKeyOf(platform, nonce))
    }

    // 判定表：旧 nonce + 新 message_id 才是重放。
    if (nonceSeen && messageSeen === false) {
      return {
        action: 'deny',
        code: 'nonce-replay',
        reason: `这个 nonce 在 ${Math.round(windowMs / 1000)} 秒窗口内用过，但 message_id 是新的：同一次合法请求被重放了`,
      }
    }
    if (messageSeen) {
      return { action: 'dedupe', reason: '这条 message_id 已经处理过（平台重投）' }
    }

    // 到这里是"新的"，两个表都占位。nonce 表满要拒，不淘汰旧条目。
    if (nonce !== '') {
      if (nonces.size >= nonceLimit) {
        return {
          action: 'deny',
          code: 'nonce-full',
          reason: `nonce 表已满（${nonceLimit} 条）：**不淘汰旧条目**，请调大 nonceLimit 或排查异常流量`,
        }
      }
      nonces.set(nonceKeyOf(platform, nonce), now())
    }
    seen.set(msgKey, true)
    while (seen.size > limit) {
      const oldest = seen.keys().next()
      if (oldest.done === true) break
      seen.delete(oldest.value)
    }
    save()
    return { action: 'accept' }
  }

  const forget = (key) => {
    seen.delete(key)
    save()
  }

  load()

  return {
    seen: has,
    remember,
    forget,
    size: () => seen.size,
    clear: () => {
      seen.clear()
      nonces.clear()
      save()
    },
    keyOf,
    nonceKeyOf,
    judgeInbound,
    rememberNonce,
    nonceSize: () => nonces.size,
    persisted,
    state: () => ({ messages: seen.size, nonces: nonces.size, path: persistPath }),
  }
}
