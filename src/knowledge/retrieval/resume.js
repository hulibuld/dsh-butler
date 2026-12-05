/**
 * 分片与续读：一次答不完的长文档，怎么往下给。
 *
 * 两件事分开做，因为它们的失效方式不同：
 *   ① 切片（chunkText）—— 入库时切好，切错了检索就查不到
 *   ② 续读（cursor）—— 出库时按位置往下翻，翻错了会重复或跳段
 *
 * ── cursor 编什么：docId + 字符偏移 + query 指纹 + 过期时间 ────────────
 *
 * 另一条路是：cursor 只带上次最后一条的 docId，下次重跑同一查询、跳过它之前的结果。
 * 那条路的 cursor 短，但它**依赖同一查询可复现**。而我们实测证明它不可复现：
 * fts5 的 bm25 统计整张表，别人往任一域灌数据都会改变分数 —— 重查后
 * "上次最后一条"的位置可能已经变了，于是用户会看到重复条目或漏掉条目。
 * 所以位置必须**自带**，不能靠重算：
 *   docId  —— 从哪一篇开始（含）
 *   offset —— 该篇正文的第几个字符（断点）
 *
 * 另外两位不是位置，是两种必须拦住的失败：
 *
 *   query 指纹 —— cursor 是给「这一次查询的下一页」用的。若它被拿去续另一个查询
 *     （用户改了搜索词、或客户端把 cursor 存错了），而服务端照办，
 *     用户会拿到"上一次搜索的第 3 页"出现在"这一次搜索"里 —— 内容对不上，
 *     但界面上没有任何异常。指纹不一致就报错，不猜。
 *
 *   过期时间 —— 知识库会重建索引。重建后 docId 可能指向另一篇、offset 可能落到
 *     句子中间。给 cursor 一个 TTL，过期就明确说"这次续读的上下文已经过期，
 *     请重新搜索" —— 这比让他读到半句错位的话好得多。
 *
 * ── 切片为什么不用「每 N 字切一刀」─────────────────────────────────
 *
 * 硬切会把句子切断：`...报销标` / `准按季度执行`。切点落在词中间时，
 * 前半片和后半片都检索不到完整的那句，而用户搜的往往是完整短语。
 *
 * 所以这里**优先在边界字符处切**（换行、句号、分号、逗号），在窗口后半段里找
 * 最靠后的一个边界；找不到才硬切。边界表按优先级排，越靠前越「像段落结束」。
 *
 * overlap 存在的理由：切点附近一句话可能横跨两片，重叠保证它至少在一片里完整。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/** 切片边界，越靠前越优先。 */
const BOUNDARY_CHARS = Object.freeze(['\n\n', '\n', '。', '！', '？', '；', '.', '!', '?', ';', '，', ',', ' '])

/** 续读 cursor 的版本前缀。将来改编码方式时靠它区分。 */
export const CURSOR_VERSION = 'v1'

/** 默认单次续读返回的最大字符数。与 kb.chunk.size 同量级。 */
export const DEFAULT_RESUME_CHARS = 1200

/** cursor 默认存活时间。够用户读完一屏再翻下一页，又不至于跨过下一次重建。 */
export const DEFAULT_CURSOR_TTL_MS = 30 * 60 * 1000

/**
 * 查询指纹：把查询词规整后取 sha256 前 16 位。
 *
 * 为什么要指纹而不是原文：cursor 会在 URL / 日志里出现，塞进原查询等于
 * 把用户搜过的词写进日志。指纹够用来判"是不是同一个查询"，且不泄内容。
 * 规整（去空白、大小写、全角空格）是因为「报销 流程」与「报销流程」该算同一个查询。
 * @param {string} query
 * @returns {string}
 */
