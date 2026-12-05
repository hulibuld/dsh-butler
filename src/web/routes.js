/**
 * `/api/dsh-butler` 的十五条路由 —— 数据端点是源函数的原样出口。
 *   - 每个端点只做三件事：guard → 读 body → 调用既有只读函数。
 * 只做「按 UTC 日分片取尾部若干行 → JSON.parse」，不做聚合、不做过滤、不补字段。
 */

import { PERMISSION_MODES, describeMode } from '../core/permission.js'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { collectDashboard } from '../services/dashboard.js'
import { auditRoot, recordAudit } from '../core/audit.js'
import { chooseModel, describePolicy, sizeOf } from '../model/policy.js'
import { publicSurfaces } from '../org/surface.js'
import { listChannels } from '../model/channels.js'
import { createRateTracker } from '../host/rate-tracker.js'
import { BUTLER_SESSION_ID_MAX, butlerSessionOf, readSettings, settingsPath, writeSettings } from '../core/settings.js'
import { butlerWorkspaceDir } from '../core/butler-workspace-guide.js'
import {
  SPEECH_HTTP_STATUS,
  normalizeSpeech,
  publicSpeechCapabilities,
  synthesizeSpeech,
} from '../core/speech.js'
import { appendBeacon, normalizeBeacon } from '../core/beacon.js'
import { EFFORT_TO_HOST } from '../session/launcher.js'
import { guard, eventsRequestAllowed, isBridgeRequestAllowed, readJsonBody, writeJson } from './http.js'
import { resolveService } from '../lib/host-api.js'
// IM 渠道表的唯一真源在 config.js。这里只取别名，不复制一份数组。
import { IM_CHANNEL_IDS as CONFIG_IM_CHANNEL_IDS } from '../config.js'
// t8：IM 入站、知识库分域、组织数据读取口。
//
// 组织数据只有一处读法（src/knowledge/org-source.js）—— 界面、IM、知识库三处共用同一份，
// 各读一次盘会让「IM 认为这个人在职、界面认为他不在」这种矛盾迟早出现。
//
// 这三个 import 曾经被一次整文件回滚抹掉过（函数体还在、import 没了），
// 而 smoke 当时是绿的 —— 因为冒烟不经过这三条路径。所以 suite-im-v2 里
// 有一条断言直接调 /kb/search 与 /whoami 的真 handler：缺 import 会当场
// ReferenceError，不会以"绿"的形式混过去。
// 权限判定：/kb/search 要在检索**之前**先判一次「这个岗位能不能读知识库」。
// 这一条不是装饰 —— 它是 C30「矩阵被真实请求读到」在 web 层的第二个落点
//（第一个在 team-service 的 requireGate）。在此之前，界面与检索都不经过矩阵。
import { gateFor } from '../core/permission.js'
import { createDedupe, dedupePath, handleInbound, headerOf } from '../im/index.js'
import { retrieve } from '../knowledge/index.js'
import { readOrgState } from '../knowledge/org-source.js'

/** 桥的路径前缀。 */
export const BRIDGE_PREFIX = '/api/dsh-butler'

/** 端点路径（`exact`，无尾斜杠）。 */
export const BRIDGE_PATHS = Object.freeze({
  board: `${BRIDGE_PREFIX}/board`,
  advance: `${BRIDGE_PREFIX}/advance`,
  dashboard: `${BRIDGE_PREFIX}/dashboard`,
  policy: `${BRIDGE_PREFIX}/policy`,
  audit: `${BRIDGE_PREFIX}/audit`,
  rate: `${BRIDGE_PREFIX}/rate`,
  settings: `${BRIDGE_PREFIX}/settings`,
  presets: `${BRIDGE_PREFIX}/presets`,
  events: `${BRIDGE_PREFIX}/events`,
  speech: `${BRIDGE_PREFIX}/speech`,
  speechCapabilities: `${BRIDGE_PREFIX}/speech-capabilities`,
  beacon: `${BRIDGE_PREFIX}/beacon`,
  session: `${BRIDGE_PREFIX}/session`,
  im: `${BRIDGE_PREFIX}/im`,
  bootstrap: `${BRIDGE_PREFIX}/bootstrap`,
  // 身份自证：这台机器**服务端**认为你是谁、什么档位、能看哪些面。
  // 客户端不许自己回答这三个问题 —— 见 whoamiRoute 的文件内注释。
  whoami: `${BRIDGE_PREFIX}/whoami`,
  // 知识库检索：按岗位知识域裁过的检索口。请求体里没有 collections 这个键。
  kbSearch: `${BRIDGE_PREFIX}/kb/search`,
  // ── W0 预留面：四条端点先占位，返回 501 ──
  //
  // 为什么先占位而不是等实现时再加：这四条与 `/kb/search`、`/im` 同属知识库与
  // IM 两块，实现方是不同任务。位先开好，后面各自只填 handler，
  // 不会再去动 BRIDGE_PATHS 与 web/index.js 这两处并发冲突点。
  kbAdmin: `${BRIDGE_PREFIX}/kb/admin`,
  imOutbound: `${BRIDGE_PREFIX}/im/outbound`,
  gateRules: `${BRIDGE_PREFIX}/gate/rules`,
  sessions: `${BRIDGE_PREFIX}/sessions`,
  // 健康检查：**根路径 `/health`，不带 `/api/dsh-butler` 前缀**。
  //
  // 三个理由，每个都决定了这个值是写死的：
  //
  // 1. `src/auth/middleware.js:60` 的 `EXEMPT_PATHS = ['/health']` 是根路径，
  //    而 `isExemptPath` 做的是**精确匹配**（`exempt.includes(trimmed)`）。
  //    写成 `/api/dsh-butler/health` 就永远对不上，豁免形同虚设 ——
  //    而那种失效不会报错，只会让 systemd 探针拿到 401。
  // 2. `config.js` 的 `deploy.healthPath` 默认值也是 `/health`。
  //    两处不一致的话，「配置说 /health、实际挂在别处」会让人查很久。
  // 3. systemd / Caddy / k8s 的探针惯例就是根级 `/health`。
  //    放在 API 前缀下意味着每个部署都要多写一段 rewrite。
  //
  // 前缀不被连带豁免：`/health-admin` 与 `/health.json` 都不等于 `/health`，
  // `includes` 是精确匹配所以不会被豁免 —— 这三条有断言钉着。
  health: '/health',
})

/** 桥自己的传输层错误码（不往 `lib/errors.js` 的 `E_*` 业务码里塞）。 */
export const BRIDGE_CODES = Object.freeze({
  badRequest: 'bridge-bad-request',
  failed: 'bridge-failed',
  forbidden: 'forbidden',
  confirmRequired: 'E_IRREVERSIBLE_NEEDS_CONFIRM',
})

/**
 * 失败结果 → HTTP 状态码。
 * @param {{code?: string, httpStatus?: number}} result
 * @returns {number}
 */
export function statusForFailure(result) {
  const explicit = result && typeof result === 'object' ? result.httpStatus : undefined
  if (Number.isInteger(explicit) && explicit >= 400 && explicit <= 599) return explicit

  const code = result && typeof result === 'object' ? result.code : undefined
  if (code === BRIDGE_CODES.badRequest) return 400
  if (code === BRIDGE_CODES.forbidden) return 403
  if (code === BRIDGE_CODES.confirmRequired) return 409
  return 500
}

/**
 * 读 body 并归一成「一个 JSON 对象」。
 * 空 body 当 `{}`：契约 §1.3 明写 `/dashboard` 的请求体「必须是 `{}`（或省略）」，
 * @param {object} req
 * @returns {Promise<{ ok: true, body: object } | { ok: false, code: string, message: string }>}
 */
async function readObjectBody(req) {
  const read = await readJsonBody(req)
  if (!read.ok) return read
  const value = read.value
  if (value === undefined) return { ok: true, body: {} }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, code: BRIDGE_CODES.badRequest, message: 'body must be a JSON object' }
  }
  return { ok: true, body: value }
}

/**
 * 把 router 的失败分支收成一个地方（契约 §1.2 的失败表）。
 * @param {object} res
 * @param {object} result `{ ok:false, code, message }`
 */
export function writeFailure(res, result) {
  const code = result.code ?? BRIDGE_CODES.failed
  const status = statusForFailure(result)
  const extra = {}
  if (typeof result.decision === 'string') extra.decision = result.decision
  if (typeof result.action === 'string') extra.action = result.action
  if (typeof result.mode === 'string') extra.mode = result.mode
  writeJson(res, status, { ok: false, code, message: result.message ?? 'bridge failed', ...extra })
}

