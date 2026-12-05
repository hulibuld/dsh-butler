/**
 * 出站的 UTF-8 字节工具 —— 只管「多长」与「怎么切」，不管任何平台。
 *
 * ── 为什么按字节而不是按字符 ─────────────────────────────────────────
 *
 * 四家平台的消息长度上限都是**字节**（企业微信 4096、飞书 30KB 级别但卡片更小、
 * 钉钉 20KB、QQ 更小），而 JS 的 `String.length` 是 UTF-16 码元数：
 * 一个汉字算 1，一个 emoji 算 2。按它切，1000 字的正文在微信上会超限一倍。
 *
 * ── 为什么不用 Buffer.subarray ──────────────────────────────────────
 *
 * 按字节硬切会把一个三字节的汉字拦腰截断，得到两个 `\uFFFD`；
 * 切完拼回来**不再等于原文**，而且平台侧显示成乱码 —— 那种错没有异常、只有丑。
 * 所以这里按**码点**走（`for…of` 迭代的是码点不是码元），一个码点整个进，
 * 进不去就换下一片。代价是一片永远比上限小 1–3 字节，这是有意的。
 *
 * 与 scripts/wechat-bridge.mjs 的 clampBytes 的区别：那个是**截断**（丢掉尾巴 + 补一句
 * 「内容过长已截断」），本模块是**切分**（一片都不丢，拼回来必须逐字等于原文）。
 * 两件事长得像，用途相反，不能互相顶替。
 */

/**
 * 一段文本的 UTF-8 字节数。
 * @param {string} text
 * @returns {number}
 */
export function byteLength(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : String(text ?? ''), 'utf8')
}

/**
 * 按 UTF-8 字节上限切分，不截断、不丢字、不切坏多字节字符。
 *
 * 三条保证（tests/suite-im-outbound.mjs 逐条断言）：
 *   ① 每片 `byteLength(片) <= maxBytes`
 *   ② `chunks.join('') === 原文`（逐字相等，不是"看起来一样"）
 *   ③ 空串得到 `['']` 而不是 `[]` —— 调用方永远至少有一片要发
 *
 * 单码点本身就超过上限时（maxBytes 小于 4 的极端配置）独占一片：
 * 宁可超限让平台拒掉，也不在这里把字符切开。
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string[]}
 */
export function splitBytes(text, maxBytes) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 1
  if (source === '') return ['']

  const chunks = []
  let current = ''
  let used = 0
  for (const char of source) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used > 0 && used + size > limit) {
      chunks.push(current)
      current = ''
      used = 0
    }
    current += char
    used += size
  }
  if (current !== '') chunks.push(current)
  return chunks.length === 0 ? [''] : chunks
}
