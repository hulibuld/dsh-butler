/**
 * 出站队列的幂等表 —— 一张**落盘**的表，判据是「同一条 messageId 只发一次」。
 *
 * ── 为什么这张表必须落盘（本仓库 F1 的直接教训）────────────────────
 *
 * F1 是「去重只在内存里，重启可重放」：进程重启后内存表清空，同一条消息被当成新的、
 * 再跑一遍。入站侧已经在 src/im/dedupe.js 修过一次（那个文件头写了三页为什么）。
 * 出站这一侧的重犯后果更难看：入站重放只是多跑一次干活，出站重放是**用户收到两条一样的消息**，
 * 而且是在重启之后的几秒内 —— 用户刚看到进程起来，紧接着就收到重复推送。
 *
 * 所以这里的强度完全照 dedupe.js：
 *   · 启动时 load，读坏了当空表（不抛）但**留一条 warn**
 *   · 每次占位后 save，落盘失败只 warn 不抛（一次磁盘满不该让 IM 全线不能发）
 *   · 判断与占位在同一次同步调用里完成，中间没有 await
 *
 * ── 与 dedupe.js 的一处**刻意的不同**：淘汰只动终态条目 ─────────────
 *
 * dedupe 的 message_id 表是纯缓存：满了按插入序淘汰最旧，被淘汰的键下次可以被重新处理。
 * 出站不能这么干 —— 淘汰一条 `pending`（正在发）的键，等于给「重启后重发」开了一条路，
 * 而那正是 F1。所以本表只在**终态**（sent / failed）里淘汰最旧的；
 * 全部在飞时宁可拒绝新条目并报满，也不挤掉一条在飞的。
 *
 * 这与 dedupe.js 的 nonce 表是同一个判断（「满了必须拒绝」），而不是 message_id 表的判断。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 默认保留多少条終态记录。按每天几百条的量，够覆盖一天的重启窗口。 */
export const DEFAULT_OUTBOX_LIMIT = 512

/** 存档文件名。与 settings.json / org.json / im-dedupe.json 同级，都在 `butler/` 下。 */
export const OUTBOX_FILE_NAME = 'im-outbox.json'

/**
 * 存档路径。与 dedupe.js 的 dedupePath 走同一条推导：`dirname(workOrderRoot)`。
 * 不新拼字面量 —— 一处拼错就是「写到另一个目录去了」，而那种错不会报错，
 * 只表现为「重启后幂等没生效」。
 *
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function outboxPath(workOrderRoot) {
  const root = typeof workOrderRoot === 'string' ? workOrderRoot.trim() : ''
  if (root === '') return ''
  return join(dirname(root), OUTBOX_FILE_NAME)
}

/** 终态：这两态可以被淘汰，也允许「同一个 key 再来一次」被判成 deduped。 */
const TERMINAL = new Set(['sent', 'failed'])

/**
 * `partial` —— 分片投递发了一半的中间态。**不是终态**。
 *
 * ── 为什么必须有这一态（F2 的根因）──────────────────────────────
 *
 * 原来只有两态：`ok:true → sent` / 否则 `failed`。而 `failed` 是终态，
 * 于是「3 片里第 0 片发出去了、第 1 片超时」这条消息会永久 deduped：
 * 用户再触发一次，系统回「这条已经发过了」—— 而他实际只收到三分之一的正文。
 *
 * 更讽刺的是，`forget()` 的存在本身就说明当时的作者知道「终态会封死」：
 * dry-run 与拼报文失败都特意撤销了占位。但「发了一半」这个场景没被想到，
 * 因为它在收口代码里和「一片都没发出去」合并成了同一个 `failed`。
 *
 * ── 为什么 partial 记 doneChunks 而不是只记状态 ─────────────────
 *
 * 允许重进但不记「哪几片发过了」，重进就会从第 0 片重新发 ——
 * 用户收到**重复内容**。那比「缺后半条」更让人困惑：缺了还能补，
 * 重复了他会以为系统疯了。所以 partial 必须带着已成功片的序号一起落盘。
 */
export const PARTIAL_STATUS = 'partial'

/** 合法的持久化状态。读盘时不在册的一律按 sent 收起（见 load）。 */
const KNOWN_STATUS = new Set(['pending', 'sent', 'failed', PARTIAL_STATUS])

