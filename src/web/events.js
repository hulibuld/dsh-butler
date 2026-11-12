/**
 * `/api/dsh-butler/events` 的 SSE 通道 —— 失效通知，不承载数据。
 *
 * 三条纪律（契约 §3）：
 *   1. **零定时器**：不做心跳、不做重连退避、不做轮询。连上只写一帧注释，之后静默，
 *      直到有人 `emit()` —— 这是合法状态，不是失败。
 *   2. **单一数据源**：帧里只有 `{type:'changed', card, at, reason, fingerprint?}`，
 *      不带数据。数据一律走三个 POST 端点重拉，避免「事件里的 attention 与 /board 不一致」。
 *   3. **帧格式逐字对齐** `dsh-client-hmr/lib/index.js`：`data: <json>\n\n` 单行 + 两换行。
 *
 * 事件源只允许三处（契约 §3.1）：工单状态被改、审计写入、终态报告回流。
 * 本模块只提供 `emit()`，**不自己去观察任何东西**——谁产生事件谁调用，
 * 这样「多订一个宿主事件」的越界不会藏在桥里。
 */

/**
 * 允许出现在帧里的卡片名（契约 §3.3）。
 *
 * @type {ReadonlyArray<string>}
 */
export const CARDS = Object.freeze(['board', 'dashboard', 'audit', 'policy', 'rate', 'settings'])

/**
 * 序列化一帧 SSE 数据（照 `dsh-client-hmr` 的 `sseData`，24 行）。
 *
 * @param {object} frame
 * @returns {string}
 */
export function sseData(frame) {
  return `data: ${JSON.stringify(frame)}\n\n`
}

/**
 * 造一条 `changed` 帧。`fingerprint` 只在 `card === 'dashboard'` 时保留。
 *
 * @param {{ card: string, reason?: string, at?: Date | string, fingerprint?: string }} input
 * @returns {{ type: 'changed', card: string, at: string, reason: string, fingerprint?: string }}
 */
export function changedFrame(input = {}) {
  const card = CARDS.includes(input.card) ? input.card : 'board'
  const at = input.at instanceof Date
    ? input.at.toISOString()
    : typeof input.at === 'string' && input.at !== ''
      ? input.at
      : new Date().toISOString()
  const frame = {
    type: 'changed',
    card,
    at,
    reason: typeof input.reason === 'string' && input.reason !== '' ? input.reason : 'dsh-butler:bridge',
  }
  if (card === 'dashboard' && typeof input.fingerprint === 'string' && input.fingerprint !== '') {
    frame.fingerprint = input.fingerprint
  }
  return frame
}

/**
 * 建一条 SSE 通道：持有存活连接集合，提供 connect / emit / dispose。
 *
 * `connect(res)` 的写头顺序、首帧、摘除回调逐字照 `dsh-client-hmr:124-137`。
 * `dispose()` 用 `destroy()` 而不是 `end()`：`end()` 会让浏览器按 EventSource 规则
 * 立刻重连，插件卸载时形成重连风暴（契约 §3.5）。
 *
 * @param {{ log?: { debug?: (message: string) => void, warn?: (message: string) => void } }} [options]
 * @returns {{ connect: (res: object, req?: object) => void, emit: (frame: object) => number, size: () => number, dispose: () => void }}
 */
export function createEventChannel(options = {}) {
  const connections = new Set()
  const log = options.log ?? {}

  /**
   * 接上一条 SSE 连接。调用方已做完来源与方法校验。
   *
   * @param {object} res
   * @param {object} [req] 仅用于 HEAD 请求时提前结束（HEAD 不该保持连接）
   */
  const connect = (res, req) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    })
    res.write(': connected\n\n')
    // HEAD 只要头，不保持长连接：写头后立刻收尾，不放进连接集合。
    if (req && req.method === 'HEAD') {
      res.end()
      return
    }
    connections.add(res)
    res.on('close', () => {
      connections.delete(res)
    })
  }

  /**
   * 广播一帧。写失败的连接直接摘掉（对端已断，close 事件可能还没到）。
   *
   * @param {object} frame
   * @returns {number} 实际写入成功的连接数
   */
  const emit = (frame) => {
    if (connections.size === 0) return 0
    const line = sseData(frame)
    let written = 0
    for (const res of connections) {
      try {
        res.write(line)
        written += 1
      } catch (error) {
        connections.delete(res)
        if (typeof log.warn === 'function') {
          log.warn(`SSE 写入失败，摘除连接：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return written
  }

  const size = () => connections.size

  const dispose = () => {
    for (const res of connections) {
      try {
        res.destroy()
      } catch {
        // 卸载期的二次失败不掩盖第一次的失败
      }
    }
    connections.clear()
  }

  return { connect, emit, size, dispose }
}
