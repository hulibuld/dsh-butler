/**
 * 出站投递 —— 「一次尝试」的全部逻辑都在这里，且只有三层里的中间那一层。
 *
 * ┌ queue   ：这个 messageId 该不该发（幂等，落盘）
 * ├ deliver ：怎么发（分片 / 退避重试 / 判成败）    ← 本文件
 * └ adapters：每家平台的报文长什么样（纯函数，不碰网络）
 *
 * ── 为什么这里一个定时器都没有 ──────────────────────────────────
 *
 * 「等 2 秒再试」有两种写法：`setTimeout` 和 `await sleep(2000)`。
 * 前者是排程，后者是让步 —— 而**注入 sleep** 让测试能在零耗时里把整条退避序列跑完，
 * 也让这套逻辑没有任何常驻定时器（本仓库的零轮询铁律，见 docs/IM接入.md §0）。
 * 唯一的计时器在 http.js 的请求超时里，那是单次请求的属性，不是周期性任务。
 *
 * ── ok:true 的语义只有一种 ──────────────────────────────────────
 *
 * `ok:true` = **每一片都真的发出去了，且平台回了成功判据**。
 * 没有第二种含义，所以：
 *   · dry-run 不返回 ok:true（它没发，返回 ok:false + code 'E_DRY_RUN' + 待发的 plan）
 *   · 「请求发出去了但平台说失败」不返回 ok:true（adapters 的 normalizeResult 说了算）
 *   · 「只发出去一部分」不返回 ok:true（chunks 里会写清哪几片成功）
 * 这三条是本文件最要紧的约定：任何一条松动，日志就会开始骗人。
 *
 * ── 退避为什么是 1×、2×、4× 而没有抖动 ─────────────────────────
 *
 * 抖动（jitter）是为了避免大量客户端同时重试打垮服务端。这里的量级是
 * 「一个公司内部的管家，一次几十条消息」，撞不上；而抖动会让「间隔严格递增」
 * 变成概率事件，测试只能写成范围断言，那就等于没断言。
 * 需要防惊群时再引入抖动，届时把判据改成「区间不重叠」即可。
 */

import { adapterOf, canonicalPlatform } from './adapters/index.js'
import { splitBytes, byteLength } from './bytes.js'
import { defaultRequest } from './http.js'

/** 退避倍数。配置里只有 baseDelayMs，倍数写死 2：1×、2×、4×… */
export const BACKOFF_MULTIPLIER = 2

/**
 * 出站结果码。测试与调用方按它判，不按中文句子。
 */
export const OUTBOUND_CODES = Object.freeze({
  sent: 'outbound-sent',
  deduped: 'outbound-deduped',
  failed: 'outbound-failed',
  /**
   * 发了一半：有片真的发出去了，有片没发出去。**不是失败也不是成功**。
   *
   * 单独一个码的理由与 `partial` 状态同源 —— 混进 `failed` 会让调用方
   * 得出「一条都没发出去、可以放心重来」的结论，而实际用户已经收到开头那几片。
   * 重来（同 messageId）是安全的：queue 会把它当 partial 重进，只补没发的片。
   */
  partial: 'outbound-partial',
  dryRun: 'outbound-dry-run',
  badMessage: 'outbound-bad-message',
  unknownPlatform: 'outbound-unknown-platform',
  buildFailed: 'outbound-build-failed',
  noQueue: 'outbound-no-queue',
})

/**
 * 第 n 次失败之后该等多久。n 从 1 开始。
 * @param {number} attemptIndex 已经失败的次数
 * @param {number} baseDelayMs
 * @returns {number}
 */
export function backoffOf(attemptIndex, baseDelayMs) {
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 0
  if (base === 0) return 0
  const step = Math.max(1, Math.trunc(attemptIndex))
  return base * Math.pow(BACKOFF_MULTIPLIER, step - 1)
}

/**
 * 撤销占位，**失败也不抛**。
 *
 * 两处调用它（拼报文失败、dry-run），而这两处都是「一片都没发」的场合。
 * forget 抛在这里最尴尬：它会把一个本来要返回的「配置错了」变成异常，
 * 调用方于是看不到真正的原因（凭据缺失 / 平台名写错），只看到一句写盘错误。
 * 撤销失败最坏的后果是这条 messageId 留在表里 —— 下次投会 deduped，
 * 而那是**安全方向**（少发一条，不多发一条）。
 *
 * @param {object} queue
 * @param {string} key
 */
function safeForget(queue, key) {
  try {
    queue.forget(key)
  } catch {
    // 刻意静默：撤销是清理动作，它的失败不该盖住调用方真正关心的那条错误。
  }
}

