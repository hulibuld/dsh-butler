/**
 * 配置 schema 与默认值 —— 单包唯一真源。
 *   1. 落盘根目录按任务书第 62 行用 `$DSH_HOME/butler/work_orders`（派生逻辑在 src/index.js），
 *   2. `routing.*` / `skillsRoot` / `paths.docsRoot` 是**预留键，本版不生效**：
 */

import { CODES, fail } from './lib/errors.js'
import { PERMISSION_MODES } from './core/permission.js'
import { LEVELS } from './lib/log.js'
import { CHAIN_IDS } from './services/router.js'
// 凭据格式的唯一真源：config 层与运行期共用同一份解析，避免「配置层说行、运行期判 deny」。
// 这三个文件只依赖 node:crypto，不会与 config.js 形成循环。
import { describeStoredHash } from './auth/hash.js'
import { parseSharedTokenDigest } from './auth/token.js'
import { decodeSecret } from './auth/totp.js'

/** 三档成员编制。 */
export const TEMPLATES = Object.freeze(['standard', 'slim', 'scaled'])

/** 默认值。改这里必须同步 README 的配置表。 */
export const defaults = Object.freeze({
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
// （细节见 docs/决定/）
  //   permission.role  ''             本机绑定的岗位；**留空 = 不带岗位，走两参老路径**
  butler: Object.freeze({
    enabled: true,
    wake: true,
    publish: 'draft-only',
    publishMaxRetry: 1,
    permission: Object.freeze({
      mode: 'normal',
      role: '',
    }),
  }),
  // ── W0 预留面 ──────────────────────────────────────────────────────
  //
  // 这一批只「开位」，不实现。为什么先开：后面要同时改 config / web / client 的
  // 有好几件，分头改会重演「两个人整文件覆盖」那次事故（suite-org 228 → 187）。
  // 一次开好，其余任务只读这张表。
  //
  // 默认值一律取**关闭侧**：衡量标准是「忘了配会怎样」。忘配就默认开的功能，
  // 装上的第一天就会开始做事，而用户还没同意。
  im: Object.freeze({
    outbound: Object.freeze({
      enabled: false,
      maxAttempts: 3,
      baseDelayMs: 2000,
      chunkBytes: 4000,
      outboxPath: '',
    }),
  }),
  kb: Object.freeze({
    routes: Object.freeze({
      fts: true,
      structured: true,
      semantic: true,
      fuse: 'rrf',
      rrfK: 60,
    }),
    chunk: Object.freeze({
      size: 1200,
      overlap: 150,
    }),
  }),
  gate: Object.freeze({
    enabled: true,
    rules: Object.freeze([]),
    allowTools: Object.freeze([]),
    denyTools: Object.freeze([]),
    autoApprove: Object.freeze([]),
  }),
  orders: Object.freeze({
    dag: Object.freeze({
      enabled: true,
      maxDepth: 8,
    }),
  }),
  sessions: Object.freeze({
    index: false,
    root: '',
  }),
  memory: Object.freeze({
    longTerm: false,
    dir: '',
    encrypt: false,
  }),
  auth: Object.freeze({
    enabled: false,
    mode: 'none',
    passwordHash: '',
    sharedTokenHash: '',
    totpSecret: '',
    sessionTtlMin: 120,
    maxFailPerMin: 5,
    lockMinutes: 5,
  }),
  deploy: Object.freeze({
    healthPath: '/health',
  }),
})

/** publish 的三种模式。 */
export const PUBLISH_MODES = Object.freeze(['off', 'draft-only', 'execute'])

/**
 * IM 渠道 —— **唯一真源**。
 *
 * 为什么收敛到六条（五个平台 + 一个别名）：
 *   · `lark` 是飞书的国际版，协议同一套，所以它是 `feishu` 的别名而不是第七个平台；
 *   · 另外几个市面上的 IM 平台没有接，留着只会让设置页列出填不了的渠道。
 *
 * 这张表被三处读：本文件、`src/web/routes.js`、`src/org/model.js`。
 * 三处各写一份就是三套真源，所以断言要求「一条断言同时读两边、逐字相等」。
 */
export const IM_CHANNEL_IDS = Object.freeze(['weixin', 'wecom', 'dingtalk', 'feishu', 'lark', 'qq'])