export function queryFingerprint(query) {
  const normalized = (typeof query === 'string' ? query : '')
    .replace(/\s+/g, ' ')
    .replace(/\u3000/g, ' ')
    .trim()
    .toLowerCase()
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * 切一片文本。
 *
 * @param {string} text
 * @param {{ size?: number, overlap?: number }} [options]
 * @returns {Array<{ index: number, start: number, end: number, text: string }>}
 */
export function chunkText(text, options = {}) {
  const source = typeof text === 'string' ? text : ''
  const size = Number.isInteger(options.size) && options.size > 0 ? options.size : 1200
  const overlap = Number.isInteger(options.overlap) && options.overlap >= 0 ? options.overlap : 150

  if (size <= 0) throw new Error('chunkText：size 必须 > 0')
  if (overlap >= size) {
    // 配置层（src/config.js）已经拦了这条。真到这里说明调用方绕过了配置，
    // 不能静默按 0 处理 —— 那会让"配错了"与"配成 0"同形，而前者会让人以为重叠生效了。
    throw new Error(`chunkText：overlap(${overlap}) 必须小于 size(${size})，否则切片不前进`)
  }
  if (source === '') return []

  const chars = [...source]
  const chunks = []
  let start = 0
  let index = 0

  while (start < chars.length) {
    const hardEnd = Math.min(start + size, chars.length)
    let end = hardEnd

    if (hardEnd < chars.length) {
      // 只在窗口**后半段**找边界：太靠前切会让片长缩水一半，白占一片的配额。
      const earliest = start + Math.max(1, Math.floor(size * 0.5))
      let found = -1
      for (const boundary of BOUNDARY_CHARS) {
        const width = [...boundary].length
        for (let i = hardEnd - width; i >= earliest; i -= 1) {
          if (chars.slice(i, i + width).join('') === boundary) {
            found = i + width
            break
          }
        }
        if (found !== -1) break
      }
      if (found !== -1) end = found
    }

    chunks.push({ index, start, end, text: chars.slice(start, end).join('') })
    if (end >= chars.length) break

    // 下一片从 end 往回退 overlap —— 重叠区就是这一片结尾那段。
    // 保证前进：overlap < size 已校验，所以 end - overlap > start 恒成立。
    start = end - overlap
    index += 1
  }

  return chunks
}

/**
 * 把切片拼回原文。用来验"拼接去重后逐字等于原文"。
 *
 * 去重按**位置**去重，不按内容去重：原文里本来就可能有重复的段落，
 * 按内容去重会把它们删掉，拼回来就短了 —— 那种测试会失败得很奇怪。
 * @param {Array<{ start: number, end: number, text: string }>} chunks
 * @returns {string}
 */
export function reassemble(chunks) {
  const list = Array.isArray(chunks) ? chunks : []
  if (list.length === 0) return ''
  const chars = []
  let cursor = 0
  for (const chunk of list) {
    const chunkChars = [...String(chunk?.text ?? '')]
    if (chunk.start > cursor) {
      throw new Error(`reassemble：切片之间有空隙（${cursor} → ${chunk.start}）`)
    }
    // 重叠区：只取 chunk 里超出 cursor 的那部分
    const skip = cursor - chunk.start
    for (let i = Math.max(0, skip); i < chunkChars.length; i += 1) chars.push(chunkChars[i])
    cursor = chunk.start + chunkChars.length
  }
  return chars.join('')
}

/**
 * 进程内默认签名密钥。**只在没有注入密钥时用**，见下方 `cursorSecret`。
 */
const EPHEMERAL_SECRET = randomBytes(32)

/**
 * 取签名密钥。
 *
 * 契约给的两种来源：调用方注入（`options.secret` / `input.secret`），
 * 或复用 workOrderRoot 同级生成的随机文件。第二条要先落一个文件，
 * 而 resume.js 目前对盘零写入 —— 为一个 cursor 密钥引入首次写盘，
 * 会把「纯函数模块」变成「有状态的模块」，还会带出一个新问题：
 * 多进程同时首次生成时谁赢、以及密钥文件本身怎么保护。
 * 所以这里**只做注入 + 进程内兜底**，并把兜底的代价写清：
 *
 *   注入密钥   → 签名跨进程有效，重启后旧 cursor 仍能验过（重启前签的）
 *   未注入     → 用进程内随机密钥，签名**只在本次进程生命周期内有效**；
 *                重启后旧 cursor 会报 E_KB_CURSOR_TAMPERED
 *
 * 后者是可接受的最低限度：它把「伪造」与「解不开」分开了（这是契约要的那条），
 * 代价是重启让未过期的 cursor 失效 —— 而 cursor 的 TTL 默认 30 分钟、
 * 且本来就绑一次查询，重启后重搜一次是合理代价。
 * **生产部署应当注入密钥**，否则重启会表现为一串 TAMPERED。
 * @param {string|Buffer|undefined} injected
 * @returns {Buffer}
 */
function cursorSecret(injected) {
  if (typeof injected === 'string' && injected !== '') return Buffer.from(injected, 'utf8')
  if (Buffer.isBuffer(injected) && injected.length > 0) return injected
  return EPHEMERAL_SECRET
}

/**
 * 对 payload 原文算签名。取前 16 字节的 base64url ——
 * 够挡住伪造（128 位），又不至于让 cursor 长到塞不进 header。
 * @param {string} payloadText
 * @param {Buffer} secret
 * @returns {string}
 */
function signPayload(payloadText, secret) {
  return createHmac('sha256', secret).update(payloadText, 'utf8').digest('base64url').slice(0, 22)
}

/**
 * 编码续读 cursor。
 *
 * 用 base64url 包一层 JSON：不是为了保密（内容里没有秘密，query 只有指纹），
 * 是为了让它在 URL / header 里不用再转义，也让调用方一眼看出「这是不透明串，别自己拼」。
 * 版本前缀是为了将来换编码方式时能识别旧 cursor 并明确报错，
 * 而不是把它当新格式解出一堆垃圾。
 *
 * 形状：`v1.<base64url(payload)>.<sig>`。三段而不是两段，
 * 是因为签名必须与内容分开：塞进 payload 里就等于「自己签自己」，验不出来。
 *
 * @param {{ docId: string, offset: number, query?: string, issuedAt?: number, ttlMs?: number, secret?: string|Buffer }} position
 * @returns {string}
 */
export function encodeCursor(position) {
  const docId = typeof position?.docId === 'string' ? position.docId : ''
  const offset = Number.isInteger(position?.offset) && position.offset >= 0 ? position.offset : 0
  if (docId === '') throw new Error('encodeCursor：docId 不能为空')
  const issuedAt = Number.isInteger(position?.issuedAt) ? position.issuedAt : Date.now()
  const ttlMs = Number.isInteger(position?.ttlMs) && position.ttlMs > 0 ? position.ttlMs : DEFAULT_CURSOR_TTL_MS
  const payload = JSON.stringify({
    v: CURSOR_VERSION,
    docId,
    offset,
    q: queryFingerprint(position?.query),
    iat: issuedAt,
    exp: issuedAt + ttlMs,
  })
  const secret = cursorSecret(position?.secret)
  return CURSOR_VERSION + '.' + Buffer.from(payload, 'utf8').toString('base64url') + '.' + signPayload(payload, secret)
}

/**
 * 解续读 cursor。
 *
 * **解得不对就回 ok:false，不抛、也不当成「从头开始」。**
 * 当成从头开始是最坏的一种处置：用户翻到第 5 页，cursor 坏了，他回到第 1 页，
 * 而界面上没有任何异常 —— 他会以为「这文档就这么点内容」。
 *
 * 六种失败各有各的 code，因为要人去做的动作不同（与 scopePlanFor 那三个码同一条纪律）：
 *   EMPTY / MALFORMED        → 客户端存坏了（解不开）
 *   VERSION                  → 服务端升级了
 *   TAMPERED                 → **解得开但被动过**（签名对不上）
 *   EXPIRED                  → 上下文过期，重新搜索
 *   QUERY_MISMATCH           → cursor 被拿去续了另一个查询
 *
 * TAMPERED 与 MALFORMED 必须分开，这是契约点名的一条：
 *   MALFORMED 说明这串根本不是我们发的（或者被截断得认不出）—— 客户端存坏了
 *   TAMPERED  说明这串**曾经**是我们发的，但内容被人改过 —— 有人在动手脚
 * 前者去查客户端，后者去查安全。合成一个码会让这两种事看起来一样。
 *
 * 验签顺序说明：**先验签，再解 payload 做任何判断**。
 * 反过来（先解出来看字段再验签）的问题是：攻击者改 docId 后，
 * 服务端可能已经按那个 docId 取过文了 —— 验签就变成事后告知，不拦事。
 * @param {string} cursor
 * @param {{ query?: string, now?: number, secret?: string|Buffer }} [options]
 * @returns {{ ok: true, docId: string, offset: number }
 *          | { ok: false, code: string, message: string }}
 */
export function decodeCursor(cursor, options = {}) {
  const raw = typeof cursor === 'string' ? cursor.trim() : ''
  if (raw === '') return { ok: false, code: 'E_KB_CURSOR_EMPTY', message: 'cursor 是空的' }

  const dot = raw.indexOf('.')
  if (dot <= 0) {
    return { ok: false, code: 'E_KB_CURSOR_MALFORMED', message: 'cursor 缺版本前缀，不像是本服务给的' }
  }
  const version = raw.slice(0, dot)
  if (version !== CURSOR_VERSION) {
    // 版本不认识：明确报错。当成新格式解会解出看起来合法但位置错的东西。
    return { ok: false, code: 'E_KB_CURSOR_VERSION', message: `不认识的 cursor 版本：${version}` }
  }

  // 拆三段：v1.<payloadB64>.<sig>
  // 只有两段的串是**旧格式**（本轮之前签发的）。它认得出来但验不了签 ——
  // 按 TAMPERED 处理而不是 MALFORMED：它确实是我们发的，只是无法证明没被改过。
  // 不接受旧格式是有意的：签名上线后还收无签名串，等于签名可被绕过（去掉第三段就行）。
  const rest = raw.slice(dot + 1)
  const lastDot = rest.lastIndexOf('.')
  const b64 = lastDot < 0 ? rest : rest.slice(0, lastDot)
  const sig = lastDot < 0 ? '' : rest.slice(lastDot + 1)

  let payloadText
  let payload
  try {
    payloadText = Buffer.from(b64, 'base64url').toString('utf8')
    payload = JSON.parse(payloadText)
  } catch {
    return { ok: false, code: 'E_KB_CURSOR_MALFORMED', message: 'cursor 内容解不开（不是合法 base64url JSON）' }
  }

  // 先验签。用 timingSafeEqual 而不是 === ：字符串比较会在第一个不同字符处返回，
  // 时间差理论上可被用来逐字节猜签名。这里不是高价值目标，但代价只有一行。
  const secret = cursorSecret(options?.secret)
  const expected = signPayload(payloadText, secret)
  if (sig === '' || sig.length !== expected.length
      || !timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expected, 'utf8'))) {
    return {
      ok: false,
      code: 'E_KB_CURSOR_TAMPERED',
      message: 'cursor 签名对不上：这串被改过，或者不是本进程签发的（未注入密钥时重启会这样）。拒绝续读。',
    }
  }

  const docId = payload && typeof payload.docId === 'string' ? payload.docId : ''
  const offset = payload && Number.isInteger(payload.offset) ? payload.offset : -1
  if (docId === '' || offset < 0) {
    return { ok: false, code: 'E_KB_CURSOR_MALFORMED', message: 'cursor 里缺 docId 或 offset 非法' }
  }
  if (payload.v !== CURSOR_VERSION) {
    return { ok: false, code: 'E_KB_CURSOR_VERSION', message: 'cursor 内层版本与外壳不一致' }
  }

  // 过期判定在 query 判定**之前**：过期是"这次续读整体作废"，
  // 而 query 不符是"你拿错了 cursor"。前者先报，用户动作更明确。
  const now = Number.isInteger(options?.now) ? options.now : Date.now()
  const exp = Number.isInteger(payload.exp) ? payload.exp : 0
  if (exp > 0 && now > exp) {
    return {
      ok: false,
      code: 'E_KB_CURSOR_EXPIRED',
      message: '这次续读的上下文已过期（索引可能重建过），请重新搜索',
    }
  }

  // 调用方给了 query 才校验；没给（比如纯粹的"按 cursor 取下一篇"）就跳过。
  // 这不是放松：报了 query 而 cursor 属于另一个查询，必须拦。
  if (typeof options?.query === 'string' && options.query !== '') {
    const expected = queryFingerprint(options.query)
    if (typeof payload.q === 'string' && payload.q !== '' && payload.q !== expected) {
      return {
        ok: false,
        code: 'E_KB_CURSOR_QUERY_MISMATCH',
        message: 'cursor 属于另一次查询：续读不能跨查询，否则会把上次搜索的下一页混进这次结果',
      }
    }
  }

  return { ok: true, docId, offset }
}

