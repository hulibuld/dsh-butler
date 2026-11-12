/**
 * 配置 schema 与默认值 —— 单包唯一真源。
 *
 * t35 合并说明：原 plugins/dev-hub 与 plugins/dsh-plugin-team 各有一份 config.js，
 * 这里按键取并集，默认值只留一份。两处语义变化：
 *   1. 落盘根目录按任务书第 62 行用 `$DSH_HOME/butler/work_orders`（派生逻辑在 src/index.js），
 *      不再用 dev-hub —— 这不是顺手优化，是原文要求。
 *   2. `routing.*` / `skillsRoot` / `paths.docsRoot` 是**预留键，本版不生效**：
 *      单包不做模型调用覆写、不读 skill 目录；真正生效的是 chainsEnabled、security.*、teams.*、logLevel。
 */

import { CODES, fail } from './lib/errors.js'
import { PERMISSION_MODES } from './core/permission.js'
import { LEVELS } from './lib/log.js'
import { CHAIN_IDS } from './services/router.js'

/** 三档成员编制。 */
export const TEMPLATES = Object.freeze(['standard', 'slim', 'scaled'])

/**
 * 默认值。改这里必须同步 README 的配置表。
 */
export const defaults = Object.freeze({
  // 预留：空串 = 继承宿主运行时路由，本版不消费（见文件头第 2 条）
  routing: Object.freeze({
    provider: '',
    model: '',
    reasoningEffort: '',
  }),
  chainsEnabled: CHAIN_IDS,
  security: Object.freeze({
    allowIrreversible: false,
    requireConfirmEachTime: true,
  }),
  teams: Object.freeze({
    maxMembers: 3,
    defaultTemplate: 'standard',
    confirmMax: 2,
    reviewRound: 1,
  }),
  workOrderRoot: '',
  memoryRoot: '',
  skillsRoot: '',
  paths: Object.freeze({
    docsRoot: 'docs',
    reviewChecklist: 'docs/审查清单.md',
  }),
  logLevel: 'info',
  // butler.* 是「接线层」的开关，与上面的业务配置分开：
  //   enabled          true           接线生效（不接线等于这层白写）
  //   wake             true           只「被动被唤醒」，不是主动心跳
  //   publish          'draft-only'   只出草稿；真执行仍要 security.allowIrreversible
  //   publishMaxRetry  1              发布失败重试上限（任务书 §二.1）
  //   permission.mode  'normal'       动作面三档：full 不问 / normal 核心批准要同意 / readonly 只读放行其余先问
  butler: Object.freeze({
    enabled: true,
    wake: true,
    publish: 'draft-only',
    publishMaxRetry: 1,
    permission: Object.freeze({
      mode: 'normal',
    }),
  }),
})

/** publish 的三种模式。 */
export const PUBLISH_MODES = Object.freeze(['off', 'draft-only', 'execute'])

/**
 * 声明式 config schema —— **唯一真源**。
 *
 * 每个键写清类型、默认值、取值范围，`normalizeConfig` 逐条消费它。
 * 以前有两份解析：config.js 管业务键、src/index.js 的 `normalizeButler` 私有管 butler.*，
 * 于是 patch 里的 `butler.publishMaxRetry` 没有任何消费者（写了等于没写）。
 * 现在 butler.* 也在这张表里，加键必须同时加进 `defaults` 与这里，否则 `assertSchemaCoversDefaults` 会报。
 *
 * `type` 取值：'string' | 'number' | 'boolean' | 'string[]' | 'enum'
 */
export const CONFIG_SCHEMA = Object.freeze({
  routing: {
    provider: { type: 'string', default: defaults.routing.provider },
    model: { type: 'string', default: defaults.routing.model },
    reasoningEffort: { type: 'string', default: defaults.routing.reasoningEffort },
  },
  chainsEnabled: { type: 'string[]', default: defaults.chainsEnabled, of: CHAIN_IDS },
  security: {
    allowIrreversible: { type: 'boolean', default: defaults.security.allowIrreversible },
    requireConfirmEachTime: { type: 'boolean', default: defaults.security.requireConfirmEachTime },
  },
  teams: {
    maxMembers: { type: 'number', default: defaults.teams.maxMembers, min: 1, max: 12 },
    defaultTemplate: { type: 'enum', default: defaults.teams.defaultTemplate, values: TEMPLATES },
    confirmMax: { type: 'number', default: defaults.teams.confirmMax, min: 0, max: 5 },
    reviewRound: { type: 'number', default: defaults.teams.reviewRound, min: 1, max: 9 },
  },
  paths: {
    docsRoot: { type: 'string', default: defaults.paths.docsRoot },
    reviewChecklist: { type: 'string', default: defaults.paths.reviewChecklist },
  },
  workOrderRoot: { type: 'string', default: defaults.workOrderRoot },
  memoryRoot: { type: 'string', default: defaults.memoryRoot },
  skillsRoot: { type: 'string', default: defaults.skillsRoot },
  logLevel: { type: 'enum', default: defaults.logLevel, values: LEVELS },
  butler: {
    enabled: { type: 'boolean', default: defaults.butler.enabled },
    wake: { type: 'boolean', default: defaults.butler.wake },
    publish: { type: 'enum', default: defaults.butler.publish, values: PUBLISH_MODES },
    publishMaxRetry: { type: 'number', default: defaults.butler.publishMaxRetry, min: 0, max: 3 },
    permission: {
      mode: { type: 'enum', default: defaults.butler.permission.mode, values: PERMISSION_MODES },
    },
  },
})

