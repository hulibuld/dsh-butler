/**
 * `/api/dsh-butler` 的六个路由 —— 数据端点是源函数的原样出口。
 *
 * 设计口径（契约 §0.1 / §1.1）：
 *   - 桥**不新增数据源、不新增派生字段、不填 0、不估算**；
 *   - 信封两层不压平：顶层 `ok` 是桥口径（来源 / 方法 / JSON），`data.ok` 是源函数口径；
 *   - 每个端点只做三件事：guard → 读 body → 调用既有只读函数。
 *
 * 因此本文件里没有聚合、没有默认值补齐、没有单位换算。`/dashboard` 的八个指标
 * 长什么样，完全由 `services/dashboard.js` 决定；`/policy` 选哪一行完全由
 * `model/policy.js` 决定。
 *
 * 唯一的例外是 `/audit`：契约 §0.3 当时判定「审计流无端点」，因为 `core/audit.js`
 * 只有写、没有读回函数。本轮把读回放在**本文件内**（不碰 `core/audit.js`），
 * 只做「按 UTC 日分片取尾部若干行 → JSON.parse」，不做聚合、不做过滤、不补字段。
 */

import { open, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { collectDashboard } from '../services/dashboard.js'
import { auditRoot } from '../core/audit.js'
import { chooseModel, describePolicy, sizeOf } from '../model/policy.js'
import { listChannels } from '../model/channels.js'
import { createRateTracker } from '../host/rate-tracker.js'
import { readSettings, writeSettings } from '../core/settings.js'
import { guard, eventsRequestAllowed, readJsonBody, writeJson } from './http.js'
import { resolveService } from '../lib/host-api.js'

/** 桥的路径前缀。 */
export const BRIDGE_PREFIX = '/api/dsh-butler'

/** 七个端点路径（`exact`，无尾斜杠）。 */
export const BRIDGE_PATHS = Object.freeze({
  board: `${BRIDGE_PREFIX}/board`,
  dashboard: `${BRIDGE_PREFIX}/dashboard`,
  policy: `${BRIDGE_PREFIX}/policy`,
  audit: `${BRIDGE_PREFIX}/audit`,
  rate: `${BRIDGE_PREFIX}/rate`,
  settings: `${BRIDGE_PREFIX}/settings`,
  presets: `${BRIDGE_PREFIX}/presets`,
  events: `${BRIDGE_PREFIX}/events`,
})

/** 桥自己的传输层错误码（不往 `lib/errors.js` 的 `E_*` 业务码里塞）。 */
export const BRIDGE_CODES = Object.freeze({
  badRequest: 'bridge-bad-request',
  failed: 'bridge-failed',
})

/**
 * 读 body 并归一成「一个 JSON 对象」。
 *
 * 空 body 当 `{}`：契约 §1.3 明写 `/dashboard` 的请求体「必须是 `{}`（或省略）」，
 * 这几条 data 端点（`/board`、`/dashboard`、`/policy`、`/audit`）共用同一条读法，
 * 避免「省略 body 在 /dashboard 合法、在 /board 却 400」的怪相。`/events` 不走这里：
 * 它是 GET，没有请求体，来源校验在 `eventsRoute` 里单独做。
 *
 * 「省略」靠下面 `value === undefined` 这一支：`readJsonBody` 对 0 字节返回
 * `{ ok:true, value:undefined }`（t11 修的）。t11 之前它对空流也跑 `JSON.parse('')`，
 * 抛错后返回 400，于是这一支永远走不到、成了死代码。
 *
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
 *
 * @param {object} res
 * @param {object} result `{ ok:false, code, message }`
 */
function writeFailure(res, result) {
  const code = result.code ?? BRIDGE_CODES.failed
  const status = code === BRIDGE_CODES.badRequest ? 400 : 500
  writeJson(res, status, { ok: false, code, message: result.message ?? 'bridge failed' })
}

/**
 * 包一层：异常一律 500 + `bridge-failed`，不吐 stack。
 *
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
 *
 * 未知键忽略（客户端可能带 `_` 前缀的本地状态键，契约 §1.2）。
 *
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
 * `POST /dashboard`：`collectDashboard(runtime)` 的原样出口。
 *
 * 不接受任何参数：读取根由装配期决定（`runtime.home` / `runtime.workOrderRoot`），
 * 不由请求方指定。带未知键直接 400 —— 静默忽略会让人以为「传了生效了」。
 *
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
 *
 * 缺省语义严格照 `policy.js:41` 的实现，不在这里另立一套：
 *   - `reviewCount` / `failureCount` 缺省 `0`；
 *   - `costRemainingUsd` 缺省 `Infinity`（⇒ P7 永不命中）——所以**不给这个键**，
 *     由调用方从 `inputs` 里看出「不可得」，绝不填 0（填 0 会伪造「预算见底」）。
 *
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
 *
 * 理由见契约 §1.4：`chooseModel` 在 `src/` 内零调用者，`taskType` 等五项
 * 没有任何生产侧来源，只能由请求体给。
 *
 * `available` 是本轮新增的第四个键：`decision` 只说「该用多强」，能选哪些渠道、
 * 哪些模型、各自有哪些思考档位得问宿主 `llm` 服务。取不到就如实给空列表 +
 * `unavailable`，绝不编档位名。`inputs` / `decision` / `rules` 三键一个字不动。
 *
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

/**
 * `/settings` —— 管家自己的偏好（当前只有「默认模型与思考档位」）。
 *
 * 这是桥里**唯一一个会写盘**的端点，所以单独说明边界：
 *   - 只写 `$DSH_HOME/butler/settings.json`（与 work_orders 同级），不碰宿主任何配置；
 *   - body 里没有 `defaultModel` 就只读不写（同一个端点兼作读接口，少一条路由少一处守卫）；
 *   - 写失败如实回 500，不假装成功 —— 用户以为选好了、实际没存下来，下次派活才发现是最糟的。
 */
export function settingsRoute({ runtime } = {}) {
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)

    const root = runtime?.workOrderRoot
    const patch = read.body && typeof read.body === 'object' ? read.body.defaultModel : undefined
    if (patch && typeof patch === 'object') {
      const written = await writeSettings(root, { defaultModel: patch })
      if (written.ok !== true) {
        return writeFailure(res, { ok: false, code: BRIDGE_CODES.failed, message: written.message })
      }
      return writeJson(res, 200, { ok: true, data: { ok: true, settings: written.settings, path: written.path, saved: true } })
    }

    const stored = await readSettings(root)
    if (stored.ok !== true) {
      return writeJson(res, 200, { ok: true, data: { ok: false, code: 'settings-unavailable', message: stored.message, path: stored.path } })
    }
    return writeJson(res, 200, { ok: true, data: { ok: true, settings: stored.settings, path: stored.path, existed: stored.existed } })
  })
}