/**
 * 每个渠道支持哪种会话形态。
 *
 * `p2p` = 单聊，`group` = 群聊。两者在验签、去重键、限速口径上都不一样，
 * 所以这属于**契约**而不是界面文案，放在这里由配置层统一给。
 * `lark` 与 `feishu` 同一套协议，形态也一致 —— 这是别名的含义，不是两套能力。
 */
export const IM_CHANNEL_CHAT_TYPES = Object.freeze({
  weixin: Object.freeze(['p2p', 'group']),
  wecom: Object.freeze(['p2p', 'group']),
  dingtalk: Object.freeze(['p2p', 'group']),
  feishu: Object.freeze(['p2p', 'group']),
  lark: Object.freeze(['p2p', 'group']),
  qq: Object.freeze(['p2p', 'group']),
})

/**
 * 渠道别名：`lark` 指向 `feishu`。
 *
 * 飞书与 Lark 是同一套协议的国内版与国际版域名，不是两个平台。
 * 显式写出来而不是靠"两张表长得一样"暗示：以后加验签、加限速时，
 * 读代码的人需要一眼看出「这两个 id 走同一条实现」，而不是自己去比对。
 */
export const IM_CHANNEL_ALIASES = Object.freeze({ lark: 'feishu' })

/** 检索融合方式。`rrf` = Reciprocal Rank Fusion（按名次倒数加权，不依赖分数可比性）。 */
export const KB_FUSE_MODES = Object.freeze(['rrf'])

/** 鉴权模式。`none` 是默认：本插件默认装在单机 profile 里，没有远端入口。 */
export const AUTH_MODES = Object.freeze(['none', 'password', 'shared-token', 'totp'])

