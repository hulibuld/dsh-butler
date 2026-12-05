/**
 * 组织数据的**唯一读取口** —— roles / members / kbScopes 从哪来。
 * 成员表空了 → 所有人都是"认不出是谁" → 所有人的消息被静默丢弃 → 看起来像"IM 坏了"。
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { validateOrgState } from '../org/model.js'

/** 文件名。与 settings.json 同级，都在 butler/ 下。 */
export const ORG_FILE_NAME = 'org.json'

/**
 * org.json 的路径。`workOrderRoot` 是 `$DSH_HOME/butler/work_orders`，
 * 与 settings.json 同一条推导（`dirname(workOrderRoot)`）。
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function orgPath(workOrderRoot) {
  const root = typeof workOrderRoot === 'string' ? workOrderRoot.trim() : ''
  if (root === '') return ''
  return join(dirname(root), ORG_FILE_NAME)
}

/**
 * 空组织。四个键齐备，这样消费方不用判 undefined。
 * @returns {{ org: object|null, roles: object[], members: object[], kbScopes: object[] }}
 */
export function emptyOrgState() {
  return { org: null, roles: [], members: [], kbScopes: [] }
}

/**
 * 读组织数据。
 * @param {string} workOrderRoot
 * @returns {Promise<{ ok: true, state: object, existed: boolean, path: string, problems?: object[] }
 *          | { ok: false, code: string, message: string, path: string }>}
 */
export async function readOrgState(workOrderRoot) {
  const path = orgPath(workOrderRoot)
  if (path === '') {
    return { ok: false, code: 'E_ORG_NO_ROOT', message: '没有工单落盘根，读不到 org.json', path }
  }
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, state: emptyOrgState(), existed: false, path }
    }
    return { ok: false, code: 'E_ORG_READ_FAILED', message: 'org.json 读不到：' + (error instanceof Error ? error.message : String(error)), path }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, code: 'E_ORG_BAD_JSON', message: 'org.json 不是合法 JSON：' + (error instanceof Error ? error.message : String(error)), path }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'E_ORG_BAD_SHAPE', message: 'org.json 顶层必须是对象', path }
  }

  // 校验用的是 src/org/model.js 那一份（唯一真源），这里不另写一套。
  const checked = validateOrgState(parsed)
  if (checked.ok !== true) {
    return {
      ok: false,
      code: checked.code || 'E_ORG_CONTRACT_INVALID',
      message: 'org.json 不合契约：' + (Array.isArray(checked.fields) ? checked.fields.slice(0, 4).map((item) => `${item.path} ${item.problem}`).join('；') : ''),
      path,
      problems: Array.isArray(checked.fields) ? checked.fields : [],
    }
  }
  return { ok: true, state: checked.state, existed: true, path }
}

/**
 * 这台机器绑的岗位是不是在组织表里。
 * 单独一个函数是因为它有两个消费方、判据必须一致：
 * @param {{ roleId: string, roles: object[] }} input
 * @returns {{ ok: true, role: object } | { ok: false, code: string, message: string }}
 */
export function roleOf({ roleId, roles }) {
  const id = typeof roleId === 'string' ? roleId.trim() : ''
  if (id === '') return { ok: false, code: 'E_ORG_NO_ROLE', message: '这台机器没有绑定岗位（butler.permission.role 为空）' }
  const list = Array.isArray(roles) ? roles : []
  const hit = list.find((item) => item && typeof item === 'object' && item.id === id)
  if (!hit) return { ok: false, code: 'E_ORG_ROLE_UNKNOWN', message: `岗位「${id}」不在 org.json 的 roles 里` }
  return { ok: true, role: hit }
}

/**
 * 只判断 org.json 存不存在（不解析）。给设置页显示"已配置 / 未配置"用。
 * @param {string} workOrderRoot
 * @returns {Promise<boolean>}
 */
export async function orgExists(workOrderRoot) {
  const path = orgPath(workOrderRoot)
  if (path === '') return false
  try {
    const found = await stat(path)
    return found.isFile()
  } catch {
    return false
  }
}