/**
 * 包一层：异常一律 500 + `bridge-failed`，不吐 stack。
 * @param {(req: object, res: object) => Promise<void>} fn
 * @returns {(req: object, res: object) => Promise<void>}
 */
function guardedDataRoute(fn) {
  return async (req, res) => {
    if (!guard(req, res)) return
    try {
      await fn(req, res)
    } catch (error) {
      writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * `POST /board`：`team-service.listWorkOrders()` 原样透传。
 * 未知键忽略（客户端可能带 `_` 前缀的本地状态键，契约 §1.2）。
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function boardRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const service = runtime?.service
    if (!service || typeof service.listWorkOrders !== 'function') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: '团队服务未挂上：listWorkOrders 不可用，看板读不到工单。',
      })
    }

    const data = await service.listWorkOrders({ includeArchived: read.body.includeArchived === true })
    writeJson(res, 200, { ok: true, data })
  })
}

/**
 * 看板能点的四件事 —— 用户可推的四条边各对应一个服务方法。
 * 键是客户端发的 `to`，值是 `team-service` 上已有的方法名：桥不自己判状态机，
 * 只把「点哪一下」翻译成「调哪个方法」，合法性与文案都在服务层。
 */
export const ADVANCE_TARGETS = Object.freeze({
  confirmed: 'confirmWorkOrder',
  dispatched: 'dispatchWorkOrder',
  cancelled: 'cancelWorkOrder',
  closed: 'closeWorkOrder',
  running: 'resumeWorkOrder',
})

/**
 * `POST /advance`：看板上的一次点击 → 服务层的一次状态推进。
 * body `{ workOrderId, to }`。`to` 只认 `ADVANCE_TARGETS` 的四个键（draft→confirmed、
 * *→cancelled、有结论→closed、interrupted→running），其余一律 400。
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function advanceRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const workOrderId = typeof read.body.workOrderId === 'string' ? read.body.workOrderId.trim() : ''
    if (workOrderId === '') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: 'advance 必须带 workOrderId（非空字符串）。',
      })
    }

    const to = typeof read.body.to === 'string' ? read.body.to.trim() : ''
    const method = Object.prototype.hasOwnProperty.call(ADVANCE_TARGETS, to) ? ADVANCE_TARGETS[to] : ''
    if (method === '') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: 'advance 的 to 只认 ' + Object.keys(ADVANCE_TARGETS).join(' / ') + '，收到的是「' + to + '」。',
      })
    }

    const service = runtime?.service
    if (!service || typeof service[method] !== 'function') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: '团队服务未挂上：' + method + ' 不可用，看板点不动这张单。',
      })
    }

    const data = await service[method]({ workOrderId, confirmed: read.body.confirmed === true })
    if (!data || data.ok !== true) return writeFailure(res, data)
    writeJson(res, 200, { ok: true, data })
  })
}

/**
 * `POST /dashboard`：`collectDashboard(runtime)` 的原样出口。
 * 不接受任何参数：读取根由装配期决定（`runtime.home` / `runtime.workOrderRoot`），
 * 不由请求方指定。带未知键直接 400 —— 静默忽略会让人以为「传了生效了」。
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function dashboardRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const keys = Object.keys(read.body)
    if (keys.length > 0) {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: `/dashboard 不接受请求参数：${keys.join(', ')}`,
      })
    }

    const snapshot = await collectDashboard({
      config: runtime?.config,
      logger: runtime?.logger,
      home: runtime?.home,
      workOrderRoot: runtime?.workOrderRoot,
      snapshots: runtime?.snapshots,
    })
    writeJson(res, 200, { ok: true, data: snapshot })
  })
}

/**
 * 把请求体归成 `chooseModel` 认得的六项。
 *     由调用方从 `inputs` 里看出「不可得」，绝不填 0（填 0 会伪造「预算见底」）。
 * @param {object} body
 * @returns {{ taskType: string, size: string, writeScope: string[], reviewCount: number, failureCount: number, costRemainingUsd?: number }}
 */
export function normalizePolicyInputs(body = {}) {
  const writeScope = Array.isArray(body.writeScope) ? body.writeScope.map(String) : []
  const explicitSize = typeof body.size === 'string' && body.size !== '' ? body.size : undefined
  const inputs = {
    taskType: typeof body.taskType === 'string' ? body.taskType.trim() : '',
    size: explicitSize ?? sizeOf(writeScope),
    writeScope,
    reviewCount: Number.isFinite(body.reviewCount) ? body.reviewCount : 0,
    failureCount: Number.isFinite(body.failureCount) ? body.failureCount : 0,
  }
  if (Number.isFinite(body.costRemainingUsd)) inputs.costRemainingUsd = body.costRemainingUsd
  return inputs
}

/**
 * `POST /policy`：给定输入 → 取一行策略（纯函数出口，不是「读当前状态」）。
 * 没有任何生产侧来源，只能由请求体给。
 * @param {{ deps?: object, runtime?: object }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function policyRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const inputs = normalizePolicyInputs(read.body)
    const decision = chooseModel(inputs)
    const channels = await listChannels(runtime?.host)
    const available = channels.ok === true
      ? { providers: channels.providers, warnings: channels.warnings }
      : { providers: [], unavailable: { code: channels.code, message: channels.message } }
    writeJson(res, 200, { ok: true, data: { inputs, decision, rules: describePolicy(), available } })
  })
}

/** `/settings` —— 管家自己的偏好（「默认模型与思考档位」+「结果回流到哪个主会话」）。 */
/**
 * 判 body 里的 `butlerSessionId`：没给 / 给了但类型不对 / 给了合法的字符串。
 * @param {object} body
 * @returns {{ ok: true, given: false } | { ok: true, given: true, value: string } | { ok: false, message: string }}
 */
export function collectButlerSessionPatch(body) {
  const raw = body && typeof body === 'object' ? body.butlerSessionId : undefined
  if (typeof raw !== 'string') return { ok: true, given: false }
  const value = raw.trim()
  if (value.length > BUTLER_SESSION_ID_MAX) {
    return { ok: false, message: 'butlerSessionId 太长了（' + value.length + ' 字符），最多 ' + BUTLER_SESSION_ID_MAX + ' 字符；这次没有写盘。' }
  }
  return { ok: true, given: true, value }
}

/**
 * 判 body 里的 `silent`：没给 / 类型不对 / 给了布尔。
 * @param {object} body
 * @returns {{ ok: true, given: false } | { ok: true, given: true, value: boolean }}
 */
export function collectSilentPatch(body) {
  const raw = body && typeof body === 'object' ? body.silent : undefined
  if (typeof raw !== 'boolean') return { ok: true, given: false }
  return { ok: true, given: true, value: raw }
}

/**
 * 判 body 里的 `permissionMode`：没给 / 给了但不在三档里 / 给了合法值。
 *
 * 与 `silent` 的差别在失败分支：`silent` 类型不对就按"没给"处理（界面清复选框会传 null），
 * 而 `permissionMode` 传了一个**认不出的档位**必须报错。理由：
 * 静默开关只有真/假两种状态，猜错的代价是"没关掉"；档位有三个值，猜错的代价是
 * "用户以为自己设成了 readonly，实际还在 normal"—— 他把确认框当成了保险，
 * 而保险根本没上。宁可这次不写盘并告回去。
 *
 * @param {object} body
 * @returns {{ ok: true, given: false } | { ok: true, given: true, value: string } | { ok: false, message: string }}
 */
export function collectPermissionModePatch(body) {
  const raw = body && typeof body === 'object' ? body.permissionMode : undefined
  if (raw === undefined || raw === null) return { ok: true, given: false }
  if (typeof raw !== 'string') {
    return { ok: false, message: 'permissionMode 必须是字符串；这次没有写盘。' }
  }
  const value = raw.trim()
  if (value === '') return { ok: true, given: false }
  if (!PERMISSION_MODES.includes(value)) {
    return {
      ok: false,
      message: `permissionMode 只认 ${PERMISSION_MODES.join(' / ')}，收到的是「${value}」；这次没有写盘。`,
    }
  }
  return { ok: true, given: true, value }
}