/**
 * 把 doneChunks 收敛成干净的升序整数数组。
 * 只留非负整数、去重、排序 —— 存档可能被手改过，脏值会让「跳片」判断失效，
 * 而失效的表现是「某一片既没发也没记」，正好是最难查的那种。
 *
 * @param {unknown} value
 * @returns {number[]}
 */
function normalizeChunks(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (!Number.isInteger(item) || item < 0) continue
    if (!out.includes(item)) out.push(item)
  }
  return out.sort((a, b) => a - b)
}

/**
 * 造一个出站幂等表。
 *
 * @param {{
 *   limit?: number,
 *   persistPath?: string,
 *   now?: () => number,
 *   onWarn?: (message: string) => void,
 * }} [options]
 * @returns {{
 *   keyOf: (platform: string, chatId: string, messageId: string) => string,
 *   claim: (spec: { platform: string, chatId: string, messageId: string }) => ({ ok: true, key: string } | { ok: false, code: string, reason: string, entry: object|null }),
 *   settle: (key: string, result: { ok: boolean, code?: string, message?: string }) => void,
 *   get: (key: string) => object|null,
 *   size: () => number,
 *   clear: () => void,
 *   persisted: boolean,
 *   state: () => { entries: number, path: string },
 * }}
 */
export function createOutbox(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_OUTBOX_LIMIT
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {}

  const persistPath = typeof options.persistPath === 'string' ? options.persistPath.trim() : ''
  const persisted = persistPath !== ''

  /** @type {Map<string, object>} 保插入序：淘汰按顺序走。 */
  const entries = new Map()

  /**
   * 幂等键。三段拼接、用 `\u0000` 分隔（不会出现在任何一家平台的 id 里），
   * 免得 `a`+`bc` 与 `ab`+`c` 拼成同一个键。
   *
   * @param {string} platform
   * @param {string} chatId
   * @param {string} messageId
   * @returns {string}
   */
  const keyOf = (platform, chatId, messageId) =>
    [String(platform ?? ''), String(chatId ?? ''), String(messageId ?? '')].join('\u0000')

  /**
   * 启动载入。读坏了当空表（不抛）但留 warn —— 「读坏了」与「还没存过」
   * 长得一模一样，不说一声就会以为在防。
   */
  const load = () => {
    if (!persisted) return
    if (!existsSync(persistPath)) return
    let parsed
    try {
      parsed = JSON.parse(readFileSync(persistPath, 'utf8'))
    } catch (error) {
      onWarn('IM 出站存档读不动（当作空表）：' + (error instanceof Error ? error.message : String(error)))
      return
    }
    const list = parsed && Array.isArray(parsed.entries) ? parsed.entries : []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.key !== 'string' || item.key === '') continue
      const status = typeof item.status === 'string' ? item.status : 'sent'
      entries.set(item.key, {
        key: item.key,
        platform: typeof item.platform === 'string' ? item.platform : '',
        chatId: typeof item.chatId === 'string' ? item.chatId : '',
        messageId: typeof item.messageId === 'string' ? item.messageId : '',
        // 认不出的状态一律当**已发**收起。反方向（当 pending 重发）就是 F1 本身；
        // 宁可少发一条，不多发一条。partial 是认得的状态，按原样载入 —— 它要能被重进。
        status: KNOWN_STATUS.has(status) ? status : 'sent',
        doneChunks: normalizeChunks(item.doneChunks),
        at: typeof item.at === 'string' ? item.at : '',
        code: typeof item.code === 'string' ? item.code : '',
        message: typeof item.message === 'string' ? item.message : '',
      })
    }
    while (entries.size > limit) {
      if (!evictOne()) break
    }
  }

  /** 落盘。失败只 warn，不抛：这一次的键仍在内存里，只是重启后会忘。 */
  const save = () => {
    if (!persisted) return
    const payload = {
      version: 1,
      savedAt: new Date(now()).toISOString(),
      entries: [...entries.values()],
    }
    try {
      mkdirSync(dirname(persistPath), { recursive: true })
      writeFileSync(persistPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    } catch (error) {
      onWarn('IM 出站存档写不进去（本次退回纯内存）：' + (error instanceof Error ? error.message : String(error)))
    }
  }

  /**
   * 淘汰一条**终态**条目。全都是非终态时返回 false —— 不挤在飞的。
   * @returns {boolean}
   */
  const evictOne = () => {
    for (const [key, entry] of entries) {
      if (!TERMINAL.has(entry.status)) continue
      entries.delete(key)
      return true
    }
    return false
  }

  /**
   * 占位。**判断与写入在同一次同步调用里完成**（中间没有 await），
   * 所以不存在两个并发调用同时通过检查的窗口。
   *
   * 四种结局：
   *   ok:true, resumed:false     新的，可以发全部分片
   *   ok:true, resumed:true      上次发了一半（partial）—— **允许重进**，
   *                              `doneChunks` 列出已成功的片序号，调用方只补剩下的
   *   code:'deduped'             已发（sent）或已判死（failed）—— 不再发
   *   code:'outbox-full'         全是非终态且到了上限 —— 拒绝新条目，不挤在飞的
   *
   * ── partial 为什么是「重进」而不是「deduped」────────────────────────
   *
   * 这正是 F2：`partial` 表示「这条没发完」。判它 deduped 等于告诉调用方
   * 「已经发过了」，而用户手里只有开头几百字。重进的代价是要防重复发片，
   * 所以返回值必须带 doneChunks —— 没有它，重进就会把第 0 片再发一遍。
   *
   * ── 为什么把原来的 deduped 分支改成按状态判 ─────────────────────
   *
   * 旧代码是「只要 entries 里有这个 key 就 deduped」。加了 partial 之后，
   * 那个写法会让 partial 也被当成 deduped —— 状态加了但行为没变，是最坏的一种修。
   *
   * @param {{ platform: string, chatId: string, messageId: string }} spec
   * @returns {{ ok: true, key: string, resumed: boolean, doneChunks: number[] }
   *   | { ok: false, code: string, reason: string, entry: object|null }}
   */
  const claim = (spec) => {
    const platform = String(spec?.platform ?? '')
    const chatId = String(spec?.chatId ?? '')
    const messageId = String(spec?.messageId ?? '')

    if (messageId === '') {
      return { ok: false, code: 'no-message-id', reason: '出站缺 messageId：没有幂等键就不发（否则重试会变成重复推送）', entry: null }
    }

    const key = keyOf(platform, chatId, messageId)
    const existing = entries.get(key)

    if (existing) {
      // partial：允许重进，带回已成功的片。占位时间戳刷新，让「刚重进过」可查。
      if (existing.status === PARTIAL_STATUS) {
        existing.at = new Date(now()).toISOString()
        save()
        return { ok: true, key, resumed: true, doneChunks: normalizeChunks(existing.doneChunks) }
      }
      // sent / failed / pending 都是「别再发」。
      // pending 也拦：同进程里两个并发调用，第二个不该把第一条正在发的再发一次。
      return {
        ok: false,
        code: 'deduped',
        reason: `这条 messageId 已经占过位（状态 ${existing.status}）—— 同一个 messageId 只发一次`,
        entry: existing,
      }
    }

    if (entries.size >= limit) {
      // 满了先腾一条终态；腾不出来就拒绝新条目。
      // partial **不在**可腾之列：它还是活的，腾掉就等于让「补发」永远补不上。
      if (evictOne() === false) {
        return {
          ok: false,
          code: 'outbox-full',
          reason: `出站队列已满（${limit} 条，且全在飞/待发）：**不淘汰在飞条目**，请调大 limit 或排查积压`,
          entry: null,
        }
      }
    }

    entries.set(key, {
      key,
      platform,
      chatId,
      messageId,
      status: 'pending',
      doneChunks: [],
      at: new Date(now()).toISOString(),
      code: '',
      message: '',
    })
    save()
    return { ok: true, key, resumed: false, doneChunks: [] }
  }

  /**
   * 撤销占位。**只有「根本没尝试发」时才用**（dry-run、拼报文就失败）。
   *
   * 为什么不能改成 settle 成 failed：failed 也是终态，同一条 messageId
   * 之后会被永久 deduped 挡掉 —— 于是「先 dry-run 看一眼，再真发」这条最正常的
   * 用法会发不出去，而且报的是「已经发过了」。所以没发出去的必须真正撤销。
   *
   * @param {string} key
   */
  const forget = (key) => {
    if (!entries.delete(key)) return
    save()
  }

  /**
   * 收口：把一次投递的结局写回条目。找不到 key 就不写（不新造条目 ——
   * 造一条就等于让一个没占过位的 messageId 混进表里）。
   *
   * ── 三态怎么写（F2 的修法就落在这一句上）────────────────────────
   *
   *   `result.ok === true`                        → `sent`
   *   `!ok` 且 `doneChunks` 非空                  → **`partial`**（发了一半，可重进）
   *   `!ok` 且 `doneChunks` 为空                  → `failed`（一片都没出去）
   *
   * 判据用 doneChunks 而不是另开一个 `sentCount` 参数：已成功的**片序号**是
   * 重进时唯一有用的信息，多传一个计数只会多一处可能对不上的真源。
   *
   * 注意 partial 时的 doneChunks 是**累加**的，不是覆盖：重进只补剩下的片，
   * 上一次成功的那些仍然算数。覆盖的话，第二次重进入口会把已发的片再发一遍。
   *
   * @param {string} key
   * @param {{ ok: boolean, code?: string, message?: string, doneChunks?: number[] }} result
   * @returns {{ ok: boolean, status: string }} 写回的结果形状（测试与调用方都可查）
   */
  const settle = (key, result = {}) => {
    const entry = entries.get(key)
    if (!entry) return { ok: false, status: 'no-entry' }

    const passed = result.ok === true
    const merged = normalizeChunks([...(Array.isArray(entry.doneChunks) ? entry.doneChunks : []), ...normalizeChunks(result.doneChunks)])

    let status
    if (passed) status = 'sent'
    else if (merged.length > 0) status = PARTIAL_STATUS
    else status = 'failed'

    entry.status = status
    entry.doneChunks = merged
    entry.code = typeof result.code === 'string' ? result.code : ''
    entry.message = typeof result.message === 'string' ? result.message.slice(0, 400) : ''
    entry.at = new Date(now()).toISOString()
    save()
    return { ok: true, status }
  }

  load()

  /**
   * ── 三个写方法的安全包装 ────────────────────────────────────────────
   *
   * `claim` / `settle` / `forget` 都会落盘，而落盘会抛三类东西：
   *   ① mkdirSync 失败（父目录被占成普通文件、权限不足）—— readFileSync 之外最常见的
   *   ② writeFileSync 失败（磁盘满、只读挂载）
   *   ③ JSON.stringify 循环引用（entry 里混进宿主对象）
   *
   * 为什么必须在这里收：这三个方法在 `deliver` 里被调用，而 `deliver` 在
   * HTTP handler 里被 await。异常穿出去就是 500 —— 而用户看到的 500 会被读成
   * 「服务坏了，等会儿再试」，实际是「这条消息可能已经发出去了」。
   * 判据不同会导致完全相反的处理：前者等，后者要人去核对幂等表。
   *
   * 所以包装层的返回值形状与内部函数**完全一致**，只在抛出时换成结构化失败。
   * 调用方（deliver）不需要知道自己拿的是哪一条路径 —— 这也是为什么包装放在
   * 返回对象里，而不是让 deliver 自己 try。
   *
   * 一条刻意的取舍：`settle` 抛了之后**不补写 failed**。它已经写不进去了，
   * 再试一次只会再抛一次；而且把「没写进去」记成「已失败」会让下次重进被 deduped
   * 挡掉 —— 那正是 F2 的老毛病。
   */
  const guardMethod = (name, fn, fallbackOf) => (...args) => {
    try {
      return fn(...args)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      onWarn(`IM 出站幂等表 ${name} 抛错（${detail}）：本条可能已发出，下次重试需要人工核对`)
      return fallbackOf(detail)
    }
  }

  return {
    keyOf,
    claim: guardMethod('claim', claim, (detail) => ({
      ok: false,
      code: 'outbox-write-failed',
      reason: `幂等表写不进去（${detail}）：这条没有发送。磁盘或权限修好后再试。`,
      entry: null,
    })),
    settle: guardMethod('settle', settle, (detail) => ({
      ok: false,
      status: 'write-failed',
      message: `幂等表写不进去（${detail}）：**这一片的发送可能已经发生**，幂等记录没落盘，请人工核对后再决定是否重发。`,
    })),
    forget: guardMethod('forget', forget, () => undefined),
    get: (key) => entries.get(key) ?? null,
    size: () => entries.size,
    clear: () => {
      entries.clear()
      save()
    },
    persisted,
    state: () => ({ entries: entries.size, path: persistPath }),
  }
}