/**
 * 声明式 config schema —— **唯一真源**。
 * 现在 butler.* 也在这张表里，加键必须同时加进 `defaults` 与这里，否则 `assertSchemaCoversDefaults` 会报。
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
      role: { type: 'string', default: defaults.butler.permission.role },
    },
  },

  // ── W0 预留面（只开位，不实现）──
  // 每个键都必须在 defaults 里有一份同值：assertSchemaCoversDefaults 逐键比对，
  // 少一处就在这里报，不会等到运行时才发现「配了没生效」。
  im: {
    outbound: {
      enabled: { type: 'boolean', default: defaults.im.outbound.enabled },
      maxAttempts: { type: 'number', default: defaults.im.outbound.maxAttempts, min: 1, max: 10 },
      baseDelayMs: { type: 'number', default: defaults.im.outbound.baseDelayMs, min: 0, max: 60000 },
      chunkBytes: { type: 'number', default: defaults.im.outbound.chunkBytes, min: 200, max: 65536 },
      outboxPath: { type: 'string', default: defaults.im.outbound.outboxPath },
    },
  },
  kb: {
    routes: {
      fts: { type: 'boolean', default: defaults.kb.routes.fts },
      structured: { type: 'boolean', default: defaults.kb.routes.structured },
      semantic: { type: 'boolean', default: defaults.kb.routes.semantic },
      fuse: { type: 'enum', default: defaults.kb.routes.fuse, values: KB_FUSE_MODES },
      rrfK: { type: 'number', default: defaults.kb.routes.rrfK, min: 1, max: 1000 },
    },
    chunk: {
      size: { type: 'number', default: defaults.kb.chunk.size, min: 100, max: 8000 },
      overlap: { type: 'number', default: defaults.kb.chunk.overlap, min: 0, max: 4000 },
    },
  },
  gate: {
    enabled: { type: 'boolean', default: defaults.gate.enabled },
    // 三张表都是 string[]：规则 id、工具名的白/黑名单、可自动批准的动作。
    // 空数组是安全的取向 —— 「没配」= 没有豁免，不是全部豁免。
    rules: { type: 'string[]', default: defaults.gate.rules },
    allowTools: { type: 'string[]', default: defaults.gate.allowTools },
    denyTools: { type: 'string[]', default: defaults.gate.denyTools },
    autoApprove: { type: 'string[]', default: defaults.gate.autoApprove },
  },
  orders: {
    dag: {
      enabled: { type: 'boolean', default: defaults.orders.dag.enabled },
      maxDepth: { type: 'number', default: defaults.orders.dag.maxDepth, min: 1, max: 32 },
    },
  },
  sessions: {
    index: { type: 'boolean', default: defaults.sessions.index },
    root: { type: 'string', default: defaults.sessions.root },
  },
  memory: {
    longTerm: { type: 'boolean', default: defaults.memory.longTerm },
    dir: { type: 'string', default: defaults.memory.dir },
    encrypt: { type: 'boolean', default: defaults.memory.encrypt },
  },
  auth: {
    enabled: { type: 'boolean', default: defaults.auth.enabled },
    mode: { type: 'enum', default: defaults.auth.mode, values: AUTH_MODES },
    // 四个都是**哈希**或密文，不存明文：配置会跟着 patch 层落盘。
    passwordHash: { type: 'string', default: defaults.auth.passwordHash },
    sharedTokenHash: { type: 'string', default: defaults.auth.sharedTokenHash },
    totpSecret: { type: 'string', default: defaults.auth.totpSecret },
    sessionTtlMin: { type: 'number', default: defaults.auth.sessionTtlMin, min: 1, max: 10080 },
    maxFailPerMin: { type: 'number', default: defaults.auth.maxFailPerMin, min: 1, max: 100 },
    lockMinutes: { type: 'number', default: defaults.auth.lockMinutes, min: 0, max: 1440 },
  },
  deploy: {
    healthPath: { type: 'string', default: defaults.deploy.healthPath },
  },
})

/**
 * 列出 schema 里全部叶子路径（`teams.maxMembers` 这种点号形式）。
 * 给 `cordis.patch.yml` 用：patch 里出现的每个键都必须能在这里查到，
 * 否则就是「写了没消费者」的键 —— 那类键会让运维以为改了就生效。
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
  const permissionRole = str(permissionRaw.role, 'butler.permission.role', defaults.butler.permission.role).trim()

  const butler = {
    enabled: bool(butlerRaw.enabled, 'butler.enabled', defaults.butler.enabled),
    wake: bool(butlerRaw.wake, 'butler.wake', defaults.butler.wake),
    publish: /** @type {'off'|'draft-only'|'execute'} */ (publish),
    publishMaxRetry: num(butlerRaw.publishMaxRetry, 'butler.publishMaxRetry', defaults.butler.publishMaxRetry, 0, 3),
    permission: {
      mode: /** @type {'full'|'normal'|'readonly'} */ (permissionMode),
      role: permissionRole,
    },
  }

  const logLevel = str(raw.logLevel, 'logLevel', defaults.logLevel)
  if (!LEVELS.includes(logLevel)) {
    problems.push({ path: 'logLevel', problem: `只能是 ${LEVELS.join(' / ')}` })
  }

  // ── W0 预留面的归一化 ────────────────────────────────────────────
  //
  // 开了位但 normalizeConfig 不认，等于「配了没用」—— 那是这个仓库踩过的
  // 「写了没消费者」的另一种形态。所以 schema 里有的块，这里逐个过一遍。
  // 这里只做类型与取值校验，不派生任何业务行为（本任务不实现功能）。
  const blockOf = (key) => (raw[key] && typeof raw[key] === 'object' && !Array.isArray(raw[key]) ? raw[key] : {})
  const listOf = (value, path) => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) {
      problems.push({ path, problem: '必须是字符串数组' })
      return undefined
    }
    const clean = []
    for (const item of value) {
      if (typeof item !== 'string') {
        problems.push({ path, problem: '数组里每一项都必须是字符串' })
        continue
      }
      const text = item.trim()
      if (text !== '') clean.push(text)
    }
    return clean
  }

  const imRaw = blockOf('im')
  const imOutboundRaw = imRaw.outbound && typeof imRaw.outbound === 'object' ? imRaw.outbound : {}
  const im = {
    outbound: {
      enabled: bool(imOutboundRaw.enabled, 'im.outbound.enabled', defaults.im.outbound.enabled),
      maxAttempts: num(imOutboundRaw.maxAttempts, 'im.outbound.maxAttempts', defaults.im.outbound.maxAttempts, 1, 10),
      baseDelayMs: num(imOutboundRaw.baseDelayMs, 'im.outbound.baseDelayMs', defaults.im.outbound.baseDelayMs, 0, 60000),
      chunkBytes: num(imOutboundRaw.chunkBytes, 'im.outbound.chunkBytes', defaults.im.outbound.chunkBytes, 200, 65536),
      outboxPath: str(imOutboundRaw.outboxPath, 'im.outbound.outboxPath', defaults.im.outbound.outboxPath),
    },
  }

  const kbRaw = blockOf('kb')
  const kbRoutesRaw = kbRaw.routes && typeof kbRaw.routes === 'object' ? kbRaw.routes : {}
  const kbChunkRaw = kbRaw.chunk && typeof kbRaw.chunk === 'object' ? kbRaw.chunk : {}
  const fuse = str(kbRoutesRaw.fuse, 'kb.routes.fuse', defaults.kb.routes.fuse)
  if (!KB_FUSE_MODES.includes(fuse)) {
    problems.push({ path: 'kb.routes.fuse', problem: `只能是 ${KB_FUSE_MODES.join(' / ')}` })
  }
  const chunkSize = num(kbChunkRaw.size, 'kb.chunk.size', defaults.kb.chunk.size, 100, 8000)
  const chunkOverlap = num(kbChunkRaw.overlap, 'kb.chunk.overlap', defaults.kb.chunk.overlap, 0, 4000)
  // overlap 必须小于 size，否则切片不前进 —— 这是个死循环级的配置错误，
  // 不在 schema 的 min/max 里能表达，所以在这里单独判。
  if (chunkOverlap >= chunkSize) {
    problems.push({ path: 'kb.chunk.overlap', problem: `必须小于 kb.chunk.size（当前 overlap=${chunkOverlap}、size=${chunkSize}）` })
  }
  const kb = {
    routes: {
      fts: bool(kbRoutesRaw.fts, 'kb.routes.fts', defaults.kb.routes.fts),
      structured: bool(kbRoutesRaw.structured, 'kb.routes.structured', defaults.kb.routes.structured),
      semantic: bool(kbRoutesRaw.semantic, 'kb.routes.semantic', defaults.kb.routes.semantic),
      fuse: /** @type {'rrf'} */ (fuse),
      rrfK: num(kbRoutesRaw.rrfK, 'kb.routes.rrfK', defaults.kb.routes.rrfK, 1, 1000),
    },
    chunk: {
      size: chunkSize,
      overlap: chunkOverlap,
    },
  }

  const gateRaw = blockOf('gate')
  const gate = {
    enabled: bool(gateRaw.enabled, 'gate.enabled', defaults.gate.enabled),
    rules: listOf(gateRaw.rules, 'gate.rules') ?? [...defaults.gate.rules],
    allowTools: listOf(gateRaw.allowTools, 'gate.allowTools') ?? [...defaults.gate.allowTools],
    denyTools: listOf(gateRaw.denyTools, 'gate.denyTools') ?? [...defaults.gate.denyTools],
    autoApprove: listOf(gateRaw.autoApprove, 'gate.autoApprove') ?? [...defaults.gate.autoApprove],
  }
  // 同一个工具同时在白名单与黑名单里：黑名单优先是常识，但让人知道更好，
  // 否则运维改白名单时会以为生效了。
  const bothSides = gate.allowTools.filter((name) => gate.denyTools.includes(name))
  if (bothSides.length > 0) {
    problems.push({
      path: 'gate.allowTools',
      problem: `与 gate.denyTools 同时命中（${bothSides.join('、')}）；黑名单优先，请二选一`,
    })
  }

  const ordersRaw = blockOf('orders')
  const ordersDagRaw = ordersRaw.dag && typeof ordersRaw.dag === 'object' ? ordersRaw.dag : {}
  const orders = {
    dag: {
      enabled: bool(ordersDagRaw.enabled, 'orders.dag.enabled', defaults.orders.dag.enabled),
      maxDepth: num(ordersDagRaw.maxDepth, 'orders.dag.maxDepth', defaults.orders.dag.maxDepth, 1, 32),
    },
  }

  const sessionsRaw = blockOf('sessions')
  const sessions = {
    index: bool(sessionsRaw.index, 'sessions.index', defaults.sessions.index),
    root: str(sessionsRaw.root, 'sessions.root', defaults.sessions.root),
  }

  const memoryRaw = blockOf('memory')
  const memory = {
    longTerm: bool(memoryRaw.longTerm, 'memory.longTerm', defaults.memory.longTerm),
    dir: str(memoryRaw.dir, 'memory.dir', defaults.memory.dir),
    encrypt: bool(memoryRaw.encrypt, 'memory.encrypt', defaults.memory.encrypt),
  }

  const authRaw = blockOf('auth')
  const authMode = str(authRaw.mode, 'auth.mode', defaults.auth.mode)
  if (!AUTH_MODES.includes(authMode)) {
    problems.push({ path: 'auth.mode', problem: `只能是 ${AUTH_MODES.join(' / ')}` })
  }
  const auth = {
    enabled: bool(authRaw.enabled, 'auth.enabled', defaults.auth.enabled),
    mode: /** @type {'none'|'password'|'shared-token'|'totp'} */ (authMode),
    passwordHash: str(authRaw.passwordHash, 'auth.passwordHash', defaults.auth.passwordHash),
    sharedTokenHash: str(authRaw.sharedTokenHash, 'auth.sharedTokenHash', defaults.auth.sharedTokenHash),
    totpSecret: str(authRaw.totpSecret, 'auth.totpSecret', defaults.auth.totpSecret),
    sessionTtlMin: num(authRaw.sessionTtlMin, 'auth.sessionTtlMin', defaults.auth.sessionTtlMin, 1, 10080),
    maxFailPerMin: num(authRaw.maxFailPerMin, 'auth.maxFailPerMin', defaults.auth.maxFailPerMin, 1, 100),
    lockMinutes: num(authRaw.lockMinutes, 'auth.lockMinutes', defaults.auth.lockMinutes, 0, 1440),
  }
  // enabled=true 但模式是 none：等于开着门却不上锁。这不是非法配置，
  // 但必须让人看见 —— 否则「我开了鉴权」和「我配了鉴权」会混成一句。
  if (auth.enabled === true && auth.mode === 'none') {
    problems.push({
      path: 'auth.mode',
      problem: 'auth.enabled=true 时 mode 不能是 none；要么配一种模式，要么把 enabled 关掉',
    })
  }
  // ── 开了认证但凭据是空的：配置层就拒，不等运行期 ──
  //
  // 为什么这条必须在配置层：`auth.enabled=true` + 空 `passwordHash` 会退化成
  // 「空凭据判通过」（`Buffer.from('', 'hex').length === 0`，而
  // `timingSafeEqual(空, 空) === true`）。运行期 verify 会拒，但那时机器已经起来了、
  // 端口已经听了 —— 运维看到的是「登录不上」，而真正的事实是「根本没设口令」。
  // 配置层拒是「一改就看见」，代价为零。
  //
  // 判据与运行期**共用同一份格式知识**（`describeStoredHash`），不在这里另写正则：
  // 两处各写一份就会出现「配置层说行、运行期判 deny」的双源结论。
  if (auth.enabled === true && auth.mode === 'password') {
    const described = describeStoredHash(auth.passwordHash)
    if (!described.ok) {
      problems.push({
        path: 'auth.passwordHash',
        problem: `mode=password 时 passwordHash 必须是可用的 scrypt$N$r$p$salt$hash 串：${described.reason}`,
      })
    }
  }
  if (auth.enabled === true && auth.mode === 'shared-token') {
    const parsed = parseSharedTokenDigest(auth.sharedTokenHash)
    if (!parsed.ok) {
      problems.push({
        path: 'auth.sharedTokenHash',
        problem: `mode=shared-token 时 sharedTokenHash 必须是 sha256:<64 位小写 hex>：${parsed.reason}`,
      })
    }
  }
  // TOTP 模式：secret 非空且能解出字节。这里只调 decodeSecret，不校验具体码 ——
  // 码是时间相关的，配置期没有「正确的码」可言。
  if (auth.enabled === true && auth.mode === 'totp') {
    if (auth.totpSecret.trim() === '') {
      problems.push({
        path: 'auth.totpSecret',
        problem: 'mode=totp 时 totpSecret 不能为空；拿认证器 App 的 secret（base32）填进来',
      })
    } else {
      try {
        decodeSecret(auth.totpSecret)
      } catch (error) {
        problems.push({
          path: 'auth.totpSecret',
          problem: `totpSecret 解不出密钥字节：${error?.message ?? error}`,
        })
      }
    }
    // TOTP 是**第二**因子，第一因子仍然是口令。所以这个模式同时要求 passwordHash。
    const described = describeStoredHash(auth.passwordHash)
    if (!described.ok) {
      problems.push({
        path: 'auth.passwordHash',
        problem: `mode=totp 时第一因子（口令）也要配齐，passwordHash 不可用：${described.reason}`,
      })
    }
  }

  const deployRaw = blockOf('deploy')
  const healthPath = str(deployRaw.healthPath, 'deploy.healthPath', defaults.deploy.healthPath).trim()
  if (healthPath !== '' && !healthPath.startsWith('/')) {
    problems.push({ path: 'deploy.healthPath', problem: '必须是绝对路径（以 / 开头）' })
  }
  const deploy = { healthPath }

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
      im,
      kb,
      gate,
      orders,
      sessions,
      memory,
      auth,
      deploy,
    },
  }
}