/**
 * 把 body 里的 `speech` 段合进旧设置 —— 三条 apiKey 规则写在这里，别散到调用方
 *   - `apiKey` 传了非空字符串 → 替换；
 *   - `clearApiKey === true` → 清空；
 *   - 两个都没有 → 保留旧值（"没给"和"清空"不是一回事）。
 * @param {object} body
 * @param {object} current 已落盘的 speech 段
 * @returns {{ ok: true, given: false } | { ok: true, given: true, value: object } | { ok: false, message: string }}
 */
export function collectSpeechPatch(body, current) {
  const raw = body && typeof body === 'object' ? body.speech : undefined
  if (raw === undefined || raw === null) return { ok: true, given: false }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'speech 必须是一个对象；这次没有写盘。' }
  }
  const next = normalizeSpeech(current)
  for (const field of SPEECH_PATCH_FIELDS) {
    if (raw[field] !== undefined) next[field] = raw[field]
  }
  if (raw.clearApiKey === true) {
    next.apiKey = ''
  } else if (typeof raw.apiKey === 'string' && raw.apiKey.trim() !== '') {
    next.apiKey = raw.apiKey.trim()
  }
  return { ok: true, given: true, value: normalizeSpeech(next) }
}

/**
 * 回给界面的设置：`speech.apiKey` 恒为空串，另带 `hasApiKey` 布尔。
 * 明文密钥**一次都不下发**（契约 §3 最后一条）：界面上只需要知道「填过没有」，
 * 回显明文等于给任何能读到响应的地方发一把钥匙。
 * @param {object} settings
 * @returns {object}
 */
export function publicSettings(settings) {
  const source = settings && typeof settings === 'object' ? settings : {}
  const speech = normalizeSpeech(source.speech)
  const mode = PERMISSION_MODES.includes(source.permissionMode) ? source.permissionMode : 'normal'
  return {
    ...source,
    silent: source.silent === true,
    // 档位与它的**人话说明**一起下发。只给 'readonly' 三个字母，用户不知道那是
    // 「只读放行、不可逆都要问」还是「什么都不许」；而 describeMode 里那一句是唯一
    // 权威解释（它和 gateFor 在同一层，改了行为就得改它）。客户端不再自己写一份。
    permissionMode: mode,
    permissionModeLabel: describeMode(mode),
    // 三个可选值也一起给：界面要渲染下拉，而它不该自己写死一份档位表。
    permissionModes: [...PERMISSION_MODES],
    speech: { ...speech, apiKey: '', hasApiKey: speech.apiKey !== '' },
  }
}

/** `body.speech` 允许覆盖的字段（`baseURL` 不在契约里，不给改）。 */
export const SPEECH_PATCH_FIELDS = Object.freeze([
  'enabled',
  'autoPlay',
  'provider',
  'model',
  'voice',
  'instruction',
  'rate',
  'volume',
])

export function settingsRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const root = runtime?.workOrderRoot
    const body = read.body && typeof read.body === 'object' ? read.body : {}
    const modelPatch = body.defaultModel
    const sessionPatch = collectButlerSessionPatch(body)
    if (sessionPatch.ok !== true) {
      return writeFailure(res, { ok: false, code: BRIDGE_CODES.badRequest, message: sessionPatch.message })
    }
    const silentPatch = collectSilentPatch(body)
    const modePatch = collectPermissionModePatch(body)
    if (modePatch.ok !== true) {
      return writeFailure(res, { ok: false, code: BRIDGE_CODES.badRequest, message: modePatch.message })
    }
    const storedForMerge = await readSettings(root)
    const currentSpeech = storedForMerge.ok === true ? storedForMerge.settings.speech : undefined
    const speechPatch = collectSpeechPatch(body, currentSpeech)
    if (speechPatch.ok !== true) {
      return writeFailure(res, { ok: false, code: BRIDGE_CODES.badRequest, message: speechPatch.message })
    }

    const patch = {}
    if (modelPatch && typeof modelPatch === 'object') patch.defaultModel = modelPatch
    if (sessionPatch.given === true) patch.butlerSessionId = sessionPatch.value
    if (silentPatch.given === true) patch.silent = silentPatch.value
    if (modePatch.given === true) patch.permissionMode = modePatch.value
    if (speechPatch.given === true) patch.speech = speechPatch.value
    if (Object.keys(patch).length > 0) {
      const written = await writeSettings(root, patch)
      if (written.ok !== true) {
        return writeFailure(res, { ok: false, code: BRIDGE_CODES.failed, message: written.message })
      }
      // 权限档位是**装配期读一次**的：真正执行判定的 gateFor 在服务创建时就抓住了
      // 当时那一份（team-service 的 permissionMode 是 const）。所以这里必须如实告诉
      // 界面"这次改的还没生效、要重开桌面端"，而不是回一个 saved:true 让人以为已经变了。
      //
      // 这与 silent 是同一个已知形状（src/core/settings.js 文件头写着），
      // 两处都走同一条话术：能存、存得住、生效时机写在界面上。
      const activeMode = runtime?.config?.butler?.permission?.mode
      const savedMode = written.settings.permissionMode
      const appliesAfterRestart = modePatch.given === true
        && typeof activeMode === 'string' && activeMode !== savedMode
      return writeJson(res, 200, {
        ok: true,
        data: {
          ok: true,
          settings: publicSettings(written.settings),
          path: written.path,
          saved: true,
          ...(appliesAfterRestart
            ? {
                appliesAfterRestart: true,
                activePermissionMode: activeMode,
                note: `档位已存下（${savedMode}），但这次装载仍按 ${activeMode} 判：权限档在装配期读一次，重开桌面端后才换成新的。`,
              }
            : {}),
        },
      })
    }

    const stored = await readSettings(root)
    if (stored.ok !== true) {
      return writeJson(res, 200, { ok: true, data: { ok: false, code: 'settings-unavailable', message: stored.message, path: stored.path } })
    }
    return writeJson(res, 200, {
      ok: true,
      data: { ok: true, settings: publicSettings(stored.settings), path: stored.path, existed: stored.existed },
    })
  })
}

/**
 * 语音失败的响应：状态码查 `SPEECH_HTTP_STATUS`，信封是 `{ ok:false, code, message }`（契约 §1 第 1 条）。
 * 不用 `writeFailure`：那张表只有 400/500 两种，语音要 409/502。但也**不另立一套信封**，
 * 键名与 `writeFailure` 一模一样，客户端只需认 `code`。
 * @param {object} res
 * @param {object} result `{ ok:false, code, message }`
 */
function writeSpeechFailure(res, result) {
  const code = typeof result.code === 'string' && result.code !== '' ? result.code : 'speech-provider-failed'
  const status = SPEECH_HTTP_STATUS[code] ?? 502
  writeJson(res, status, { ok: false, code, message: result.message ?? '语音合成失败。' })
}

/**
 * `POST /speech`：把一段文字念成 MP3，**回原始字节**而不是 JSON。
 * 「还没发头」（可以补一个失败信封）与「头已经发了」（只能 `res.end()` 收尾，
 * @param {{ runtime?: object, fetchImpl?: Function }} [options] `fetchImpl` 只为测试注入，
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function speechRoute({ runtime, fetchImpl } = {}) {
  return async (req, res) => {
    if (!guard(req, res)) return
    let headersSent = false
    try {
      const read = await readObjectBody(req)
      if (!read.ok) return writeFailure(res, read)

      const root = runtime?.workOrderRoot
      const stored = await readSettings(root)
      if (stored.ok !== true) {
        return writeFailure(res, { ok: false, code: BRIDGE_CODES.failed, message: '读不到管家设置：' + (stored.message ?? '') })
      }

      const body = read.body && typeof read.body === 'object' ? read.body : {}
      const speech = normalizeSpeech(stored.settings.speech)
      const result = await synthesizeSpeech(
        speech,
        { text: body.text, voice: body.voice, instruction: body.instruction },
        fetchImpl === undefined ? {} : { fetchImpl },
      )
      if (result.ok !== true) return writeSpeechFailure(res, result)

      const buffer = result.data
      res.writeHead(200, {
        'content-type': result.contentType,
        'content-length': String(buffer.byteLength),
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
      headersSent = true
      res.end(buffer)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (headersSent) {
        try {
          res.end()
        } catch {
        }
        return
      }
      writeFailure(res, { ok: false, code: BRIDGE_CODES.failed, message })
    }
  }
}

/**
 * `POST /speech-capabilities`：界面「语音」那一栏要的能力清单。
 * 只回 `publicSpeechCapabilities` 的产物 —— `hasApiKey` 是布尔，明文密钥一次都不出现。
 * @param {{ runtime?: object }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function speechCapabilitiesRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const stored = await readSettings(runtime?.workOrderRoot)
    const speech = stored.ok === true ? stored.settings.speech : undefined
    writeJson(res, 200, { ok: true, data: publicSpeechCapabilities(speech) })
  })
}

/**  */
export const AUDIT_TAIL_LIMIT = 20