/**
 * 投递一条消息。
 *
 * @param {{
 *   platform: string,
 *   chatType?: string,
 *   to?: string,
 *   chatId?: string,
 *   text: string,
 *   messageId: string,
 *   credential?: object,
 *   atUserIds?: string[],
 *   atAll?: boolean,
 *   msgId?: string,
 * }} message
 * @param {{
 *   queue: object,
 *   request?: Function,
 *   sleep?: (ms: number) => Promise<void>,
 *   now?: () => number,
 *   chunkBytes?: number,
 *   maxAttempts?: number,
 *   baseDelayMs?: number,
 *   dryRun?: boolean,
 *   onWarn?: (message: string) => void,
 * }} deps
 * @returns {Promise<object>}
 */
export async function deliver(message, deps = {}) {
  const msg = message && typeof message === 'object' ? message : {}

  // ── 前置校验：queue 的三个方法都得有 ────────────────────────────────
  //
  // 以前只校 `claim`。但 deliver 一路要调 `claim` / `settle` / `forget`，
  // 少任何一个都会在最不巧的位置抛 TypeError —— 而那时**可能已经发出去了几片**。
  // 抛在发送之后，调用方拿到的是异常而不是「发了一半」这个事实，于是无从判断
  // 该不该重发。所以三个一起校，缺任一就在发之前拒掉。
  const queue = deps.queue
  const missing = ['claim', 'settle', 'forget'].filter((name) => !queue || typeof queue[name] !== 'function')
  if (missing.length > 0) {
    return {
      ok: false,
      code: OUTBOUND_CODES.noQueue,
      message: `出站队列缺少 ${missing.join(' / ')}：没有完整的幂等表就不能保证「同一个 messageId 只发一次」，拒绝发送（一片都没发）`,
      missing,
      sent: 0,
    }
  }

  const requestedPlatform = typeof msg.platform === 'string' ? msg.platform.trim() : ''
  const adapter = adapterOf(requestedPlatform)
  if (adapter.ok !== true) {
    return { ok: false, code: OUTBOUND_CODES.unknownPlatform, message: adapter.message, platform: requestedPlatform }
  }

  const text = typeof msg.text === 'string' ? msg.text : ''
  if (text === '') {
    return { ok: false, code: OUTBOUND_CODES.badMessage, message: '出站正文为空：不发空消息', platform: adapter.name }
  }
  const messageId = typeof msg.messageId === 'string' ? msg.messageId.trim() : ''
  if (messageId === '') {
    return {
      ok: false,
      code: OUTBOUND_CODES.badMessage,
      message: '出站缺 messageId：没有幂等键，重试就会变成重复推送',
      platform: adapter.name,
    }
  }

  const chatType = typeof msg.chatType === 'string' ? msg.chatType.trim() : ''
  const to = typeof msg.to === 'string' ? msg.to.trim() : ''
  // chatId 只进幂等键，不参与投递（投递目标是 to）。缺省时退回 to，让键仍然稳定。
  const chatId = typeof msg.chatId === 'string' && msg.chatId !== '' ? msg.chatId : to

  // ── 幂等占位：在**发之前**。宁可漏发也不重发（见 queue.js 文件头）──
  //
  // `resumed === true` 表示上一次发了一半（partial）。这时 `doneChunks`
  // 列出已经成功的片，本轮的循环要跳过它们 —— 不跳就会把开头那几片再发一遍，
  // 用户收到重复内容，比缺后半条更让人困惑。
  // ── claim 调用点自己也要 try ────────────────────────────────────────
  //
  // `createOutbox` 返回的 claim 已经自带 try/catch（见 queue.js 的 guardMethod），
  // 但 deliver 收的 queue 是**注入的**：测试夹具、未来的 Redis 版、以及
  // 「磁盘满在最外层抛」这种真实情形都不保证同样健壮。异常从这里穿出去，
  // 到 HTTP handler 就是 500 —— 而「发不出去」的正确形状是结构化失败。
  let claimed
  try {
    claimed = queue.claim({ platform: adapter.name, chatId, messageId })
  } catch (error) {
    return {
      ok: false,
      code: 'outbound-claim-failed',
      message: `幂等表占位失败（${error instanceof Error ? error.message : String(error)}）：这一条没有发送`,
      platform: adapter.name,
      messageId,
      chatId,
      sent: 0,
    }
  }
  if (!claimed || typeof claimed !== 'object') {
    return {
      ok: false,
      code: OUTBOUND_CODES.noQueue,
      message: '幂等表 claim 没有返回结果：没有占到位就不能发，拒绝发送',
      platform: adapter.name,
      messageId,
      chatId,
      sent: 0,
    }
  }
  if (claimed.ok !== true) {
    return {
      ok: false,
      code: claimed.code === 'deduped' ? OUTBOUND_CODES.deduped : OUTBOUND_CODES.failed,
      deduped: claimed.code === 'deduped',
      message: claimed.reason,
      platform: adapter.name,
      messageId,
      chatId,
      sent: 0,
      previous: claimed.entry,
    }
  }
  const resumed = claimed.resumed === true
  const alreadyDone = Array.isArray(claimed.doneChunks) ? claimed.doneChunks : []

  const chunkBytes = Number.isFinite(deps.chunkBytes) && deps.chunkBytes > 0 ? Math.floor(deps.chunkBytes) : 4000
  // 一片的上限取「配置」与「平台」的较小值：配置调大不能突破平台硬限。
  const limit = Math.min(chunkBytes, adapter.maxBytes)
  const pieces = splitBytes(text, limit)

  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const stamp = String(Math.trunc(now()))

  /** 每片的请求形状先全算出来：拼不出来就是配置错，一片都不该发。 */
  const planned = []
  for (let index = 0; index < pieces.length; index += 1) {
    const built = adapter.buildPayload(pieces[index], {
      chatType,
      to,
      credential: msg.credential,
      timestamp: stamp,
      atUserIds: msg.atUserIds,
      atAll: msg.atAll,
      msgId: msg.msgId,
      msgSeq: index + 1,
    })
    if (built.ok !== true) {
      // 拼不出来时**撤销占位**：这条没发出去，也不该在表里留下「终态」，
      // 否则修好配置后同一个 messageId 会被永久 deduped 挡掉，
      // 而报出来的理由是「已经发过了」—— 与实际相反。
      safeForget(queue, claimed.key)
      return {
        ok: false,
        code: OUTBOUND_CODES.buildFailed,
        message: built.message,
        platform: adapter.name,
        messageId,
        chatId,
        sent: 0,
        chunkCount: pieces.length,
        failedChunk: index,
        detailCode: built.code,
      }
    }
    planned.push(built.request)
  }

  // ── dry-run：一个请求都不发 ─────────────────────────────────────
  if (deps.dryRun === true) {
    safeForget(queue, claimed.key)
    return {
      ok: false,
      dryRun: true,
      code: OUTBOUND_CODES.dryRun,
      message: `dry-run：没有发出任何请求（待发 ${planned.length} 片，共 ${byteLength(text)} 字节）`,
      platform: adapter.name,
      messageId,
      chatId,
      sent: 0,
      chunkCount: planned.length,
      plan: planned,
    }
  }

  const request = typeof deps.request === 'function' ? deps.request : defaultRequest
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((done) => setTimeout(done, ms))
  const maxAttempts = Number.isInteger(deps.maxAttempts) && deps.maxAttempts > 0 ? deps.maxAttempts : 3
  const baseDelayMs = Number.isFinite(deps.baseDelayMs) && deps.baseDelayMs >= 0 ? deps.baseDelayMs : 0

  const chunks = []
  const waits = []
  let failed = null
  // 本轮新发出去的片。与 alreadyDone 合并后才是「已成功」的全集 ——
  // 收口时交给 settle，由它决定 sent / partial / failed。
  const sentThisRun = []

  for (let index = 0; index < planned.length; index += 1) {
    // partial 重进：这一片上次已经发出去了，跳过。**不算进 sentThisRun**（不是这一轮的功），
    // 也不发请求 —— 发一次就是用户收到重复内容。
    if (alreadyDone.includes(index)) {
      chunks.push({ index, bytes: byteLength(pieces[index]), ok: true, skipped: true, code: '0', message: '上一次已发出，本次跳过' })
      continue
    }

    const body = planned[index]
    let last = null
    let attempt = 0

    while (attempt < maxAttempts) {
      attempt += 1
      let response
      try {
        response = await request(body)
      } catch (error) {
        last = {
          ok: false,
          code: 'E_OUTBOUND_HTTP',
          message: '出站请求失败（传输层）：' + (error instanceof Error ? error.message : String(error)),
          retryable: true,
        }
        response = null
      }
      if (response !== null) last = adapter.normalizeResult(response)

      if (last.ok === true) break
      // 明确不可重试（如 key 失效、内容非法）：再试三次只会让日志更脏。
      if (last.retryable === false) break
      if (attempt >= maxAttempts) break

      const wait = backoffOf(attempt, baseDelayMs)
      waits.push(wait)
      if (wait > 0) await sleep(wait)
    }

    if (last === null || last.ok !== true) {
      chunks.push({
        index,
        bytes: byteLength(pieces[index]),
        ok: false,
        code: last ? last.code : 'E_OUTBOUND_NO_RESULT',
        message: last ? last.message : '没有任何响应',
        attempts: attempt,
      })
      failed = { index, code: last ? last.code : 'E_OUTBOUND_NO_RESULT', message: last ? last.message : '没有任何响应', attempts: attempt }
      break
    }

    chunks.push({ index, bytes: byteLength(pieces[index]), ok: true, code: '0', message: last.message, messageId: last.messageId, attempts: attempt })
    sentThisRun.push(index)
  }

  const sentCount = chunks.filter((item) => item.ok === true).length
  // 跨轮次的已成功全集：上一轮的 + 这一轮的。
  const doneChunks = [...alreadyDone, ...sentThisRun].filter((item, i, all) => all.indexOf(item) === i).sort((a, b) => a - b)

  // ── 收口（F2 的修法）。三态，不是两态：──────────────────────────────
  //
  //   全成功                     → sent
  //   有片成功、也有片失败       → **partial**（可重进，只补剩下那些）
  //   一片都没成功               → failed
  //
  // 把「有片成功」和「一片没成功」混成一个 failed，就是 F2：
  // 用户收到开头几片，系统却说「发失败了」，之后再触发一律回「已经发过了」。
  //
  // settle 在下面用 try 包住：它内部已经 try 过落盘，但这里再包一层是因为
  // 换掉的 queue 实现（测试夹具、未来的 Redis 版）不保证同样健壮。
  // 写失败不影响「已经发出去了几片」这个事实，只影响下次能不能自动补发。
  const settleResult = (() => {
    try {
      return queue.settle(claimed.key, failed === null
        ? { ok: true, code: '0', message: 'ok', doneChunks: doneChunks.length > 0 ? doneChunks : planned.map((_, i) => i) }
        : { ok: false, code: failed.code, message: failed.message, doneChunks })
    } catch (error) {
      return {
        ok: false,
        status: 'write-failed',
        message: `幂等表写不进去（${error instanceof Error ? error.message : String(error)}）：**这一轮的发送可能已经发生**，幂等记录没落盘，请人工核对后再决定是否重发。`,
      }
    }
  })()
  const settleFailed = settleResult && settleResult.ok === false

  // ── 收口写失败：整条不算成功 ──────────────────────────────────────
  //
  // 这一支不常见但必须单列。消息**可能真的发出去了**，可是幂等表没写下来 ——
  // 于是「下次重试会不会重复发」这个问题无法回答。返回 ok:true 就是在说
  // 「这条处理完了」，而调用方据此不会再查；第二天重启，那条 messageId
  // 在表里根本不存在，于是一次正常重试变成用户收到第二条。
  //
  // 所以判 ok:false（契约要求「异常收敛成 ok:false + code」），
  // 并把「发送可能已发生」写进 message —— 那句话是给人看的处理指引，
  // 不是修辞：读到它的人该去核对平台的发送记录，而不是直接重发。
  if (settleFailed) {
    return {
      ok: false,
      code: 'outbound-settle-failed',
      resumeUnsafe: true,
      platform: adapter.name,
      messageId,
      chatId,
      sent: sentCount,
      sentThisRun: sentThisRun.length,
      doneChunks,
      chunkCount: planned.length,
      settleFailed: true,
      settleMessage: settleResult.message,
      message: `${settleResult.message}（本轮实际发出去 ${sentCount}/${planned.length} 片）`,
      waits,
      chunks,
    }
  }

  if (failed !== null) {
    // 有片成功 → partial；一片都没成功 → failed。这两个码对调用方的含义完全不同：
    // partial 表示「重试是安全的，而且会只补剩下的」；failed 表示「整条没出去」。
    const partial = sentCount > 0
    return {
      ok: false,
      code: partial ? OUTBOUND_CODES.partial : OUTBOUND_CODES.failed,
      partial,
      resumed,
      message: partial
        ? `第 ${failed.index + 1}/${planned.length} 片发送失败（${failed.code}）：${failed.message}。已发出 ${sentCount} 片；同一个 messageId 再投一次只会补剩下的 ${planned.length - sentCount} 片`
        : `第 ${failed.index + 1}/${planned.length} 片发送失败（${failed.code}）：${failed.message}。一片都没发出去`,
      detailCode: failed.code,
      platform: adapter.name,
      messageId,
      chatId,
      sent: sentCount,
      sentThisRun: sentThisRun.length,
      doneChunks,
      chunkCount: planned.length,
      unsent: planned.length - sentCount,
      waits,
      chunks,
    }
  }

  return {
    ok: true,
    code: OUTBOUND_CODES.sent,
    resumed,
    message: resumed
      ? `补发完成：共 ${planned.length} 片，其中本轮补了 ${sentThisRun.length} 片，共 ${byteLength(text)} 字节`
      : `已发出 ${planned.length} 片，共 ${byteLength(text)} 字节`,
    platform: adapter.name,
    messageId,
    chatId,
    sent: sentCount,
    sentThisRun: sentThisRun.length,
    doneChunks,
    chunkCount: planned.length,
    waits,
    chunks,
  }
}

export { byteLength, canonicalPlatform, splitBytes }
