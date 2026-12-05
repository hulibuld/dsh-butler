/**
 * sender → 组织成员 的反查。**只在验签之后调用**。
 *   1. 精确相等。`imAccounts[platform] === senderId`，不做大小写折叠、不做 trim 之外的归一。
 *   2. 成员必须 active。`suspended` / `left` 的人发来的消息不认，免得离职账号还带着岗位。
 *   3. 匹配到多个成员就是坏数据，直接拒。挑第一个等于「谁的 id 排前面谁赢」，
 */

import { ENVELOPE_KEYS } from './normalize.js'

/** 成员状态里唯一可用的那一档。与 src/org/model.js 的 MEMBER_STATUS 同集合。 */
export const ACTIVE_STATUS = 'active'

/**
 * @typedef {{ id: string, name?: string, roleId: string, imAccounts?: object, status?: string }} Member
 */

/**
 * 从成员表里反查一个人。
 * @param {{ members: Member[], platform: string, senderId: string, verified: boolean }} input
 * @returns {{ ok: true, member: Member } | { ok: false, code: string, reason: string }}
 */
export function resolveMember({ members, platform, senderId, verified }) {
  if (verified !== true) {
    // 这一条是整套东西的地基。去掉它，下面的精确匹配就变成「谁都能自报一个 id」。
    return {
      ok: false,
      code: 'E_IM_UNVERIFIED',
      reason: '身份反查前必须先在传输层验签：没验签的 sender 只是一句声明，不能拿去换岗位',
    }
  }
  const id = typeof senderId === 'string' ? senderId.trim() : ''
  if (id === '') return { ok: false, code: 'E_IM_NO_SENDER', reason: '信封里没有 senderId，认不出是谁' }
  const channel = typeof platform === 'string' ? platform : ''
  if (channel === '') return { ok: false, code: 'E_IM_NO_PLATFORM', reason: '不知道是哪个平台，无法在 imAccounts 里比对' }

  const list = Array.isArray(members) ? members : []
  const hits = []
  for (const member of list) {
    if (!member || typeof member !== 'object') continue
    const accounts = member.imAccounts && typeof member.imAccounts === 'object' ? member.imAccounts : {}
    const bound = typeof accounts[channel] === 'string' ? accounts[channel].trim() : ''
    if (bound === '' || bound !== id) continue
    if (member.status !== ACTIVE_STATUS) continue
    hits.push(member)
  }

  if (hits.length === 0) {
    return {
      ok: false,
      code: 'E_IM_UNKNOWN_SENDER',
      reason: `平台上这个 id 没有对应在职成员（${channel}:${id}）`,
    }
  }
  if (hits.length > 1) {
    return {
      ok: false,
      code: 'E_IM_AMBIGUOUS_SENDER',
      reason: `同一个 ${channel} 账号绑到了 ${hits.length} 个成员（${hits.map((m) => m.id).join(' / ')}）：这是组织数据坏了，先修数据`,
    }
  }
  return { ok: true, member: hits[0] }
}

/**
 * 白名单判定：这个人在这条渠道上允许说话吗。
 * @param {{ allowed: string[], memberId: string, platform?: string }} input
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkAllowlist({ allowed, memberId, platform }) {
  const list = Array.isArray(allowed) ? allowed.filter((item) => typeof item === 'string' && item !== '') : []
  const where = typeof platform === 'string' && platform !== '' ? `（${platform}）` : ''
  if (list.length === 0) return { ok: false, reason: `这条渠道${where}还没有白名单：先配 im.allowlist，不默认放行所有人` }
  const id = typeof memberId === 'string' ? memberId : ''
  if (id === '' || !list.includes(id)) {
    return { ok: false, reason: `成员 ${id === '' ? '(空)' : id} 不在白名单里${where}` }
  }
  return { ok: true }
}

/**
 * 信封的形状检查。下游要拿 envelope 的字段做判断，缺字段必须先拒。
 * @param {unknown} envelope
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return { ok: false, reason: '信封不是对象' }
  const missing = ENVELOPE_KEYS.filter((key) => envelope[key] === undefined)
  if (missing.length > 0) return { ok: false, reason: `信封缺字段：${missing.join(' / ')}` }
  if (typeof envelope.messageId !== 'string' || envelope.messageId === '') {
    return { ok: false, reason: '信封没有 messageId：去重靠它，没有它就必须拒' }
  }
  return { ok: true }
}