/** 单个 JSONL 最多读多少字节（从文件尾往前读这么多，不整文件读进内存）。 */
export const AUDIT_MAX_BYTES = 64 * 1024

/** 最多回溯几个日分片（跨 UTC 日零点时最新那个文件可能只有一两行）。 */
export const AUDIT_MAX_FILES = 3

/**
 * `core/audit.js:48` `recordAudit` 写下的行，字段就这些（该文件是唯一写入方）：
 *   `at`（必有，ISO）· `actor` · `action` · `target` · `decision` · `gate`
 * 外加可选 `workOrderId`、`orphan`（见 `src/session/launcher.js:141` 的唯一调用点）。
 * 这里按这个顺序显式取一遍，就是为了「逐字段映射、不臆造」；取完之后再把
 * 白名单之外的键原样附上——将来 `recordAudit` 加字段，界面不会因为桥不认就丢信息。
 */
const AUDIT_FIELDS = Object.freeze(['at', 'actor', 'action', 'target', 'decision', 'gate', 'workOrderId', 'orphan'])

/**
 * 把一行 JSON 映射成审计条目；不是对象就返回 null（坏行）。
 * @param {string} line
 * @returns {object | null}
 */
function mapAuditLine(line) {
  let value = null
  try {
    value = JSON.parse(line)
  } catch (error) {
    return null
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null

  const entry = {}
  for (const field of AUDIT_FIELDS) {
    if (value[field] !== undefined) entry[field] = value[field]
  }
  for (const key of Object.keys(value)) {
    if (!AUDIT_FIELDS.includes(key)) entry[key] = value[key]
  }
  return entry
}

/**
 * 列出审计目录里的日分片，最新的在前。
 * 文件名固定是 `<YYYY-MM-DD>.jsonl`（`core/audit.js:35`），所以按名字倒序就是按时间倒序，
 * 不用去 stat 每个文件的 mtime。
 * @param {string} dir
 * @returns {Promise<{ ok: true, files: string[] } | { ok: false, reason: string }>}
 */
async function listAuditFiles(dir) {
  let names = []
  try {
    names = await readdir(dir)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: false, reason: `审计目录还不存在：${dir}（还没有任何动作被记录）` }
    }
    return { ok: false, reason: `审计目录读不了：${error instanceof Error ? error.message : String(error)}` }
  }
  const files = names.filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse()
  if (files.length === 0) return { ok: false, reason: `审计目录里还没有日分片：${dir}` }
  return { ok: true, files }
}

/**
 * 读文件某个字节；读不到（EOF 之后）返回 -1。
 * @param {object} handle `fs.FileHandle`
 * @param {number} position
 * @returns {Promise<number>}
 */
async function byteAt(handle, position) {
  if (position < 0) return -1
  const one = Buffer.alloc(1)
  const read = await handle.read(one, 0, 1, position)
  if (!read || read.bytesRead !== 1) return -1
  return one[0]
}

/**
 * 从文件尾往前读最多 `maxBytes` 字节，按行切开。
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, lines: string[], partial: boolean } | { ok: false, reason: string }>}
 */