/**
 * 列出 schema 里全部叶子路径（`teams.maxMembers` 这种点号形式）。
 *
 * 给 `cordis.patch.yml` 用：patch 里出现的每个键都必须能在这里查到，
 * 否则就是「写了没消费者」的键 —— 那类键会让运维以为改了就生效。
 *
 * @returns {string[]}
 */
export function schemaPaths() {
  const out = []
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix === '' ? key : `${prefix}.${key}`
      if (value && typeof value === 'object' && 'type' in value) out.push(path)
      else if (value && typeof value === 'object') walk(value, path)
    }
  }
  walk(CONFIG_SCHEMA, '')
  return out
}

/**
 * 按声明式 schema 取一个键的叶子定义。
 *
 * @param {string} path
 * @returns {object | undefined}
 */
export function schemaLeaf(path) {
  const parts = String(path).split('.')
  let node = CONFIG_SCHEMA
  for (const part of parts) {
    if (!node || typeof node !== 'object') return undefined
    node = node[part]
  }
  return node && typeof node === 'object' && 'type' in node ? node : undefined
}

/**
 * 自检：schema 与 defaults 必须逐键对齐（漏一个键就等于漏一个消费者的入口）。
 *
 * @returns {{ ok: true, paths: string[] } | { ok: false, fields: object[] }}
 */
export function assertSchemaCoversDefaults() {
  const paths = schemaPaths()
  const fields = []
  for (const path of paths) {
    const leaf = schemaLeaf(path)
    const actual = readPath(defaults, path)
    if (actual === undefined) {
      fields.push({ path: `defaults.${path}`, problem: 'schema 里有，defaults 里没有' })
      continue
    }
    if (leaf && leaf.default !== actual && !(Array.isArray(actual) && Array.isArray(leaf.default))) {
      fields.push({ path: `defaults.${path}`, problem: `与 schema 默认值不一致（schema=${JSON.stringify(leaf.default)}）` })
    }
  }
  return fields.length > 0 ? { ok: false, fields } : { ok: true, paths }
}

/**
 * @param {object} root
 * @param {string} path
 * @returns {unknown}
 */
function readPath(root, path) {
  let node = root
  for (const part of String(path).split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = node[part]
  }
  return node
}

/**
 * @typedef {object} DshButlerConfig
 * @property {{ provider: string, model: string, reasoningEffort: string }} routing
 * @property {string[]} chainsEnabled
 * @property {{ allowIrreversible: boolean, requireConfirmEachTime: boolean }} security
 * @property {{ maxMembers: number, defaultTemplate: string, confirmMax: number, reviewRound: number }} teams
 * @property {string} workOrderRoot
 * @property {string} memoryRoot
 * @property {string} skillsRoot
 * @property {{ docsRoot: string, reviewChecklist: string }} paths
 * @property {'debug'|'info'|'warn'|'error'} logLevel
 */

/**
 * 归一 + 校验配置。校验失败返回结构化错误（不抛），由装配层决定是否抛。
 *
 * @param {unknown} input
 * @returns {{ ok: true, config: DshButlerConfig }
 *          | { ok: false, code: string, message: string, fields: Array<{ path: string, problem: string }> }}
 */
