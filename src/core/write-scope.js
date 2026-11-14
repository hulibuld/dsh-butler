/**
 * 写面提示 —— 任务书 §五 / §七：「write_scope 只提示不拦截，判定以 AgentTeams 为准」。
 *
 * 这里和 `src/members.js` 的 `assertWriteScopesDisjoint` 是**两种不同语义**，故意分开命名
 * （docs/交接.md §17 缺口 G-10）：
 *   - `assertWriteScopesDisjoint`：队内编制互斥，重叠即 **拦**（E_WRITE_SCOPE_OVERLAP），
 *     属于编排质量门，只在派活前用。
 *   - `hintWriteScope`：对外工单的写面重叠，**永远返回 ok:true**，只把重叠点挑出来当提示，
 *     由人决定要不要拆。绝不因为提示而拒单——任务书明确写「只提示不拦截」。
 *
 * 前缀判定的实现只有一份：直接复用 members.js 的 `prefixesOverlap`，不复制逻辑。
 */

import { prefixesOverlap } from '../members.js'

/** 提示里最多列几条重叠，避免一次生成几十条噪音。 */
export const WRITE_SCOPE_HINT_LIMIT = 8

/** 把 `{ repo, paths }[]` 摊平成可比较的路径串（repo 缺省时只看路径）。 */
function scopesOf(writeScope) {
  if (!Array.isArray(writeScope)) return []
  const flat = []
  for (const scope of writeScope) {
    if (!scope || typeof scope !== 'object') continue
    const repo = typeof scope.repo === 'string' ? scope.repo.trim() : ''
    const paths = Array.isArray(scope.paths) ? scope.paths : []
    for (const item of paths) {
      if (typeof item !== 'string' || item.trim() === '') continue
      flat.push({ repo, path: item.trim(), label: repo === '' ? item.trim() : `${repo}:${item.trim()}` })
    }
  }
  return flat
}

/**
 * 判断两组写面有没有重叠，只产出提示，不产出失败。
 *
 * @param {Array<{ repo?: string, paths?: string[] }>} left
 * @param {Array<{ repo?: string, paths?: string[] }>} [right] 省略时在 left 内部两两比较
 * @returns {{ ok: true, hints: Array<{ a: string, b: string, overlap: string, advice: string }>, truncated: boolean }}
 */
export function hintWriteScope(left, right) {
  const hints = []
  const groups = Array.isArray(right)
    ? [[scopesOf(left), 'a'], [scopesOf(right), 'b']]
    : null

  if (groups) {
    const [leftFlat, rightFlat] = [groups[0][0], groups[1][0]]
    for (const a of leftFlat) {
      for (const b of rightFlat) {
        if (a.repo !== '' && b.repo !== '' && a.repo !== b.repo) continue
        if (prefixesOverlap(a.path, b.path)) {
          hints.push({
            a: a.label,
            b: b.label,
            overlap: a.path,
            advice: '两处写面可能撞车。任务书只提示不拦截：确认是否交给同一个执行体，或把路径拆开。',
          })
        }
      }
    }
  } else {
    const flat = scopesOf(left)
    for (let i = 0; i < flat.length; i += 1) {
      for (let j = i + 1; j < flat.length; j += 1) {
        const a = flat[i]
        const b = flat[j]
        if (a.repo !== '' && b.repo !== '' && a.repo !== b.repo) continue
        if (prefixesOverlap(a.path, b.path)) {
          hints.push({
            a: a.label,
            b: b.label,
            overlap: a.path,
            advice: '同一张单里两处写面可能撞车：交给不同执行体前先确认谁改哪一段。',
          })
        }
      }
    }
  }

  const truncated = hints.length > WRITE_SCOPE_HINT_LIMIT
  return { ok: true, hints: truncated ? hints.slice(0, WRITE_SCOPE_HINT_LIMIT) : hints, truncated }
}

/**
 * 给编制成员算写面提示（成员用的是 `writeScope: string[]`）。
 *
 * @param {Array<{ name?: string, writeScope?: string[] }>} members
 * @returns {{ ok: true, hints: Array<{ a: string, b: string, overlap: string, advice: string }>, truncated: boolean }}
 */
export function hintMemberScopes(members) {
  const list = Array.isArray(members) ? members.filter((member) => member && typeof member === 'object') : []
  const hints = []
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const left = list[i]
      const right = list[j]
      for (const a of left.writeScope ?? []) {
        for (const b of right.writeScope ?? []) {
          if (typeof a !== 'string' || typeof b !== 'string') continue
          if (prefixesOverlap(a, b)) {
            hints.push({
              a: `${left.name ?? '?'}:${a}`,
              b: `${right.name ?? '?'}:${b}`,
              overlap: a,
              advice: '两人写面重叠，派活前建议拆开（这是编排提示，不影响工单合法性）。',
            })
          }
        }
      }
    }
  }
  const truncated = hints.length > WRITE_SCOPE_HINT_LIMIT
  return { ok: true, hints: truncated ? hints.slice(0, WRITE_SCOPE_HINT_LIMIT) : hints, truncated }
}