/**
 * 续读一篇。
 *
 * @param {object} input
 * @param {string} input.text 全文
 * @param {number} [input.offset] 从第几个字符开始（默认 0）
 * @param {number} [input.maxChars] 这次最多给多少字（默认 DEFAULT_RESUME_CHARS）
 * @param {string} [input.docId] 给进 cursor 用
 * @param {string} [input.query] 给进 cursor 的指纹用
 * @param {number} [input.now] 注入时钟（测试要控过期，不能真等 30 分钟）
 * @param {string|Buffer} [input.secret] cursor 签名密钥；不给则用进程内随机密钥（见 cursorSecret）
 * @returns {{ ok: true, text: string, offset: number, nextOffset: number|null, nextCursor: string|null, done: boolean }
 *          | { ok: false, code: string, message: string }}
 */
export function resumeFrom(input = {}) {
  const source = typeof input?.text === 'string' ? input.text : ''
  const docId = typeof input?.docId === 'string' ? input.docId : ''
  const maxChars = Number.isInteger(input?.maxChars) && input.maxChars > 0 ? input.maxChars : DEFAULT_RESUME_CHARS
  const offset = Number.isInteger(input?.offset) && input.offset >= 0 ? input.offset : 0
  const now = Number.isInteger(input?.now) ? input.now : Date.now()

  const chars = [...source]
  if (offset > chars.length) {
    // 越界不是"读完了"。读完了是 offset === length。越界说明 cursor 来自另一篇 / 另一版。
    return {
      ok: false,
      code: 'E_KB_CURSOR_OUT_OF_RANGE',
      message: `offset(${offset}) 超出正文长度(${chars.length})：这个 cursor 可能是别的文档或旧版本给的`,
    }
  }

  const end = Math.min(offset + maxChars, chars.length)
  const slice = chars.slice(offset, end).join('')
  const done = end >= chars.length

  return {
    ok: true,
    text: slice,
    offset,
    nextOffset: done ? null : end,
    // 没有下一页就不给 cursor。给一个"指向末尾"的 cursor 会让客户端多打一次空请求。
    nextCursor: done ? null : encodeCursor({ docId, offset: end, query: input?.query, issuedAt: now, secret: input?.secret }),
    done,
  }
}