export function normalizeConfig(input) {
  const raw = input && typeof input === 'object' ? /** @type {any} */ (input) : {}
  /** @type {Array<{ path: string, problem: string }>} */
  const problems = []

  const str = (value, path, fallback) => {
    if (value === undefined) return fallback
    if (typeof value !== 'string') {
      problems.push({ path, problem: '必须是字符串' })
      return fallback
    }
    return value
  }
  const num = (value, path, fallback, min, max) => {
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      problems.push({ path, problem: '必须是有限数字' })
      return fallback
    }
    if (value < min || value > max) {
      problems.push({ path, problem: `必须在 ${min} 到 ${max} 之间` })
      return fallback
    }
    return value
  }
  const bool = (value, path, fallback) => {
    if (value === undefined) return fallback
    if (typeof value !== 'boolean') {
      problems.push({ path, problem: '必须是布尔值' })
      return fallback
    }
    return value
  }

  const routingRaw = raw.routing && typeof raw.routing === 'object' ? raw.routing : {}
  const routing = {
    provider: str(routingRaw.provider, 'routing.provider', defaults.routing.provider),
    model: str(routingRaw.model, 'routing.model', defaults.routing.model),
    reasoningEffort: str(routingRaw.reasoningEffort, 'routing.reasoningEffort', defaults.routing.reasoningEffort),
  }

  const secRaw = raw.security && typeof raw.security === 'object' ? raw.security : {}
  const security = {
    allowIrreversible: bool(secRaw.allowIrreversible, 'security.allowIrreversible', defaults.security.allowIrreversible),
    requireConfirmEachTime: bool(secRaw.requireConfirmEachTime, 'security.requireConfirmEachTime', defaults.security.requireConfirmEachTime),
  }

  const teamsRaw = raw.teams && typeof raw.teams === 'object' ? raw.teams : {}
  const template = str(teamsRaw.defaultTemplate, 'teams.defaultTemplate', defaults.teams.defaultTemplate)
  if (!TEMPLATES.includes(template)) {
    problems.push({ path: 'teams.defaultTemplate', problem: `只能是 ${TEMPLATES.join(' / ')}` })
  }
  const teams = {
    maxMembers: num(teamsRaw.maxMembers, 'teams.maxMembers', defaults.teams.maxMembers, 1, 12),
    defaultTemplate: template,
    confirmMax: num(teamsRaw.confirmMax, 'teams.confirmMax', defaults.teams.confirmMax, 0, 5),
    reviewRound: num(teamsRaw.reviewRound, 'teams.reviewRound', defaults.teams.reviewRound, 1, 9),
  }

  const chainsInput = Array.isArray(raw.chainsEnabled)
    ? raw.chainsEnabled
    : Array.isArray(raw.chains && raw.chains.enabled)
      ? raw.chains.enabled
      : undefined

  let chainsEnabled = [...defaults.chainsEnabled]
  if (chainsInput !== undefined) {
    const unknown = chainsInput.filter((chain) => !CHAIN_IDS.includes(chain))
    if (unknown.length > 0) {
      problems.push({ path: 'chainsEnabled', problem: `未知的链 id：${unknown.join('、')}` })
    }
    if (chainsInput.length === 0) {
      problems.push({ path: 'chainsEnabled', problem: '不能为空，至少要留一条链' })
    }
    chainsEnabled = chainsInput.filter((chain) => CHAIN_IDS.includes(chain))
  }

  const pathsRaw = raw.paths && typeof raw.paths === 'object' ? raw.paths : {}
  const paths = {
    docsRoot: str(pathsRaw.docsRoot, 'paths.docsRoot', defaults.paths.docsRoot),
    reviewChecklist: str(pathsRaw.reviewChecklist, 'paths.reviewChecklist', defaults.paths.reviewChecklist),
  }

  const butlerRaw = raw.butler && typeof raw.butler === 'object' ? raw.butler : {}
  const publish = str(butlerRaw.publish, 'butler.publish', defaults.butler.publish)
  if (!PUBLISH_MODES.includes(publish)) {
    problems.push({ path: 'butler.publish', problem: `只能是 ${PUBLISH_MODES.join(' / ')}` })
  }
  const permissionRaw = butlerRaw.permission && typeof butlerRaw.permission === 'object' ? butlerRaw.permission : {}
  const permissionMode = str(permissionRaw.mode, 'butler.permission.mode', defaults.butler.permission.mode)
  if (!PERMISSION_MODES.includes(permissionMode)) {
    problems.push({ path: 'butler.permission.mode', problem: `只能是 ${PERMISSION_MODES.join(' / ')}` })
  }
  const butler = {
    enabled: bool(butlerRaw.enabled, 'butler.enabled', defaults.butler.enabled),
    wake: bool(butlerRaw.wake, 'butler.wake', defaults.butler.wake),
    publish: /** @type {'off'|'draft-only'|'execute'} */ (publish),
    publishMaxRetry: num(butlerRaw.publishMaxRetry, 'butler.publishMaxRetry', defaults.butler.publishMaxRetry, 0, 3),
    permission: {
      mode: /** @type {'full'|'normal'|'readonly'} */ (permissionMode),
    },
  }

  const logLevel = str(raw.logLevel, 'logLevel', defaults.logLevel)
  if (!LEVELS.includes(logLevel)) {
    problems.push({ path: 'logLevel', problem: `只能是 ${LEVELS.join(' / ')}` })
  }

  if (problems.length > 0) {
    return fail(CODES.CONFIG_INVALID, `配置有 ${problems.length} 处问题。`, { fields: problems })
  }

  return {
    ok: true,
    config: {
      routing,
      chainsEnabled,
      security,
      teams,
      paths,
      logLevel: /** @type {DshButlerConfig['logLevel']} */ (logLevel),
      workOrderRoot: str(raw.workOrderRoot, 'workOrderRoot', defaults.workOrderRoot),
      memoryRoot: str(raw.memoryRoot, 'memoryRoot', defaults.memoryRoot),
      skillsRoot: str(raw.skillsRoot, 'skillsRoot', defaults.skillsRoot),
      butler,
    },
  }
}