/** 审计回读：默认取尾部多少条。 */
export const AUDIT_TAIL_LIMIT = 20

/** 单个 JSONL 最多读多少字节（从文件尾往前读这么多，不整文件读进内存）。 */
export const AUDIT_MAX_BYTES = 64 * 1024

/** 最多回溯几个日分片（跨 UTC 日零点时最新那个文件可能只有一两行）。 */
export const AUDIT_MAX_FILES = 3

/**
 * `core/audit.js:48` `recordAudit` 写下的行，字段就这些（该文件是唯一写入方）：
 *   `at`（必有，ISO）· `actor` · `action` · `target` · `decision` · `gate`
 * 外加可选 `workOrderId`、`orphan`（见 `src/session/launcher.js:141` 的唯一调用点）。
 *
 * 这里按这个顺序显式取一遍，就是为了「逐字段映射、不臆造」；取完之后再把
 * 白名单之外的键原样附上——将来 `recordAudit` 加字段，界面不会因为桥不认就丢信息。
 */
const AUDIT_FIELDS = Object.freeze(['at', 'actor', 'action', 'target', 'decision', 'gate', 'workOrderId', 'orphan'])

/**
 * 把一行 JSON 映射成审计条目；不是对象就返回 null（坏行）。
 *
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
 *
 * 文件名固定是 `<YYYY-MM-DD>.jsonl`（`core/audit.js:35`），所以按名字倒序就是按时间倒序，
 * 不用去 stat 每个文件的 mtime。
 *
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
 *
 * 只给 `readTailLines` 判断行边界用：看 `start - 1` 那个字节是不是换行，
 * 就知道 `start` 压在行首还是压在行中间。
 *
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
 *
 * 起始位置落在文件中间时，第一段**可能**是半行——只有真是半行才丢，否则会把一条记录截成两条假记录；
 * 反过来，`start` 恰好压在行边界上（`size - maxBytes` 是行宽整数倍）时第一段是一整行，
 * 这时丢掉它就白丢一条真记录（t13 复审抓的 low finding：400 行 × 512 字节、总长 204800、
 * `start = 139264` 整除，本可读 128 条却只读到 127 条）。
 *
 * 判据是 `start - 1` 那个字节：是 `0x0A` 说明 `start` 紧跟在换行之后、正好压在行首；
 * 不是换行（或 `start` 本来就是 0）说明真的从半行开始。
 *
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
    // `partial` 的含义是「没从文件头开始读」——它决定 `truncated`，与丢不丢第一段是两件事。
    const partial = start > 0
    // 尾部最后一个元素是空串（文件以 \n 结尾）或半行；半行解析不出来会被当成坏行，这里先削掉空串。
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    // 只有 start-1 不是换行时才真的读到了半行；压在行边界上就整行保留。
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
 *
 * 契约 §0.3 的偏差说明：那一节判定「审计流没有端点、`core/audit.js` 没有读回函数」，
 * 于是客户端审计卡只能是空态。`core/audit.js` 确实只有写，所以读回放在这里——
 * 本文件是桥，桥本来就负责把宿主落盘的东西搬给界面。
 *
 * 三条纪律：
 *   - **只读**：只有 `open(...,'r')` / `readdir` / `stat`，没有任何写路径；
 *   - **有上限**：单文件最多 `AUDIT_MAX_BYTES` 字节（尾部），最多回溯 `AUDIT_MAX_FILES`
 *     个分片，最多返回 `limit` 条；被削掉的量由 `truncated` 说明；
 *   - **不报错**：目录/文件不存在是常态（还没人跑过动作），返回 `entries: []` + `reason`。
 *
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

    // 从最新分片往前，把条目「接」到数组前面，保证最终顺序是时间正序。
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
 *
 * 来源校验与三个 POST 端点**完全同一套**；方法白名单换成 GET / HEAD。
 * 非 GET/HEAD → 405 空响应（照 `client-hmr:141`，不写 JSON：这个通道不说 JSON）。
 *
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
 *
 * 数据只有一个来源：宿主实时事件 `session/event` 里 `assistant/message` 的
 * `usage.outputTokens`。账本出不来这个数（`days` 是天粒度、`planHourBuckets`
 * 只有小时桶且只覆盖一个 provider、`planSamples` 是空的），所以这里不读账本。
 *
 * 采样器在**第一次被问**时才订阅事件（见 `host/rate-tracker.js`），返回的
 * `runs` 只含窗口内样本数 ≥ 2 的 run，`workOrderId` 拿不到就是 `null`。
 *
 * @param {{ runtime?: object, tracker?: object }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function rateRoute({ runtime, tracker } = {}) {
  // 采样器**在装配时定一个、端点共用**：每次请求新建一个的话窗口永远是空的。
  const rateTracker = tracker ?? runtime?.rateTracker ?? createRateTracker({ host: runtime?.host })
  return guardedDataRoute(async (req, res) => {
    const read = await readObjectBody(req)
    if (!read.ok) return writeFailure(res, read)
    writeJson(res, 200, { ok: true, data: rateTracker.snapshot() })
  })
}

/**
 * `POST /presets`：宿主当前的 Agent 预设清单（封板键那个下拉的数据源）。
 *
 * 为什么要有这条：浏览器侧拿不到宿主服务，预设名不能硬编码。客户端 `loadPresets()`
 * 一开始就写了 `callBridge('presets', {})`，但桥里没有这条路由 —— 每次启动都 404，
 * catch 之后回落成空数组，于是下拉永远不显示（实测在 resource timing 里能数到三条 404）。
 *
 * 只转述，不补齐：`name` / `description` / `order` / `broken` 有就带、没有就不带；
 * 宿主没提供 `agentPresets` 服务时回 `presets: []` + `unavailable`，让调用方去决定
 * 「整块不显示」，而不是这里编一个默认预设。
 *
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
 *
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
  ]
}