async function readTailLines(filePath, maxBytes) {
  let handle = null
  try {
    handle = await open(filePath, 'r')
    const info = await handle.stat()
    const start = Math.max(0, info.size - maxBytes)
    const length = info.size - start
    if (length <= 0) return { ok: true, lines: [], partial: false }
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    const raw = buffer.toString('utf8')
    const lines = raw.split('\n')
    const partial = start > 0
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const startsMidLine = partial && (await byteAt(handle, start - 1)) !== 0x0a
    if (startsMidLine && lines.length > 0) lines.shift()
    return { ok: true, lines, partial }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, reason: `审计分片不见了：${filePath}` }
    return { ok: false, reason: `审计分片读不了：${error instanceof Error ? error.message : String(error)}` }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/**
 * `POST /audit`：把 `core/audit.js` 写下的 JSONL 读回尾部若干条。
 * 于是客户端审计卡只能是空态。`core/audit.js` 确实只有写，所以读回放在这里——
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function auditRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const wanted = Number.isFinite(read.body.limit) ? Math.trunc(read.body.limit) : AUDIT_TAIL_LIMIT
    const limit = Math.min(200, Math.max(1, wanted))

    const empty = (reason, extra) => writeJson(res, 200, { ok: true, data: { entries: [], truncated: false, reason, ...extra } })

    const dir = auditRoot(runtime?.workOrderRoot)
    if (dir === '') return empty('纯内存模式：workOrderRoot 为空，审计没有落盘')

    const listed = await listAuditFiles(dir)
    if (!listed.ok) return empty(listed.reason)

    const files = listed.files.slice(0, AUDIT_MAX_FILES)
    const entries = []
    let badLines = 0
    let truncated = listed.files.length > files.length

    for (const name of files) {
      const chunk = await readTailLines(join(dir, name), AUDIT_MAX_BYTES)
      if (!chunk.ok) {
        truncated = true
        continue
      }
      if (chunk.partial) truncated = true
      const parsed = []
      for (const line of chunk.lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        const entry = mapAuditLine(trimmed)
        if (entry === null) {
          badLines += 1
          continue
        }
        parsed.push(entry)
      }
      entries.unshift(...parsed)
    }

    const tail = entries.length > limit ? entries.slice(entries.length - limit) : entries
    if (tail.length < entries.length) truncated = true

    const data = { entries: tail, truncated }
    if (badLines > 0) data.badLines = badLines
    if (tail.length === 0) data.reason = `审计分片里还没有可读的条目：${dir}`
    writeJson(res, 200, { ok: true, data })
  })
}

/**
 * `GET /events`：SSE 失效通知通道（唯一 GET 例外，契约 §3.4）。
 * 来源校验与三个 POST 端点**完全同一套**；方法白名单换成 GET / HEAD。
 * 非 GET/HEAD → 405 空响应（照 `client-hmr:141`，不写 JSON：这个通道不说 JSON）。
 * @param {{ channel: { connect: (res: object, req: object) => void } }} deps
 * @returns {(req: object, res: object) => void}
 */
export function eventsRoute({ channel }) {
  return (req, res) => {
    if (!eventsRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    channel.connect(res, req)
  }
}

/**
 * `POST /rate`：灯柱要的「token 每分钟输出数」。
 * @param {{ runtime?: object, tracker?: object }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function rateRoute({ runtime, tracker } = {}) {
  const rateTracker = tracker ?? runtime?.rateTracker ?? createRateTracker({ host: runtime?.host })
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)
    writeJson(res, 200, { ok: true, data: rateTracker.snapshot() })
  })
}

/**
 * `POST /presets`：宿主当前的 Agent 预设清单（封板键那个下拉的数据源）。
 * @param {{ runtime?: object }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function presetsRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const presets = resolveService(runtime?.host, 'agentPresets')
    if (!presets || typeof presets.list !== 'function') {
      writeJson(res, 200, {
        ok: true,
        data: {
          presets: [],
          unavailable: {
            code: BRIDGE_CODES.failed,
            message: '宿主没提供 agentPresets 服务（list），预设下拉不显示。',
          },
        },
      })
      return
    }

    let listed
    try {
      listed = await presets.list()
    } catch (error) {
      writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: '宿主 agentPresets.list 抛错：' + (error instanceof Error ? error.message : String(error)),
      })
      return
    }

    const rows = []
    for (const item of Array.isArray(listed) ? listed : []) {
      if (!item || typeof item !== 'object') continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      if (id === '') continue
      const row = { id }
      if (typeof item.name === 'string') row.name = item.name
      if (typeof item.description === 'string') row.description = item.description
      if (typeof item.order === 'number') row.order = item.order
      if (typeof item.broken === 'string') row.broken = item.broken
      rows.push(row)
    }
    writeJson(res, 200, { ok: true, data: { presets: rows } })
  })
}

/**
 * 六个路由的注册描述（顺序与契约 §1 一致，`/rate` 排在 `/audit` 之后、`/events` 之前）。
 * @param {{ runtime: object, channel: object, rateTracker?: object }} deps
 * @returns {Array<{ kind: 'exact', path: string, handler: Function }>}
 */
export function createBridgeRoutes({ runtime, channel, rateTracker }) {
  return [
    { kind: 'exact', path: BRIDGE_PATHS.board, handler: boardRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.dashboard, handler: dashboardRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.policy, handler: policyRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.audit, handler: auditRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.rate, handler: rateRoute({ runtime, tracker: rateTracker }) },
    { kind: 'exact', path: BRIDGE_PATHS.settings, handler: settingsRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.presets, handler: presetsRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.events, handler: eventsRoute({ channel }) },
    { kind: 'exact', path: BRIDGE_PATHS.speech, handler: speechRoute({ runtime }) },
    { kind: 'exact', path: BRIDGE_PATHS.speechCapabilities, handler: speechCapabilitiesRoute({ runtime }) },
  ]
}

/**
 * `POST /beacon`：客户端进来一次就在 `diag/beacon.jsonl` 留一行。
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function beaconRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const normalized = normalizeBeacon(read.body)
    if (!normalized.ok) {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: normalized.message,
      })
    }

    const written = appendBeacon({ workOrderRoot: runtime?.workOrderRoot, entry: normalized.entry })
    if (!written.ok) return writeFailure(res, written)

    writeJson(res, 200, {
      ok: true,
      data: { file: written.file, entry: written.entry, dropped: normalized.dropped },
    })
  })
}

/**
 * `POST /session`：按调用方给的思考档位开一个会话。
 * `team-service.createSession` → `session/launcher.js` 翻成宿主枚举。
 * @param {{ runtime: object }} deps
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function sessionRoute({ runtime }) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const allowed = Object.keys(SESSION_BODY_KEYS)
    const unknown = Object.keys(read.body).filter((key) => !Object.prototype.hasOwnProperty.call(SESSION_BODY_KEYS, key))
    if (unknown.length > 0) {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: `/session 只认 ${allowed.join(' / ')}，收到的是：${unknown.join(', ')}`,
      })
    }

    const effort = checkEffort(read.body.effort, 'effort')
    if (!effort.ok) {
      return writeFailure(res, { ok: false, code: BRIDGE_CODES.badRequest, message: effort.message })
    }

    const decision = read.body.decision
    if (decision !== undefined) {
      if (decision === null || typeof decision !== 'object' || Array.isArray(decision)) {
        return writeFailure(res, {
          ok: false,
          code: BRIDGE_CODES.badRequest,
          message: '/session 的 decision 必须是 policy 决策对象（含 effort）',
        })
      }
      const decided = checkEffort(decision.effort, 'decision.effort')
      if (!decided.ok) {
        return writeFailure(res, { ok: false, code: BRIDGE_CODES.badRequest, message: decided.message })
      }
    }

    const service = runtime?.service
    if (!service || typeof service.createSession !== 'function') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: '团队服务未挂上：createSession 不可用，开不了会话。',
      })
    }

    const data = await service.createSession(read.body)
    if (!data || data.ok !== true) return writeFailure(res, data)
    writeJson(res, 200, { ok: true, data })
  })
}

/**
 * `/session` 认的六个键（多一个 400，见 `dashboardRoute` 的同款判断）。
 * 只列名字不列类型：类型校验分散在下面各自那一段里（`effort` / `decision`），
 * 其余四个由 `session/launcher.js` 自己归一，本文件不替它立第二套规则。
 */
const SESSION_BODY_KEYS = Object.freeze({
  workOrderId: true,
  sessionId: true,
  preset: true,
  effort: true,
  decision: true,
  agentOptions: true,
})

/**
 * 校验一个档位值是否在 `EFFORT_TO_HOST` 的词汇里。
 * @param {unknown} value
 * @param {string} label 出现在错误文案里的键名
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
function checkEffort(value, label) {
  if (value === undefined) return { ok: true }
  const vocabulary = Object.keys(EFFORT_TO_HOST)
  if (typeof value !== 'string') {
    return { ok: false, message: `/session 的 ${label} 必须是字符串，收到的是 ${typeof value}` }
  }
  if (!vocabulary.includes(value)) {
    const shown = vocabulary.filter((item) => item !== '').join(' / ')
    return {
      ok: false,
      message: `/session 的 ${label} 只认 ${shown}（缺省或空串表示继承宿主），收到的是「${value}」`,
    }
  }
  return { ok: true }
}

// ─────────── 以下两条是「单独注册」的第二批：/im、/bootstrap ───────────

/**
 * IM 渠道 id —— 从 `src/config.js` 取，**本文件不再自己写一份**。
 *
 * 这条改动是「判据双源」的直接产物：原来这里与 `src/org/model.js` 各写一份九条表，
 * 两处一字不差靠人记。收敛成五家平台 + lark 别名之后，两边各写一份就必然漂移，
 * 而漂移的表现是「设置页列出能配的渠道，org 那边拒收」——用户看到的是两个插件打架。
 */
const IM_CHANNEL_IDS = CONFIG_IM_CHANNEL_IDS

/**
 * 拿不到 im-connect 的 meta.js 时用的最小表：只有 id、中文名、kind，没有字段清单。
 * 这张表**只在动态 import 失败时**才被读（包没装、profile 换了、模块自己炸了）。
 * 它不能是权威表 —— 渠道该填哪些字段只有 im-connect 自己知道，这里再写一份就是第二套真源，
 * 两边一漂移界面就会给出错的输入框。所以它刻意不带 fields：少一栏，好过给一栏错的。
 */
const IM_CHANNEL_META_FALLBACK = Object.freeze({
  weixin: { id: 'weixin', label: '微信', kind: 'qr' },
  wecom: { id: 'wecom', label: '企业微信', kind: 'qr-or-credentials' },
  dingtalk: { id: 'dingtalk', label: '钉钉', kind: 'qr-or-credentials' },
  // lark 与 feishu 同一套协议：不是第七个平台，是同一个平台的国际版域名。
  feishu: { id: 'feishu', label: '飞书', kind: 'qr-or-credentials' },
  lark: { id: 'lark', label: 'Lark（飞书国际版，同一套协议）', kind: 'qr-or-credentials' },
  qq: { id: 'qq', label: 'QQ', kind: 'qr-or-credentials' },
})

/**
 * $DSH_HOME 优先、回落 `~/.dsh`。
 * 与 core/paths.js 的 resolveWorkOrderRoot 取同一条口径：宿主给 DSH_HOME，插件就认它；
 * 没给才用 homedir 拼。此处不校验目录存在性 —— 这条端点只负责读一个可能不存在的文件。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function dshHomeOf(env) {
  const value = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return value === '' ? join(homedir(), '.dsh') : value
}

/**
 * 宿主 profile 目录：认 DSH_PROFILE_DIR，取不到才回落 `$DSH_HOME/profiles/desktop`。
 * 不去扫 profiles/ 下面有哪些目录 —— 端点要回答的是「这个进程用的是哪个 profile」，
 * 扫盘得到的是「有哪些 profile」，那是另一个问题。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function profileDirOf(env) {
  const explicit = env && typeof env.DSH_PROFILE_DIR === 'string' ? env.DSH_PROFILE_DIR.trim() : ''
  if (explicit !== '') return explicit
  return join(dshHomeOf(env), 'profiles', 'desktop')
}

/**
 * im-connect 的渠道配置文件路径（只读；写盘不归本插件）。
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function imChannelsPath(env = process.env) {
  return join(dshHomeOf(env), 'dsh-im-connect', 'channels.json')
}

/**
 * 读 JSON 文件，读不到、坏了、不是对象都返回 undefined（不抛）。
 * @param {string} file
 * @returns {Promise<any>}
 */
async function readJsonQuiet(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 找 im-connect 的 meta.js 并按**绝对路径**动态 import。
 * 为什么不写包名子路径：@michengai/dsh-im-connect 的 exports 只开了 `.`、`./client` 等
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<object[] | null>} 拿到就是权威表；拿不到返回 null（调用方据此标 fallback）
 */
async function loadImChannelMeta(env) {
  const candidates = [
    join(profileDirOf(env), 'node_modules', '@michengai', 'dsh-im-connect', 'lib', 'channels', 'meta.js'),
    join(dshHomeOf(env), 'profiles', 'desktop', 'node_modules', '@michengai', 'dsh-im-connect', 'lib', 'channels', 'meta.js'),
  ]
  for (const file of candidates) {
    try {
      const found = await stat(file)
      if (!found.isFile()) continue
    } catch {
      continue
    }
    try {
      const mod = await import(pathToFileURL(file).href)
      const list = typeof mod.listChannelMeta === 'function'
        ? mod.listChannelMeta()
        : IM_CHANNEL_IDS.map((id) => (mod.CHANNEL_META ? mod.CHANNEL_META[id] : undefined)).filter((item) => item !== undefined)
      if (!Array.isArray(list) || list.length === 0) continue
      return list.map((item) => ({
        id: typeof item?.id === 'string' ? item.id : '',
        label: typeof item?.label === 'string' ? item.label : '',
        kind: typeof item?.kind === 'string' ? item.kind : '',
        fields: Array.isArray(item?.fields) ? item.fields : [],
      }))
    } catch {
      continue
    }
  }
  return null
}

/**
 * 把 channels.json 里的渠道摊平成界面要的七个字段。
 * 磁盘形状是 `{ channels: { '<id>': {...} } }`（对象而不是数组），模型名藏在
 * `assistant.model` 里。这里只做「取出来 + 改名」：不补默认值、不排序、不推测缺字段。
 * @param {unknown} raw
 * @returns {object[]}
 */
function flattenImChannels(raw) {
  const container = raw && typeof raw === 'object' ? raw.channels : undefined
  if (!container || typeof container !== 'object' || Array.isArray(container)) return []
  const out = []
  for (const key of Object.keys(container)) {
    const item = container[key]
    if (!item || typeof item !== 'object') continue
    out.push({
      id: typeof item.id === 'string' && item.id !== '' ? item.id : key,
      platform: typeof item.platform === 'string' ? item.platform : '',
      name: typeof item.name === 'string' ? item.name : '',
      enabled: item.enabled === true,
      receiveEnabled: item.receiveEnabled === true,
      assistantModel: item.assistant && typeof item.assistant.model === 'string' ? item.assistant.model : '',
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
    })
  }
  return out
}

/**
 * `GET /im`：把 im-connect 的渠道配置原样读出来，一个字节都不写。
 * @param {{ env?: NodeJS.ProcessEnv }} [deps]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function imRoute({ env = process.env } = {}) {
  return async (req, res) => {
    if (!eventsRequestAllowed(req)) {
      writeJson(res, 403, { error: 'requests must come from the local host or a configured trusted host' })
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }

    const file = imChannelsPath(env)
    let existed = false
    let channels = []
    try {
      const raw = await readFile(file, 'utf8')
      existed = true
      channels = flattenImChannels(JSON.parse(raw))
    } catch {
      existed = false
      channels = []
    }

    const imported = await loadImChannelMeta(env)
    const meta = imported === null
      ? IM_CHANNEL_IDS.map((id) => ({ ...IM_CHANNEL_META_FALLBACK[id], fields: [] }))
      : imported

    writeJson(res, 200, {
      ok: true,
      path: file,
      existed,
      channels,
      meta,
      metaSource: imported === null ? 'fallback' : 'im-connect',
      github: {
        connected: false,
        note: 'GitHub 走宿主 github_* 工具与 dsh-github-router，不在 im-connect 里',
      },
    })
  }
}

/**
 * `POST /whoami`：**服务端**说你是谁。
 *
 * ── 这个端点存在的唯一理由 ────────────────────────────────────────────
 *
 * 界面上「按岗位显示不同组件」这件事，如果岗位来自 localStorage，那么改一条
 * localStorage 就能给自己换岗位：`dsh.butler.role = 'owner'` 之后刷新，
 * 前端的裁面逻辑会按 owner 渲染，`costledger` / `audit` 全都出来了。
 * 而真正的数据端点如果也信这个值，那就是彻底提权；如果数据端点不信，
 * 用户至少会看到一堆点不动的卡 —— 但那仍然是"界面在骗人"。
 *
 * 所以判据只能是这一条：**岗位只有一个来源，服务端**。这个端点把那个来源
 * 原样念出来，并且对客户端**自报的岗位**明确回一句"我不采信"。
 *
 * ── 两件事刻意不做 ───────────────────────────────────────────────────
 *
 *   1. **不读 body 里的 role。** 不是"读了之后校验"，是压根不进判定 ——
 *      校验一个我们不会采信的字段，只会给下一个人留下"这里好像可以指定"的错觉。
 *      它只被记进 `claim` 段供诊断，`ignored` 恒为 true。
 *   2. **不默认 owner。** 没配岗位就如实说没配（roleId 空 + known:false），
 *      让用户去设置页配，而不是先给他全开再指望他改。
 *
 * 档位有两个值要分开：
 *   - `activePermissionMode`：这次装载**实际在判**的那个（config 里的，装配期读一次）
 *   - `storedPermissionMode`：settings.json 里存着的那个（用户刚改、还没重开桌面端时两者不同）
 * 只回一个数会让用户改完档位看不到变化、也不知道为什么。
 *
 * @param {{ runtime?: object }} [deps]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function whoamiRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const configured = runtime && runtime.config && runtime.config.butler && runtime.config.butler.permission
      ? runtime.config.butler.permission
      : {}
    const roleId = typeof configured.role === 'string' ? configured.role.trim() : ''
    const activeMode = PERMISSION_MODES.includes(configured.mode) ? configured.mode : 'normal'

    const stored = await readSettings(runtime?.workOrderRoot)
    const storedMode = stored.ok === true && PERMISSION_MODES.includes(stored.settings.permissionMode)
      ? stored.settings.permissionMode
      : activeMode

    // 客户端自报的岗位：只记录，不进判定。
    const claimedRaw = read.body.role
    const claimed = typeof claimedRaw === 'string' ? claimedRaw.trim() : ''
    const claim = {
      claimed,
      given: claimed !== '',
      // 恒为 true。写成常量而不是"if (claimed) return ..."，是为了让断言能直接读这一位：
      // 有没有采信，是一个可以被验证的布尔，而不是一段"应该没有吧"的推理。
      ignored: true,
      mismatch: claimed !== '' && claimed !== roleId,
    }

    const surfaces = publicSurfaces(roleId)
    writeJson(res, 200, {
      ok: true,
      data: {
        ok: true,
        roleId,
        known: surfaces.known,
        surfaces,
        activePermissionMode: activeMode,
        storedPermissionMode: storedMode,
        permissionModeLabel: describeMode(activeMode),
        // 改档位要重开桌面端才生效（与服务层 gateFor 的装配期读取是同一件事）。
        modePendingRestart: storedMode !== activeMode,
        claim,
        source: 'server',
      },
    })
  })
}

/**
 * superagent 在市场上的版本号（界面用它判断「装的是不是最新」）。 */
/**
 * `POST /im/inbound/<platform>` 这条路由的**工厂** —— 三家共用一个 handler。
 *
 * 为什么不写三条路由：三条会让「先验签再反查」这条顺序有三份要维护，
 * 而其中任何一份漂了都是同一类洞。平台从 URL 尾段取，与三家各自的
 * header / query / body 形状一起交给 src/im 的 handleInbound，由它按平台分派。
 *
 * ── 这条端点与别的端点两处不同 ────────────────────────────────────────
 *
 * 1. **不吃 `guard()` 的 loopback 围栏。** 别的端点只收本机，因为它们是给界面
 *    自己读的快照；这条要收的是平台服务器推过来的请求，从公网来。
 *    它的准入由签名保证，不由来源 IP 保证 —— 拿 IP 当准入，平台换个出口就全挂。
 *
 * 2. **状态码要按平台的语义给。** 回 4xx/5xx 会被当成"没收到"，平台会重投
 *    （飞书 3 秒超时重试、企微三次、钉钉也有重试窗口）。所以重复投递、
 *    白名单外、没 @ 这三类都回 200（前两类由 handleInbound 定），
 *    只有"这条报文本身不合法"才 400。
 *
 * body 的读取：这条要**原文**（飞书签的是 rawBody），所以自己读字节、自己
 * JSON.parse，不走 readObjectBody —— 那个函数把原文丢掉，而原文正是签名要算的东西。
 *
 * @param {{ runtime?: object, env?: NodeJS.ProcessEnv }} [deps]
 * @returns {(req: object, res: object, platform?: string) => Promise<void>}
 */
/**
 * 每个落盘根一个去重器实例（模块级缓存）。
 *
 * 为什么缓存：`createDedupe` 在构造时读盘。每次入站都新建一个，
 * 就是每个请求读一次文件 —— 而读出来的内容与上一次一样。
 *
 * 为什么要按路径分键：同一进程里可能开多个 workspace（每个有自己的 work_orders），
 * 共用一个实例等于让两个工作区共享去重表 —— 那边收到过的消息在这边被当成重复吞掉。
 *
 * @type {Map<string, ReturnType<typeof createDedupe>>}
 */
const dedupeCache = new Map()

/**
 * 造/取一个持久化去重器。
 *
 * @param {string} workOrderRoot
 * @param {{ warn?: (message: string) => void }} [logger]
 * @returns {ReturnType<typeof createDedupe>}
 */
function persistentDedupe(workOrderRoot, logger) {
  const path = dedupePath(workOrderRoot)
  if (path === '') {
    // 没有落盘根（命令行 / 测试夹具）：退回内存模式，如实标 persisted:false。
    return createDedupe()
  }
  const cached = dedupeCache.get(path)
  if (cached !== undefined) return cached
  const created = createDedupe({
    persistPath: path,
    onWarn: (message) => logger?.warn?.(message),
  })
  dedupeCache.set(path, created)
  return created
}

/**
 * IM 入站报文的字节上限。
 *
 * 256 KiB。取值理由：
 *   - 三家的文本消息带元数据通常 < 8 KiB，留 32 倍余量绰约；
 *   - 同仓库的审计读回与桥的其它端点是 64 KiB，但那条是"我们自己读自己的文件"，
 *     而这条是**从公网到达**的入口 —— 给它更宽的余量（有些平台会带完整卡片结构），
 *     同时又不至于让一次 8MB 的请求把内存与 HMAC 成本抬上去。
 *
 * 超出即 413，**不验签、不解析**（见 imInboundRoute 里的体积闸注释）。
 */
export const IM_INBOUND_MAX_BYTES = 256 * 1024

export function imInboundRoute({ runtime, env = process.env } = {}) {
  return async (req, res, platform) => {
    const name = typeof platform === 'string' ? platform.trim().toLowerCase() : ''
    // 方法闸放最前面：这条没有来源闸（理由见上），所以不能靠 guard() 顺带判方法。
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, code: 'im-method-not-allowed', message: 'IM 入站只收 POST（平台推过来的就是 POST）' })
      return
    }

    // ── 体积闸：**在验签与解析之前** ────────────────────────────────────
    //
    // 两道，缺一不可：
    //
    //   ① 先看 Content-Length。这一道不读 body 就拒 —— 8MB 的请求连字节都不进来。
    //      只靠 ② 的话，攻击者可以用 chunked 编码不带 Content-Length，
    //      于是我们照样得把 8MB 读进内存才发现超限。
    //
    //   ② 再边读边数字节（Content-Length 可以撒谎，chunked 也可以不给）。
    //      超限立即 break，不再往 chunks 里堆 —— 否则上限只挡了"发现得太晚"，
    //      那份超限数据仍然整块躺在内存里。
    //
    // 为什么位置这么要紧：验签要算 HMAC（sha256 / hmac-sha256 / sha1），
    // 8MB 的 HMAC 是实打实的 CPU。而**校验一个不该接受的请求的签名，本身就是浪费**。
    // 判据在 tests/suite-im-v2.mjs：70KB 请求断言 verifySignature 调用次数为 0。
    const declaredRaw = headerOf(req.headers, 'content-length')
    if (declaredRaw !== '') {
      const declared = Number(declaredRaw)
      if (Number.isFinite(declared) && declared > IM_INBOUND_MAX_BYTES) {
        writeJson(res, 413, {
          ok: false,
          code: 'im-body-too-large',
          message: `入站报文声明 ${declared} 字节，超过上限 ${IM_INBOUND_MAX_BYTES} 字节（IM 文本消息远小于此）`,
        })
        return
      }
    }

    const chunks = []
    let size = 0
    let oversize = false
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > IM_INBOUND_MAX_BYTES) { oversize = true; break }
        chunks.push(chunk)
      }
    } catch (error) {
      writeJson(res, 400, { ok: false, code: 'im-bad-body', message: '读不到请求体：' + (error instanceof Error ? error.message : String(error)) })
      return
    }
    if (oversize) {
      writeJson(res, 413, {
        ok: false,
        code: 'im-body-too-large',
        message: `入站报文超过 ${IM_INBOUND_MAX_BYTES} 字节（已读到这一处就停，不再继续收）`,
      })
      return
    }
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body
    try {
      body = rawBody.trim() === '' ? {} : JSON.parse(rawBody)
    } catch {
      writeJson(res, 400, { ok: false, code: 'im-bad-body', message: '入站报文不是合法 JSON' })
      return
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { ok: false, code: 'im-bad-body', message: '入站报文必须是 JSON 对象' })
      return
    }

    // 组织数据：成员表从 src/knowledge/org-source.js 读唯一一份（界面与知识库同源）。
    const org = await readOrgState(runtime?.workOrderRoot)
    const members = org.ok === true ? org.state.members : []
    const imConfig = runtime?.im && typeof runtime.im === 'object' ? runtime.im : {}
    const allowlist = Array.isArray(imConfig.allowlist) ? imConfig.allowlist : []

    const result = await handleInbound(
      { platform: name, headers: req.headers, query: queryOf(req), body, rawBody },
      {
        // 密钥从运行时配置来（配置归装配层管，本文件只取）。
        secrets: imConfig.secrets && typeof imConfig.secrets === 'object' ? imConfig.secrets : {},
        members,
        allowlist,
        // 去重器：显式注入优先（测试用），否则按落盘根造一个**持久化**的。
        //
        // 持久化是必需的：平台可能在重启那一瞬间重投，而进程内表已经清空 ——
        // 那条消息会被当成新的再跑一遍。路径与 settings.json / org.json 同一条推导
        //（src/im/dedupe.js 的 dedupePath），不新拼字面量。
        //
        // 落盘失败不让入站失败（见 dedupe.js 的 save）：去重是优化，不是正确性前提。
        dedupe: imConfig.dedupe || persistentDedupe(runtime?.workOrderRoot, runtime?.logger),
        botOpenId: typeof imConfig.botOpenId === 'string' ? imConfig.botOpenId : '',
        botName: typeof imConfig.botName === 'string' ? imConfig.botName : '',
        // 审计落到与其它动作同一份 JSONL：界面的审计流不必为 IM 单开一种形状。
        audit: (entry) => {
          const root = runtime?.workOrderRoot
          if (typeof root !== 'string' || root === '') return
          recordAudit(root, entry)
        },
        // 承接方：把「有人问了一句话」登记成一张**草稿单**，不直接建会话。
        //
        // 为什么不建会话：这条端点可能从公网到达，让它顺手建一个 Agent 会话
        // 等于把远程输入变成建会话的触发器。登记成 draft 之后，推进到 confirmed
        // 仍要人在看板上点一次 —— 「对外动作只出草稿」这条对入站同样成立。
        onMessage: typeof imConfig.onMessage === 'function'
          ? imConfig.onMessage
          : async ({ envelope, member, text }) => {
            const service = runtime?.service
            if (!service || typeof service.planWorkOrder !== 'function') {
              return { ok: false, code: 'im-no-team-service', message: '团队服务未挂上，收到的消息没地方落' }
            }
            return service.planWorkOrder({
              objective: `[${envelope.platform}] ${member && member.name ? member.name : envelope.senderName}：${text}`,
              // `work-order.plan` 在矩阵里是 allow；这里的 confirmed 只是让 plan 这一步
              // 不被 ask 挡住，它**不**替人批准派活（建出来的是 draft 单）。
              confirmed: true,
            })
          },
      },
    )

    writeJson(res, result.status, result.body)
  }
}

