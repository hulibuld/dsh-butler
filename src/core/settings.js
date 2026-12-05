/** 管家自己的偏好设置 —— 只存一个文件，只存「下次开会话时用哪家模型、开多大思考强度」。 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { normalizeSpeech } from './speech.js'
import { PERMISSION_MODES } from './permission.js'
import { normalizeRoutes } from '../model/routes.js'

export const SETTINGS_FILE_NAME = 'settings.json'

/** `butlerSessionId` 最多多少字符（超过按非法拒掉，不静默截断）。 */
export const BUTLER_SESSION_ID_MAX = 200

/** 设置文件与 work_orders 同级（默认 `$DSH_HOME/butler/settings.json`）。 */
export function settingsPath(workOrderRoot) {
  if (typeof workOrderRoot !== 'string' || workOrderRoot === '') return ''
  return join(dirname(workOrderRoot), SETTINGS_FILE_NAME)
}

/**
 * 空设置：默认模型的三个键都是空串 = 继承宿主；`butlerSessionId` 空 = 不回流。
 * `butlerSessionId` 的写入口只有桥的 `/settings`（`POST /api/dsh-butler/settings`，
 * body 键 `butlerSessionId`）：字符串要 trim、空串 = 清除回流落点（有意义，不是「没给」）、
 * 超过 `BUTLER_SESSION_ID_MAX` 字符按非法拒掉。写到哪儿只有一处：`$DSH_HOME/butler/settings.json`。
 */
export function emptySettings() {
  return {
    defaultModel: { provider: '', model: '', reasoningEffort: '' },
    // 按角色的模型路由。`roles` 为空 = 全部继承宿主，与 defaultModel 全空同义。
    // `unattended` 是值守开关：true = 没人看着，需要确认的动作一律不做。
    // 默认 false（有人值守）：先问再做的代价是被多问一次，静默执行的代价是越权。
    routes: { roles: {}, unattended: false },
    // 权限档位：决定「插件要不要停下来问」。存这里而不是 localStorage ——
    // 真正执行判定的是宿主进程里的服务层（team-service 的 gateFor），
    // 存浏览器里的话，改一次 localStorage 就能让服务端仍按 normal 判，
    // 而界面显示「完全权限」，两边对不上。
    //
    // 默认 normal：默认 full 等于「装上插件就没有闸」；默认 readonly 会让
    // 第一次派活就卡在确认上（所有不可逆动作都要问）。
    permissionMode: 'normal',
    butlerSessionId: '',
    // 语音段：默认全关、没有密钥。归一器是 core/speech.js 的 normalizeSpeech（唯一一份），
    // 别在这里另写一份默认值 —— 两边一旦漂移，「读不到就算没配」这个口径就破了。
    speech: normalizeSpeech(undefined),
    // 静默默认关（false = 照常回流、照常巡台）。默认关而不是默认静默：
    // 「装上插件就什么都不说」不是用户按下去的那个动作，得他自己点头。
    silent: false,
  }
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function normalizeDefaultModel(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    provider: text(source.provider),
    model: text(source.model),
    reasoningEffort: text(source.reasoningEffort),
  }
}

/**
 * 静默开关只认布尔 true/false，其余一律 false。
 * @param {unknown} raw
 * @returns {boolean}
 */
function normalizeSilent(raw) {
  return raw === true
}

/**
 * 权限档位只认三档，其余一律回落 normal。
 * 为什么不在非法时抛：这个文件的老规矩是「读坏了当空设置，不抛」——
 * 一个手改坏的 settings.json 不该让插件装不上。但**回落方向**要说清：
 * 回落 normal（有闸），不是 full（无闸）。回落成 full 的意思就是
 * 「文件写坏一次，权限全开」，那是最不该有的失效方向。
 * @param {unknown} raw
 * @returns {'full'|'normal'|'readonly'}
 */
function normalizePermissionMode(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return PERMISSION_MODES.includes(value) ? value : 'normal'
}

function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // butlerSessionId 不在这里校验存在与否：空串就是「没配主会话」，不是坏了。
  return {
    defaultModel: normalizeDefaultModel(source.defaultModel),
    routes: normalizeRoutes(source.routes),
    permissionMode: normalizePermissionMode(source.permissionMode),
    butlerSessionId: text(source.butlerSessionId),
    speech: normalizeSpeech(source.speech),
    silent: normalizeSilent(source.silent),
  }
}

/**
 * 读设置。文件不存在、空文件、坏 JSON、形状不对，一律当空设置返回（不抛）。
 * @param {string} workOrderRoot
 * @returns {Promise<{ ok: boolean, settings: object, existed: boolean, corrupted?: boolean, path: string, message?: string }>}
 */
export async function readSettings(workOrderRoot) {
  const path = settingsPath(workOrderRoot)
  if (path === '') return { ok: false, path, settings: emptySettings(), existed: false, message: '没有工单落盘根，读不到设置文件' }
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, path, settings: emptySettings(), existed: false }
    return { ok: false, path, settings: emptySettings(), existed: false, message: error instanceof Error ? error.message : String(error) }
  }
  try {
    return { ok: true, path, settings: normalize(JSON.parse(raw)), existed: true }
  } catch {
    return { ok: true, path, settings: emptySettings(), existed: true, corrupted: true }
  }
}

/**
 * 同步版读设置 —— 只服务装配期那一次 `silent` 判断。
 * 决定的是「这次装载要不要订阅终态事件」——一个装配动作，必须在返回之前就知道。
 * @param {string} workOrderRoot
 * @returns {object} 归一后的设置（失败时是空设置，不抛）
 */
export function readSettingsSync(workOrderRoot) {
  const path = settingsPath(workOrderRoot)
  if (path === '') return emptySettings()
  try {
    return normalize(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return emptySettings()
  }
}

/**
 * 写设置（只覆盖传进来的键，其余保持原样）。
 * @param {string} workOrderRoot
 * @param {{ defaultModel?: object, butlerSessionId?: string, silent?: boolean }} patch
 * @returns {Promise<{ ok: true, settings: object, path: string } | { ok: false, message: string, path: string }>}
 */
export async function writeSettings(workOrderRoot, patch) {
  const path = settingsPath(workOrderRoot)
  if (path === '') return { ok: false, path, message: '没有工单落盘根，写不了设置文件' }
  const current = await readSettings(workOrderRoot)
  const next = normalize({
    ...(current.ok === true ? current.settings : emptySettings()),
    ...(patch && typeof patch === 'object' ? patch : {}),
  })
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(next, null, 2) + '\n', 'utf8')
    return { ok: true, settings: next, path }
  } catch (error) {
    return { ok: false, path, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 取出「结果回流到哪个主会话」。空串 = 没配，调用方就不回流。
 * @param {object} settings
 * @returns {string}
 */
export function butlerSessionOf(settings) {
  return text(settings && typeof settings === 'object' ? settings.butlerSessionId : '')
}

/**
 * 把设置翻成宿主 `AgentOptions` 的形状。
 * 三个键全空就返回 `{}` —— 交给宿主按原样继承。只要 provider 与 model 都填了
 * 才认为「用户真的选了一个模型」；只填一半不猜另一半。
 * @param {object} settings
 * @returns {object}
 */
export function toAgentOptions(settings) {
  const model = normalizeDefaultModel(settings && settings.defaultModel)
  if (model.provider === '' || model.model === '') return {}
  return {
    provider: model.provider,
    model: model.model,
    ...(model.reasoningEffort === '' ? {} : { reasoningEffort: model.reasoningEffort }),
  }
}
