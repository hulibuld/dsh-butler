/**
 * 变更通知的**唯一出口** —— 业务侧只认 `emitChanged(card, reason)`，不认 SSE 通道。
 *   1. 契约 §3.1 的三处事件源分属三个模块（team-service / core-audit / host-wake），
 *   2. `src/host/bridge.js` **不在本次改动范围**，而它调 `handleTerminalReport` 时
 *   3. 通道本来就有生命周期（桥挂上 / 卸载），而业务模块是常驻的。让常驻模块持有
 */

import { changedFrame } from './events.js'

/** 当前挂着的通道（`createEventChannel` 的返回值）。 */
const channels = new Set()

/**
 * 把一条 SSE 通道接上中转站。桥在自己的 effect 里调用。
 * @param {{ emit: (frame: object) => number }} channel
 * @returns {() => void} 摘除用的 disposer（幂等）
 */
export function attachChangedChannel(channel) {
  if (!channel || typeof channel.emit !== 'function') return () => {}
  channels.add(channel)
  return () => {
    channels.delete(channel)
  }
}

/**
 * 发一条变更通知。卡名只能是 board / audit —— dashboard 由客户端展开时现拉，
 * policy 由用户改输入时现算，两者都没有「后台自己变」的语义（契约 §3.1）。
 * @param {'board'|'audit'} card
 * @param {string} reason 形如 `<模块>:<函数名>`，只用于调试与卡片角标
 * @returns {boolean} 真的写出去了才 true；没通道 / 写失败 / 卡名不认识都是 false
 */
export function emitChanged(card, reason) {
  if (channels.size === 0) return false
  if (card !== 'board' && card !== 'audit') return false
  const frame = changedFrame({ card, reason })
  let wrote = false
  for (const channel of channels) {
    try {
      if (channel.emit(frame) > 0) wrote = true
    } catch {
      // 通道在写的时候没了（宿主卸载中）：跳过它，不影响其余通道，也不影响业务。
      channels.delete(channel)
    }
  }
  return wrote
}

/** 当前挂了几条通道（验证脚本与日志用，不参与业务判断）。 */
export function changedChannelCount() {
  return channels.size
}
