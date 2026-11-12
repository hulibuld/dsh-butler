/**
 * 变更通知的**唯一出口** —— 业务侧只认 `emitChanged(card, reason)`，不认 SSE 通道。
 *
 * 为什么是一个模块级中转站，而不是把 channel 塞进 runtime、再一路加到各层 deps 里：
 *
 *   1. 契约 §3.1 的三处事件源分属三个模块（team-service / core-audit / host-wake），
 *      要改的调用点全在**别的模块的内部实现**里，不在装配层。走 deps 的话，得给
 *      `createTeamService` / `launchSession` / `recordAudit` / `handleTerminalReport`
 *      四个函数各加一个键，再让每一层透传 —— 五处签名改动，只为一个「发个通知」。
 *   2. `src/host/bridge.js` **不在本次改动范围**，而它调 `handleTerminalReport` 时
 *      不传额外 deps。走 deps 的话 C 处（终态回流）永远是死代码：签名有了、没人传。
 *      中转站没有这个洞 —— 谁真产生了变更谁就发，与调用链怎么绕无关。
 *   3. 通道本来就有生命周期（桥挂上 / 卸载），而业务模块是常驻的。让常驻模块持有
 *      一个会失效的回调引用，比让它「发个信号、没人接就算了」更容易出错。
 *
 * 三条纪律：
 *   - **静默**：没通道（桥没挂上 / webServer 缺失 / 已卸载）时返回 false，不抛错。
 *     通知失败绝不能把派活、落盘、唤醒这些真业务带崩。
 *   - **零状态**：不存事件、不排队、不重放。帧只表示「这张卡变了」，数据由客户端
 *     自己再拉一次（契约 §3.2 单一数据源）。
 *   - **零定时器**：本文件不 import 任何计时器，也没有心跳 —— 违反即设计越界。
 *
 * 多实例安全：通道用 Set 存，mount 时 attach、卸载时 detach。同一个进程里挂多个
 * 宿主（验证脚本会这么干）时互不覆盖，谁挂谁收。
 */

import { changedFrame } from './events.js'

/** 当前挂着的通道（`createEventChannel` 的返回值）。 */
const channels = new Set()

/**
 * 把一条 SSE 通道接上中转站。桥在自己的 effect 里调用。
 *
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
 *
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
