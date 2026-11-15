/**
 * 管家自己的偏好设置 —— 只存一个文件，只存「下次开会话时用哪家模型、开多大思考强度」。
 *
 * 为什么要有这个文件：宿主 `agents.create` 认 `agentOptions.{provider,model,reasoningEffort}`，
 * 但 `src/config.js` 的 `routing.*` 是装配期的静态配置（改了要重开桌面端才生效），
 * 而用户要的是「在界面里点两下就换掉」。界面能写的只有桥端点，桥要落盘就得有个地方存。
 *
 * 边界（写给下一个改它的人）：
 *   - 只写自己的一个 JSON 文件，不碰宿主的任何配置；
 *   - 读坏了当空设置，不抛 —— 一个坏了的偏好文件不该让插件装不上；
 *   - 默认模型的三个键都允许缺：缺了就是「继承宿主」，不是「默认某个模型」；
 *   - `butlerSessionId`（子会话终态结果回流到哪个主会话）现在有且只有一条写路径：
 *     `POST /api/dsh-butler/settings` 的 `butlerSessionId` 键（见 `src/web/routes.js` 的
 *     `settingsRoute`），落盘到本文件所管的 `$DSH_HOME/butler/settings.json`。
 *     它不碰宿主任何会话配置，只是本插件自己的一行「回哪个会话」。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { normalizeSpeech } from './speech.js'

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
 *
 * `butlerSessionId` 的写入口只有桥的 `/settings`（`POST /api/dsh-butler/settings`，
 * body 键 `butlerSessionId`）：字符串要 trim、空串 = 清除回流落点（有意义，不是「没给」）、
 * 超过 `BUTLER_SESSION_ID_MAX` 字符按非法拒掉。写到哪儿只有一处：`$DSH_HOME/butler/settings.json`。
 */
export function emptySettings() {
  return {
    defaultModel: { provider: '', model: '', reasoningEffort: '' },
    butlerSessionId: '',
    // 语音段：默认全关、没有密钥。归一器是 core/speech.js 的 normalizeSpeech（唯一一份），
    // 别在这里另写一份默认值 —— 两边一旦漂移，「读不到就算没配」这个口径就破了。
    speech: normalizeSpeech(undefined),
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

function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  // butlerSessionId 不在这里校验存在与否：空串就是「没配主会话」，不是坏了。
  return {
    defaultModel: normalizeDefaultModel(source.defaultModel),
    butlerSessionId: text(source.butlerSessionId),
    speech: normalizeSpeech(source.speech),
  }
}

/**
 * 读设置。文件不存在、空文件、坏 JSON、形状不对，一律当空设置返回（不抛）。
 *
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
 * 写设置（只覆盖传进来的键，其余保持原样）。
 *
 * 这里不校验 `butlerSessionId` 的长度/类型：校验发生在唯一的写入口
 * （`src/web/routes.js` 的 `settingsRoute`），本函数只管合并且落盘。
 *
 * @param {string} workOrderRoot
 * @param {{ defaultModel?: object, butlerSessionId?: string }} patch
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
 *
 * @param {object} settings
 * @returns {string}
 */
export function butlerSessionOf(settings) {
  return text(settings && typeof settings === 'object' ? settings.butlerSessionId : '')
}

/**
 * 把设置翻成宿主 `AgentOptions` 的形状。
 *
 * 三个键全空就返回 `{}` —— 交给宿主按原样继承。只要 provider 与 model 都填了
 * 才认为「用户真的选了一个模型」；只填一半不猜另一半。
 *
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
