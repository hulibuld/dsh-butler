/**
 * DSH 版本区间比较（硬约束 ②：只写 engines.dsh 一处真源）。
 *
 * 除本文件与 package.json 之外，任何地方都不许再出现 `<0.3.0-0` 这类字面量。
 */

import { CODES, fail } from './errors.js'

/** 与 package.json 的 engines.dsh 必须逐字相同。 */
export const DSH_RANGE = '>=0.2.0-rc.1 <0.3.0-0'

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

/**
 * @param {unknown} input
 * @returns {{ major: number, minor: number, patch: number, pre: string[] } | undefined}
 */
export function parseVersion(input) {
  if (typeof input !== 'string') return undefined
  const matched = SEMVER.exec(input.trim())
  if (!matched) return undefined
  return {
    major: Number(matched[1]),
    minor: Number(matched[2]),
    patch: Number(matched[3]),
    pre: matched[4] ? matched[4].split('.') : [],
  }
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Math.sign(Number(a) - Number(b))
  if (aNumeric) return -1
  if (bNumeric) return 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

/**
 * @param {string | { major: number, minor: number, patch: number, pre: string[] }} a
 * @param {string | { major: number, minor: number, patch: number, pre: string[] }} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const left = typeof a === 'string' ? parseVersion(a) : a
  const right = typeof b === 'string' ? parseVersion(b) : b
  if (!left || !right) throw new Error('[dsh-butler] compareVersions 收到无法解析的版本号')

  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return Math.sign(left[key] - right[key])
  }

  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1

  const length = Math.max(left.pre.length, right.pre.length)
  for (let index = 0; index < length; index += 1) {
    if (left.pre[index] === undefined) return -1
    if (right.pre[index] === undefined) return 1
    const compared = compareIdentifier(left.pre[index], right.pre[index])
    if (compared !== 0) return compared
  }
  return 0
}

/**
 * @param {string} version
 * @param {string} [range]
 * @returns {boolean}
 */
export function satisfies(version, range = DSH_RANGE) {
  const parsed = parseVersion(version)
  if (!parsed) return false
  const comparators = String(range).trim().split(/\s+/).filter(Boolean)
  if (comparators.length === 0) return false

  return comparators.every((token) => {
    const matched = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
    if (!matched) return false
    const operator = matched[1] ?? '='
    const target = parseVersion(matched[2])
    if (!target) return false
    const compared = compareVersions(parsed, target)
    if (operator === '>=') return compared >= 0
    if (operator === '>') return compared > 0
    if (operator === '<=') return compared <= 0
    if (operator === '<') return compared < 0
    return compared === 0
  })
}

/**
 * @param {unknown} hostVersion
 * @returns {{ ok: true, version?: string, range: string, skipped?: true }
 *          | { ok: false, code: string, message: string, range: string }}
 */
export function checkDshVersion(hostVersion) {
  if (hostVersion === undefined || hostVersion === null || hostVersion === '') {
    return { ok: true, range: DSH_RANGE, skipped: true }
  }
  if (!parseVersion(hostVersion)) {
    return fail(CODES.DSH_VERSION_UNSUPPORTED, `宿主版本号读不懂：${String(hostVersion)}`, { range: DSH_RANGE })
  }
  if (!satisfies(String(hostVersion), DSH_RANGE)) {
    return fail(CODES.DSH_VERSION_UNSUPPORTED, `宿主版本 ${String(hostVersion)} 不在支持区间 ${DSH_RANGE} 内。`, { range: DSH_RANGE })
  }
  return { ok: true, version: String(hostVersion), range: DSH_RANGE }
}