/**
 * 从 node 的 req 上取查询串。
 *
 * 用 `new URL(req.url, 'http://localhost')` 而不是自己 split('?')：
 * 手写解析会在 percent-encoding 与 `+` 上出错，而企业微信的 msg_signature
 * 里出现 `+` 与 `=` 的可能性不低（hex 之外还有 base64 系字段在同一串里）。
 *
 * @param {object} req
 * @returns {object}
 */
function queryOf(req) {
  const url = typeof req?.url === 'string' ? req.url : ''
  if (url.indexOf('?') < 0) return {}
  const out = {}
  try {
    const parsed = new URL(url, 'http://localhost')
    for (const [key, value] of parsed.searchParams) out[key] = value
  } catch {
    return {}
  }
  return out
}

/**
 * `POST /kb/search`：按岗位知识域检索。
 *
 * **请求体里没有 `collections` 这个键** —— 不是"有但被忽略"，是压根不读。
 * 白名单由服务端的 roleId 推出来（src/knowledge/index.js 的 scopePlanFor），
 * 检索器拿到的 spec 里只有裁过的那几个域。判据：假检索器收到的 collections
 * 已经过裁剪，且请求体里塞 collections 不改变任何东西。
 *
 * 没装知识库插件时回 `E_KB_NOT_INSTALLED` + `notInstalled:true`，HTTP 409 ——
 * 不是 200 + 空 hits。"查了没有"与"查不了"要让用户看出不同：后者说明插件没装，
 * 而写成前者他会去别处找资料。
 *
 * @param {{ runtime?: object, retriever?: object }} [deps]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function kbSearchRoute({ runtime, retriever } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const query = typeof read.body.query === 'string' ? read.body.query.trim() : ''
    if (query === '') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.badRequest,
        message: '查什么：body.query 不能为空。',
      })
    }

    // 岗位**只从服务端配置取**。body.role 与 body.collections 一律不读 ——
    // 读了就得校验，而校验一个我们不会采信的字段只会让人以为"这里可以指定"。
    const configured = runtime && runtime.config && runtime.config.butler && runtime.config.butler.permission
      ? runtime.config.butler.permission.role
      : ''
    const roleId = typeof configured === 'string' ? configured.trim() : ''

    const org = await readOrgState(runtime?.workOrderRoot)
    if (org.ok !== true) {
      // 组织数据读坏了：回 500 并说清是数据问题。这条**不能**降级成"空结果"——
      // 空结果的意思是"没有这份资料"，真相是"我们不知道你是谁"。
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.failed,
        message: '组织数据读不到，查不了知识库：' + org.message,
      })
    }

    // 「这个岗位能不能读知识库」——在检索**之前**先判一次。
    //
    // 为什么不能只靠域白名单：白名单答的是「能查哪几个 collection」，
    // 它答不了「这个人压根不该查资料」。只查白名单等于用「范围」替代「资格」，
    // 那是最常见的一种权限设计错误。
    //
    // 位置很要紧：在 retrieve() 之前。判定在后、检索在前，等于先查出来再看许不许看。
    //
    // ── 为什么这里传**两参**（只按档位），不传 roleId ─────────────────
    //
    // 因为两套 id 还没打通（docs/知识库分域.md §7）：
    //   矩阵（src/org/matrix.js 的 ROLE_IDS）= owner / manager / staff / finance / hr / intern / guest
    //   org.json 的 role.id                    = role_ 前缀（/^role_[a-z0-9-]{2,32}$/）
    //
    // 把 `role_staff` 直接塞进 gateFor 的第三参，会走进
    // 「岗位不在册 → deny」那条分支（composeRole 找不到这个 id），
    // 结果是**所有人都被拒**——那不是收紧，是把功能打死。
    //
    // 所以这里按档位判（full / normal / readonly），域白名单按 role.id 判。
    // 两道各判各的、都不可省；等两套 id 打通之后，这一处改成三参即可
    //（届时 role 对象里会带 tier）。在那之前，"用错误的 id 硬判" 比 "少判一层" 更糟。
    const gate = gateFor(runtime?.config?.butler?.permission?.mode, 'kb.read')
    if (gate.decision === 'deny') {
      return writeFailure(res, {
        ok: false,
        code: BRIDGE_CODES.forbidden,
        message: `「kb.read」在当前岗位（${gate.role ?? roleId}）下不开放：${gate.reason ?? '岗位硬禁。'}`,
        decision: 'deny',
        action: 'kb.read',
        mode: gate.mode,
      })
    }

    const result = await retrieve({
      query,
      roleId,
      roles: org.state.roles,
      kbScopes: org.state.kbScopes,
      topK: read.body.topK,
      retriever,
    })

    if (result.ok === true) {
      writeJson(res, 200, { ok: true, data: result })
      return
    }

    // 三种失败三种码，因为它们要人做的动作不同（见 src/knowledge/index.js 的 KB_CODES）：
    //   NOT_INSTALLED → 去装插件（409：装完再来，不是请求写错）
    //   NO_ROLE / ROLE_UNKNOWN / NO_SCOPE → 去配组织或岗位（403：身份层面不许）
    //   BAD_QUERY → 改请求（400）
    //   RETRIEVER_FAILED → 报障（500）
    let status = 500
    let code = BRIDGE_CODES.failed
    if (result.code === 'E_KB_NOT_INSTALLED') { status = 409; code = 'E_KB_NOT_INSTALLED' }
    else if (result.code === 'E_KB_NO_ROLE' || result.code === 'E_KB_ROLE_UNKNOWN' || result.code === 'E_KB_NO_SCOPE') {
      status = 403
      code = BRIDGE_CODES.forbidden
    } else if (result.code === 'E_KB_BAD_QUERY') { status = 400; code = BRIDGE_CODES.badRequest }

    writeJson(res, status, {
      ok: false,
      code,
      kbCode: result.code,
      message: result.message,
      // notInstalled 单独一位：界面据此写「未接入」三个字，而不是「没查到」。
      notInstalled: result.notInstalled === true,
      ...(Array.isArray(result.collections) ? { collections: result.collections } : {}),
    })
  })
}

export const SUPERAGENT_MARKET_VERSION = '0.10.12'

/**
 * `POST /bootstrap`：首次启动的「我在哪、装了什么」自检。
 * @param {{ runtime?: object, env?: NodeJS.ProcessEnv }} [deps]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function bootstrapRoute({ runtime, env = process.env } = {}) {
  return guardedDataRoute(async (req, res) => {
    const workOrderRoot = runtime ? runtime.workOrderRoot : undefined
    const workspaceDir = butlerWorkspaceDir(workOrderRoot)

    let workspaceExists = false
    if (workspaceDir !== '') {
      try {
        workspaceExists = (await stat(workspaceDir)).isDirectory()
      } catch {
        workspaceExists = false
      }
    }

    const stored = await readSettings(workOrderRoot)
    const profileDir = profileDirOf(env)
    const profilePackagePath = join(profileDir, 'package.json')
    const manifest = await readJsonQuiet(profilePackagePath)
    const dependencies = manifest && typeof manifest === 'object' && manifest.dependencies && typeof manifest.dependencies === 'object'
      ? manifest.dependencies
      : {}
    const superagentPkg = await readJsonQuiet(join(profileDir, 'node_modules', 'dsh-session-superagent', 'package.json'))

    // 岗位投影：roleId 与 team-service 同一个来源（butler.permission.role），
// （细节见 docs/决定/）
    // 给一句「没配岗位」才是可修的。
    const configuredRole = runtime && runtime.config && runtime.config.butler && runtime.config.butler.permission
      ? runtime.config.butler.permission.role
      : ''
    const roleId = typeof configuredRole === 'string' ? configuredRole.trim() : ''
    const surfaces = publicSurfaces(roleId)

    writeJson(res, 200, {
      ok: true,
      settingsPath: settingsPath(workOrderRoot),
      butlerWorkspaceDir: workspaceDir,
      butlerWorkspaceExists: workspaceExists,
      butlerSessionId: stored.ok === true ? butlerSessionOf(stored.settings) : '',
      roleId,
      surfaces,
      superagent: {
        installed: superagentPkg !== undefined,
        version: superagentPkg && typeof superagentPkg === 'object' && typeof superagentPkg.version === 'string' ? superagentPkg.version : '',
        inProfileManifest: Object.prototype.hasOwnProperty.call(dependencies, 'dsh-session-superagent'),
        marketVersion: SUPERAGENT_MARKET_VERSION,
      },
      profilePackagePath,
    })
  })
}

// ─────────── W0 预留面的四条占位端点 ───────────
//
// 实现在 src/web/handlers/ 下，一个端点一个文件。这里只做转出：
// routes.js 已经是 1500 多行，再往里塞四段实现会让它更难读，
// 而四条端点的实现方是不同任务，各改各的文件不会互相覆盖。
//
// 这四条一律返回 501 + code:'not-implemented'（见 handlers/placeholder.js 的文件头）。
export { kbAdminRoute } from './handlers/kb-admin.js'
export { imOutboundRoute } from './handlers/im-outbound.js'
export { gateRulesRoute } from './handlers/gate-rules.js'
export { sessionsRoute } from './handlers/sessions.js'