/**
 * 按 cursor 续读：解 cursor + 找到那篇 + 从 offset 往下给。
 *
 * @param {object} input
 * @param {string} input.cursor
 * @param {(docId: string) => ({ text?: string } | null)} input.loadDoc 按 docId 取文档
 * @param {string} [input.query]
 * @param {number} [input.maxChars]
 * @param {number} [input.now]
 * @returns {object}
 */
export function resumeByCursor(input = {}) {
  const decoded = decodeCursor(input?.cursor, { query: input?.query, now: input?.now, secret: input?.secret })
  if (decoded.ok !== true) return decoded

  const loadDoc = typeof input?.loadDoc === 'function' ? input.loadDoc : null
  if (loadDoc === null) {
    return { ok: false, code: 'E_KB_NO_LOADER', message: '没有提供 loadDoc，按 cursor 续读需要能按 docId 取回原文' }
  }

  let doc
  try {
    doc = loadDoc(decoded.docId)
  } catch (error) {
    return {
      ok: false,
      code: 'E_KB_LOAD_FAILED',
      message: '按 docId 取原文时抛错：' + (error instanceof Error ? error.message : String(error)),
    }
  }
  if (!doc || typeof doc.text !== 'string') {
    // 取不到那篇：不退回"从头给第一篇"。用户会以为文档变了，而真相是它被删了。
    return {
      ok: false,
      code: 'E_KB_DOC_GONE',
      message: `cursor 指向的文档已不在库里：${decoded.docId}`,
    }
  }

  return resumeFrom({
    text: doc.text,
    docId: decoded.docId,
    offset: decoded.offset,
    maxChars: input.maxChars,
    query: input?.query,
    now: input?.now,
    secret: input?.secret,
  })
}
