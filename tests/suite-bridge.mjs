/**
 * 冒烟测试：`/api/dsh-butler` 客户端桥的不变量回归。
 *
 * 目的：给 `src/web/`（routes / http / events）一张网兜。这里断言的是**不变量**，
 * 不是「跑一遍看有没有报错」：
 *   - 六条路由的 kind / path 与契约 §1 逐字一致（改路径就会红）；
 *   - guard **先来源后方法**（顺序反了，外部来源就能用 405 探测端点存在）；
 *   - 坏 JSON 与 >64 KiB 同一条 400 文案；
 *   - SSE 三个响应头与首帧逐字，断开后 `size()` 归 0；
 *   - 六个数据端点的 JSON 响应头（content-type + referrer-policy）逐字；
 *   - HEAD /events 只回头、不进连接集合（size 不增，断开后归 0）；
 *   - SSE 帧的键集合恒 ⊆ {type,card,at,reason}，只有 dashboard 帧可能带 fingerprint；
 *   - 信封两层不压平（顶层 `ok` 是桥口径，`data.ok` 是源函数口径）。
 *
 * 与 `scripts/verify/verify-sse-live.mjs` 的分工：那边验「emit 之后真的收到帧」的
 * 端到端链路，这边验「形状与顺序不许变」；两者不合并、不互相调用。
 *
 * 跑法：`node tests/suite-bridge.mjs`，或由 `tests/smoke.mjs` 并列调用。
 * 不在 package.json 的 files 白名单里，不会被打进包。
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  AUDIT_MAX_BYTES,
  AUDIT_MAX_FILES,
  AUDIT_TAIL_LIMIT,
  BRIDGE_CODES,
  BRIDGE_PATHS,
  BRIDGE_PREFIX,
  auditRoute,
  createBridgeRoutes,
  normalizePolicyInputs,
  policyRoute,
  presetsRoute,
  settingsRoute,
  beaconRoute,
  sessionRoute,
} from '../src/web/routes.js'
import { recordAudit } from '../src/core/audit.js'
import {
  BEACON_FIELD_MAX,
  BEACON_FILE_NAME,
  beaconFile,
  diagRoot,
  normalizeBeacon,
  rotateBeaconIfNeeded,
} from '../src/core/beacon.js'
import { BUTLER_SESSION_ID_MAX } from '../src/core/settings.js'
import { CHANNEL_MODEL_LIMIT } from '../src/model/channels.js'
import { RATE_WINDOW_MS, createRateTracker } from '../src/host/rate-tracker.js'
import { attachChangedChannel, emitChanged } from '../src/web/changed.js'
import {
  CARDS,
  changedFrame,
  createEventChannel,
  sseData,
} from '../src/web/events.js'
import {
  BRIDGE_TRUST,
  MAX_JSON_BODY_BYTES,
  eventsRequestAllowed,
  guard,
  isBridgeRequestAllowed,
  isLoopbackAddress,
  isLoopbackHostname,
  readJsonBody,
} from '../src/web/http.js'

let failed = 0
const lines = []

/**
 * @param {string} name
 * @param {boolean} condition
 * @param {string} [detail]
 */
function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/**
 * 造一个能被 `for await` 读的假请求。
 *
 * `readJsonBody` 依赖 `for await (const chunk of req)` 与 `chunk.length`
 * （不是 `Buffer.byteLength`），所以这里刻意喂 Buffer —— 用字符串会让
 * 「>64 KiB」那条断言在多字节字符下测不准。
 *
 * @param {{ method?: string, headers?: object, remoteAddress?: string, localAddress?: string, body?: unknown }} [options]
 */
function makeReq(options = {}) {
  const {
    method = 'POST',
    headers = { host: '127.0.0.1:64427' },
    remoteAddress = '127.0.0.1',
    localAddress = '127.0.0.1',
    body,
  } = options
  const chunks = []
  if (body !== undefined) {
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    chunks.push(Buffer.from(text, 'utf8'))
  }
  const req = {
    method,
    headers,
    socket: { remoteAddress, localAddress },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  return req
}

/**
 * 造一个记录写出的假响应。
 *
 * `res.on('close')` 是 SSE 通道摘除连接的唯一入口，所以 `destroy()` 必须真触发 close。
 */
function makeRes() {
  const listeners = new Map()
  const chunks = []
  const res = {
    status: 0,
    headers: null,
    ended: false,
    destroyed: false,
    writeHead(status, headers) {
      res.status = status
      if (headers !== undefined) res.headers = headers
      return res
    },
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
    end(payload) {
      if (payload !== undefined) chunks.push(String(payload))
      res.ended = true
      return res
    },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return res
    },
    emit(event) {
      for (const handler of listeners.get(event) ?? []) handler()
      return res
    },
    destroy() {
      res.destroyed = true
      res.emit('close')
      return res
    },
    get text() {
      return chunks.join('')
    },
    get json() {
      try {
        return JSON.parse(res.text)
      } catch {
        return null
      }
    },
  }
  return res
}

/** 最后一条审计条目的 target（用来看「读的是不是尾部」）。 */
function textTail(entries) {
  const last = entries[entries.length - 1]
  return last && typeof last.target === 'string' ? last.target : ''
}

/** 取某条路由的 handler（按 path 找，避免依赖返回顺序做索引）。 */
function handlerOf(routes, path) {
  const found = routes.find((route) => route.path === path)
  if (!found) throw new Error(`路由不存在：${path}`)
  return found.handler
}

/**
 * 从一个 SSE 响应里解析出所有数据帧。
 *
 * 只认 `data: <json>\n\n` 这一种帧（`sseData` 的产出），首帧是 `: connected\n\n` 注释，跳过。
 * 解析失败的帧不抛错 —— 让断言去红，别把整个 suite 崩掉。
 *
 * @param {{ text: string }} res
 * @returns {object[]}
 */
function framesOf(res) {
  const frames = []
  for (const block of String(res.text ?? '').split('\n\n')) {
    if (!block.startsWith('data: ')) continue
    try {
      frames.push(JSON.parse(block.slice('data: '.length)))
    } catch {
      frames.push(null)
    }
  }
  return frames
}

const home = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-'))
const snapshotsRoot = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-wo-'))

/**
 * 造一个每行「含换行」恰好 `width` 字节的 JSONL 分片。
 *
 * 尾部读的边界判定只有靠**精确行宽**才测得准：`start = size - AUDIT_MAX_BYTES`
 * 落在哪里完全由行宽决定。行宽能整除 start 时 `start` 压在行首，否则压在半行里。
 *
 * @param {number} width 含末尾 \n 的字节数
 * @param {number} count 行数
 * @returns {string}
 */
function buildFixedWidthShard(width, count) {
  const lines = []
  for (let index = 0; index < count; index += 1) {
    const base = {
      at: '2026-01-01T00:00:00.000Z',
      actor: 'butler',
      action: 'session.create',
      target: `t-${index}`,
      decision: 'allowed',
      gate: 'session-create',
    }
    let text = JSON.stringify({ ...base, pad: '' })
    const need = width - 1 - Buffer.byteLength(text)
    if (need < 0) throw new Error(`行宽 ${width} 装不下：最小 ${Buffer.byteLength(text) + 1}`)
    text = JSON.stringify({ ...base, pad: 'x'.repeat(need) })
    if (Buffer.byteLength(text) + 1 !== width) throw new Error(`行宽没对齐：${Buffer.byteLength(text) + 1} != ${width}`)
    lines.push(text)
  }
  return lines.join('\n') + '\n'
}

/** 一个最小的 runtime：board 用得到 service，dashboard 用得到 home / workOrderRoot。 */
function makeRuntime(service) {
  return { service, home, workOrderRoot: snapshotsRoot, snapshots: [] }
}

/** 记一次调用次数，用来证明「guard 拦下之后源函数一次都没被调用」。 */
function countingService(payload) {
  const state = { calls: 0 }
  state.service = {
    async listWorkOrders() {
      state.calls += 1
      return payload
    },
  }
  return state
}

async function main() {
  // ── 一、六条路由的形状与契约 §1 逐字一致 ──────────────────────────────
  ok('BRIDGE_PREFIX 是 /api/dsh-butler', BRIDGE_PREFIX === '/api/dsh-butler', BRIDGE_PREFIX)

  const routes = createBridgeRoutes({ runtime: makeRuntime(undefined), channel: createEventChannel() })

  ok('桥恰好十条路由（八条读端点 + 语音两条）', routes.length === 10, `实际 ${routes.length} 条`)
  ok('十条路由 kind 全部是 exact', routes.every((route) => route.kind === 'exact'), routes.map((route) => route.kind).join(','))
  ok('/board 路径逐字', BRIDGE_PATHS.board === '/api/dsh-butler/board', BRIDGE_PATHS.board)
  ok('/dashboard 路径逐字', BRIDGE_PATHS.dashboard === '/api/dsh-butler/dashboard', BRIDGE_PATHS.dashboard)
  ok('/policy 路径逐字', BRIDGE_PATHS.policy === '/api/dsh-butler/policy', BRIDGE_PATHS.policy)
  ok('/audit 路径逐字', BRIDGE_PATHS.audit === '/api/dsh-butler/audit', BRIDGE_PATHS.audit)
  ok('/rate 路径逐字', BRIDGE_PATHS.rate === '/api/dsh-butler/rate', BRIDGE_PATHS.rate)
  ok('/settings 路径逐字', BRIDGE_PATHS.settings === '/api/dsh-butler/settings', BRIDGE_PATHS.settings)
  ok('/presets 路径逐字', BRIDGE_PATHS.presets === '/api/dsh-butler/presets', BRIDGE_PATHS.presets)
  ok('/events 路径逐字', BRIDGE_PATHS.events === '/api/dsh-butler/events', BRIDGE_PATHS.events)
  ok('/speech 路径逐字', BRIDGE_PATHS.speech === '/api/dsh-butler/speech', BRIDGE_PATHS.speech)
  ok(
    '/speech-capabilities 路径逐字（连字符，不是驼峰）',
    BRIDGE_PATHS.speechCapabilities === '/api/dsh-butler/speech-capabilities',
    BRIDGE_PATHS.speechCapabilities,
  )
  ok(
    '路由顺序是 board → dashboard → policy → audit → rate → settings → presets → events → speech → speech-capabilities',
    routes.map((route) => route.path).join(',') === [
      BRIDGE_PATHS.board,
      BRIDGE_PATHS.dashboard,
      BRIDGE_PATHS.policy,
      BRIDGE_PATHS.audit,
      BRIDGE_PATHS.rate,
      BRIDGE_PATHS.settings,
      BRIDGE_PATHS.presets,
      BRIDGE_PATHS.events,
      BRIDGE_PATHS.speech,
      BRIDGE_PATHS.speechCapabilities,
    ].join(','),
    routes.map((route) => route.path).join(','),
  )
  ok('路由里没有尾斜杠', routes.every((route) => !route.path.endsWith('/')), routes.map((route) => route.path).join(','))
  ok(
    'BRIDGE_CODES 两个字面值未变',
    BRIDGE_CODES.badRequest === 'bridge-bad-request' && BRIDGE_CODES.failed === 'bridge-failed',
    JSON.stringify(BRIDGE_CODES),
  )
  ok(
    'BRIDGE 的信任表是空表（只收本机）',
    Array.isArray(BRIDGE_TRUST.hosts) && BRIDGE_TRUST.hosts.length === 0 && BRIDGE_TRUST.publicHost === '',
    JSON.stringify(BRIDGE_TRUST),
  )
  ok('MAX_JSON_BODY_BYTES 是 64 KiB', MAX_JSON_BODY_BYTES === 64 * 1024, String(MAX_JSON_BODY_BYTES))

  // ── 二、guard：三态 + 顺序（先来源 403，再方法 405）────────────────────
  const goodReq = makeReq({ method: 'POST', body: {} })
  ok('loopback 同源 POST 通过 guard', guard(goodReq, makeRes()) === true)

  const crossSite = makeReq({ method: 'POST', headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } })
  const crossSiteRes = makeRes()
  const crossSiteVerdict = guard(crossSite, crossSiteRes)
  ok(
    'cross-site 的 POST 被 403 拦下',
    crossSiteVerdict === false &&
      crossSiteRes.status === 403 &&
      crossSiteRes.json?.error === 'requests must come from the local host or a configured trusted host',
    `${crossSiteRes.status} ${crossSiteRes.text}`,
  )

  const external = makeReq({ method: 'POST', headers: { host: 'example.com' }, remoteAddress: '203.0.113.9' })
  const externalRes = makeRes()
  ok(
    '非 loopback 来源被 403 拦下',
    guard(external, externalRes) === false && externalRes.status === 403,
    `${externalRes.status} ${externalRes.text}`,
  )

  const wrongMethod = makeReq({ method: 'GET', headers: { host: '127.0.0.1:64427' } })
  const wrongMethodRes = makeRes()
  ok(
    '同源 GET 打到数据端点是 405，且文案带方法名',
    guard(wrongMethod, wrongMethodRes) === false &&
      wrongMethodRes.status === 405 &&
      wrongMethodRes.json?.error === 'method not allowed: GET',
    `${wrongMethodRes.status} ${wrongMethodRes.text}`,
  )

  // 顺序断言：cross-site + 错方法时，必须是 403 而不是 405。
  // 反过来写的话，外部来源能用 405 探测「这个端点存在」。
  const crossSiteGet = makeReq({ method: 'GET', headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } })
  const crossSiteGetRes = makeRes()
  guard(crossSiteGet, crossSiteGetRes)
  ok(
    '顺序：cross-site 的 GET 是 403 而不是 405',
    crossSiteGetRes.status === 403 && crossSiteGetRes.json?.error !== undefined,
    `${crossSiteGetRes.status} ${crossSiteGetRes.text}`,
  )

  ok('缺 host 头一律拒', isBridgeRequestAllowed(makeReq({ headers: {} })) === false)
  ok(
    'origin 与 Host 不一致时拒',
    isBridgeRequestAllowed(
      makeReq({ headers: { host: '127.0.0.1:64427', origin: 'http://127.0.0.1:9999' } }),
    ) === false,
  )
  ok(
    'origin 与 Host 一致时放行',
    isBridgeRequestAllowed(
      makeReq({ headers: { host: '127.0.0.1:64427', origin: 'http://127.0.0.1:64427' } }),
    ) === true,
  )
  ok(
    'loopback Host 配非 loopback remoteAddress 时拒（不看 trust 表）',
    isBridgeRequestAllowed(
      makeReq({ headers: { host: 'localhost:64427' }, remoteAddress: '10.0.0.7' }),
    ) === false,
  )
  ok('isLoopbackAddress 认三种写法', isLoopbackAddress('127.0.0.1') && isLoopbackAddress('::1') && isLoopbackAddress('::ffff:127.0.0.1') && isLoopbackAddress('127.5.6.7') === true)
  ok('isLoopbackHostname 认 localhost 与 127.x', isLoopbackHostname('localhost') && isLoopbackHostname('127.0.0.1') && isLoopbackHostname('::1'))
  ok('isLoopbackHostname 不认 example.com', isLoopbackHostname('example.com') === false)

  // ── 三、Bad request：坏 JSON / >64 KiB / 非对象 body ───────────────────
  const runtime = makeRuntime(undefined)
  const boardHandler = handlerOf(createBridgeRoutes({ runtime, channel: createEventChannel() }), BRIDGE_PATHS.board)

  const badJsonRes = makeRes()
  await boardHandler(makeReq({ body: '{not json' }), badJsonRes)
  ok(
    '坏 JSON 是 400 + bridge-bad-request',
    badJsonRes.status === 400 &&
      badJsonRes.json?.ok === false &&
      badJsonRes.json?.code === 'bridge-bad-request' &&
      badJsonRes.json?.message === 'malformed JSON body',
    `${badJsonRes.status} ${badJsonRes.text}`,
  )

  const oversized = '{"a":"' + 'x'.repeat(MAX_JSON_BODY_BYTES) + '"}'
  const oversizedRes = makeRes()
  await boardHandler(makeReq({ body: oversized }), oversizedRes)
  ok(
    '>64 KiB 也是 400，且与坏 JSON 共用同一条文案',
    oversizedRes.status === 400 && oversizedRes.json?.message === 'malformed JSON body',
    `${oversizedRes.status} ${oversizedRes.text}`,
  )

  const arrayRes = makeRes()
  await boardHandler(makeReq({ body: '[1,2,3]' }), arrayRes)
  ok(
    'body 是数组时 400 且文案说明要 JSON 对象',
    arrayRes.status === 400 && arrayRes.json?.message === 'body must be a JSON object',
    `${arrayRes.status} ${arrayRes.text}`,
  )

  // 空 body 不再是坏 JSON（t11 修）：`readJsonBody` 对 0 字节返回 { ok:true, value:undefined }，
  // `readObjectBody` 那支 `value === undefined → {}` 因此变成活代码。契约 §1.3 写的是
  // `/dashboard` 的 body「必须是 `{}`（或省略）」，而 `fetch(url, { method:'POST' })`
  // 不带 body 正是「省略」——这条以前落 400，是真的会把客户端打回去。
  const emptyBodyVerdict = await readJsonBody(makeReq({ body: undefined }))
  ok(
    'readJsonBody 对空流返回 {ok:true,value:undefined}，不是 400',
    emptyBodyVerdict.ok === true && emptyBodyVerdict.value === undefined,
    JSON.stringify(emptyBodyVerdict),
  )

  const emptyStringVerdict = await readJsonBody(makeReq({ body: '' }))
  ok(
    "readJsonBody 对空串 '' 与省略 body 同语义",
    emptyStringVerdict.ok === true && emptyStringVerdict.value === undefined,
    JSON.stringify(emptyStringVerdict),
  )

  // 下面两条要证明「真的进到了 handler 里」，所以给一个真会应答的 service；
  // 用上面那个 runtime（service 为 undefined）会落 500，就分不清是 body 层还是 service 层拦的。
  const emptyBodyService = countingService({ ok: true, workOrders: [], attentionBudget: null, degradedListing: null })
  const emptyBodyRoutes = createBridgeRoutes({
    runtime: makeRuntime(emptyBodyService.service),
    channel: createEventChannel(),
  })
  const emptyBodyHandler = handlerOf(emptyBodyRoutes, BRIDGE_PATHS.board)

  const emptyRes = makeRes()
  await emptyBodyHandler(makeReq({ body: undefined }), emptyRes)
  ok(
    '省略 body 按 {} 处理：真的进 handler（不是 400，也不是空的假快照）',
    emptyRes.status === 200 && emptyRes.json?.ok === true && emptyBodyService.calls === 1,
    `${emptyRes.status} calls=${emptyBodyService.calls} ${emptyRes.text.slice(0, 120)}`,
  )

  const emptyStringRes = makeRes()
  await emptyBodyHandler(makeReq({ body: '' }), emptyStringRes)
  ok(
    "body 是空串 '' 时同样按 {} 处理",
    emptyStringRes.status === 200 && emptyStringRes.json?.ok === true && emptyBodyService.calls === 2,
    `${emptyStringRes.status} calls=${emptyBodyService.calls} ${emptyStringRes.text.slice(0, 120)}`,
  )

  const emptyObjectRes = makeRes()
  await boardHandler(makeReq({ body: {} }), emptyObjectRes)
  ok(
    'body 是 {} 时正常进 handler（契约要求的「省略」等价形态）',
    emptyObjectRes.status !== 400,
    `${emptyObjectRes.status} ${emptyObjectRes.text.slice(0, 120)}`,
  )

  // 牙齿：guard 拦下之后，源函数一次都不该被调用。
  const spy = countingService({ ok: true, workOrders: [], attentionBudget: null, degradedListing: null })
  const spyRoutes = createBridgeRoutes({ runtime: makeRuntime(spy.service), channel: createEventChannel() })
  const spyRes = makeRes()
  await handlerOf(spyRoutes, BRIDGE_PATHS.board)(
    makeReq({ headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' }, body: {} }),
    spyRes,
  )
  ok(
    '被 403 拦下时 listWorkOrders 零调用',
    spyRes.status === 403 && spy.calls === 0,
    `status=${spyRes.status} calls=${spy.calls}`,
  )

  // ── 四、SSE：三个响应头 + 首帧逐字 + 断开归零 ──────────────────────────
  const channel = createEventChannel({ log: { warn() {} } })
  const eventsHandler = handlerOf(
    createBridgeRoutes({ runtime, channel }),
    BRIDGE_PATHS.events,
  )

  const sseRes = makeRes()
  eventsHandler(makeReq({ method: 'GET' }), sseRes)
  ok('SSE 状态码 200', sseRes.status === 200, String(sseRes.status))
  ok(
    'SSE content-type 逐字',
    sseRes.headers?.['content-type'] === 'text/event-stream',
    String(sseRes.headers?.['content-type']),
  )
  ok('SSE cache-control 逐字', sseRes.headers?.['cache-control'] === 'no-cache', String(sseRes.headers?.['cache-control']))
  ok('SSE connection 逐字', sseRes.headers?.['connection'] === 'keep-alive', String(sseRes.headers?.['connection']))
  ok('SSE 首帧恰为 ": connected\\n\\n"', sseRes.text === ': connected\n\n', JSON.stringify(sseRes.text))
  ok('连上后 size() 为 1', channel.size() === 1, String(channel.size()))

  const headRes = makeRes()
  eventsHandler(makeReq({ method: 'HEAD' }), headRes)
  ok('HEAD 只回头不保持长连接（不进集合）', headRes.ended === true && channel.size() === 1, `size=${channel.size()} ended=${headRes.ended}`)

  const written = channel.emit(changedFrame({ card: 'board', reason: 'suite:probe' }))
  ok('emit 写到 1 条连接', written === 1, String(written))
  const frameText = sseRes.text.startsWith(': connected\n\n') ? sseRes.text.slice(': connected\n\n'.length) : sseRes.text
  ok('帧以 "data: " 开头、以两个换行结尾', frameText.startsWith('data: ') && frameText.endsWith('\n\n'), JSON.stringify(frameText))
  // 解析失败要落成一条 FAIL 记录，不能让整个 suite 崩掉 —— 崩溃会吞掉前面所有结果，
  // 而「首帧被改坏」恰恰是最想让它红得清楚的那种改动。
  let parsed = null
  try {
    parsed = JSON.parse(frameText.slice('data: '.length).trim())
  } catch {
    parsed = null
  }
  ok('帧是合法 JSON（坏帧不许崩，要报失败）', parsed !== null, JSON.stringify(frameText))
  ok(
    '帧只有 type/card/at/reason 四个键，不带数据',
    parsed !== null &&
      JSON.stringify(Object.keys(parsed).sort()) === JSON.stringify(['at', 'card', 'reason', 'type']),
    JSON.stringify(parsed === null ? Object.keys({}) : Object.keys(parsed)),
  )
  ok(
    '帧 type 是 changed、reason 原样带出',
    parsed !== null && parsed.type === 'changed' && parsed.reason === 'suite:probe',
    JSON.stringify(parsed),
  )

  ok(
    '断开（close）后 size() 归 0',
    (() => {
      sseRes.destroy()
      return channel.size() === 0
    })(),
    String(channel.size()),
  )
  ok('没有连接时 emit 返回 0', channel.emit(changedFrame({ card: 'board' })) === 0)

  const disposeRes = makeRes()
  eventsHandler(makeReq({ method: 'GET' }), disposeRes)
  const disposeSizeBefore = channel.size()
  channel.dispose()
  ok(
    'dispose() 断开连接并清空集合',
    disposeSizeBefore === 1 && channel.size() === 0 && disposeRes.destroyed === true,
    `before=${disposeSizeBefore} after=${channel.size()} destroyed=${disposeRes.destroyed}`,
  )

  const eventsWrongMethod = makeRes()
  eventsHandler(makeReq({ method: 'POST' }), eventsWrongMethod)
  ok(
    '/events 的错方法是 405 空响应（不是 JSON）',
    eventsWrongMethod.status === 405 && eventsWrongMethod.text === '',
    `${eventsWrongMethod.status} ${JSON.stringify(eventsWrongMethod.text)}`,
  )

  const eventsCrossSite = makeRes()
  eventsHandler(makeReq({ method: 'GET', headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } }), eventsCrossSite)
  ok(
    '/events 的 cross-site GET 是 403 JSON',
    eventsCrossSite.status === 403 && eventsCrossSite.json?.error !== undefined,
    `${eventsCrossSite.status} ${eventsCrossSite.text}`,
  )
  ok('eventsRequestAllowed 只返回布尔、不写响应', (() => {
    const probe = makeRes()
    const verdict = eventsRequestAllowed(makeReq({ method: 'GET' }))
    return verdict === true && probe.status === 0
  })())

  ok('CARDS 是六个卡片名', CARDS.join(',') === 'board,dashboard,audit,policy,rate,settings', CARDS.join(','))
  ok(
    'changedFrame 把未知卡片回落成 board',
    changedFrame({ card: 'nope' }).card === 'board',
    changedFrame({ card: 'nope' }).card,
  )
  ok(
    'fingerprint 只出现在 dashboard 帧里',
    changedFrame({ card: 'dashboard', fingerprint: 'fp' }).fingerprint === 'fp' &&
      changedFrame({ card: 'board', fingerprint: 'fp' }).fingerprint === undefined,
  )
  ok('sseData 序列化格式逐字', sseData({ a: 1 }) === 'data: {"a":1}\n\n', JSON.stringify(sseData({ a: 1 })))

  // ── 四·五、/audit：读回尾部若干条，读不到不报错 ────────────────────────
  //
  // 这一节的重点不是「能读到」，是三条不变量：**读不到不算错**（目录/文件不存在都 ok:true）、
  // **有上限**（不会把整本 JSONL 拖进内存）、**不臆造字段**（条目字段就是 core/audit.js 写下的那些）。

  ok('AUDIT_TAIL_LIMIT 是个小数字', Number.isFinite(AUDIT_TAIL_LIMIT) && AUDIT_TAIL_LIMIT > 0 && AUDIT_TAIL_LIMIT <= 200, String(AUDIT_TAIL_LIMIT))
  ok('AUDIT_MAX_BYTES 有上限（≤1 MiB）', AUDIT_MAX_BYTES > 0 && AUDIT_MAX_BYTES <= 1024 * 1024, String(AUDIT_MAX_BYTES))
  ok('AUDIT_MAX_FILES 回溯分片数有限', Number.isFinite(AUDIT_MAX_FILES) && AUDIT_MAX_FILES > 0 && AUDIT_MAX_FILES <= 10, String(AUDIT_MAX_FILES))

  const auditHome = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-audit-'))
  const auditWoRoot = join(auditHome, 'butler', 'work_orders')
  const auditDir = join(auditHome, 'butler', 'audit')

  // 目录还不存在（还没人跑过动作）—— 这是常态，不是错误。
  const missingRes = makeRes()
  await auditRoute({ runtime: makeRuntime(undefined) })(makeReq({ body: undefined }), missingRes)
  ok(
    '审计目录不存在时是 200 + entries:[] + reason（不 500）',
    missingRes.status === 200 &&
      missingRes.json?.ok === true &&
      Array.isArray(missingRes.json?.data?.entries) &&
      missingRes.json.data.entries.length === 0 &&
      missingRes.json?.data?.truncated === false &&
      typeof missingRes.json?.data?.reason === 'string' &&
      missingRes.json.data.reason.length > 0,
    `${missingRes.status} ${missingRes.text.slice(0, 160)}`,
  )
  // 「省略 body」与「body 是 {}」必须给出**逐字节相同**的结果：这正是 t11 修的那条。
  // 若 body 层还拦空流，省略那次会是 400 'malformed JSON body'，两者对不上。
  const emptyObjRes = makeRes()
  await auditRoute({ runtime: makeRuntime(undefined) })(makeReq({ body: {} }), emptyObjRes)
  ok(
    '省略 body 与 body:{} 结果一致（都穿透到了 handler）',
    missingRes.status === 200 &&
      emptyObjRes.status === 200 &&
      JSON.stringify(missingRes.json?.data) === JSON.stringify(emptyObjRes.json?.data),
    `省略=${missingRes.status} ${missingRes.text.slice(0, 80)} / {}==${emptyObjRes.status} ${emptyObjRes.text.slice(0, 80)}`,
  )

  // 造三条真记录（走生产侧同一个 recordAudit，不是手写 JSON）。
  const auditRuntime = { service: undefined, home: auditHome, workOrderRoot: auditWoRoot, snapshots: [] }
  const auditRouteHandler = auditRoute({ runtime: auditRuntime })
  for (const index of [1, 2, 3, 4]) {
    recordAudit(auditWoRoot, {
      actor: 'butler',
      action: 'session.create',
      target: `sess-${index}`,
      decision: index === 2 ? 'denied' : 'allowed',
      gate: 'session-create',
      ...(index === 4 ? { orphan: true } : {}),
    })
  }

  const autoRes = makeRes()
  await auditRouteHandler(makeReq({ body: {} }), autoRes)
  const autoEntries = autoRes.json?.data?.entries
  ok('有记录时 200 + 四条', autoRes.status === 200 && Array.isArray(autoEntries) && autoEntries.length === 4, `${autoRes.status} ${autoRes.text.slice(0, 160)}`)
  ok(
    '/audit 条目按时间正序（最早在前）',
    Array.isArray(autoEntries) && autoEntries.map((entry) => entry.target).join(',') === 'sess-1,sess-2,sess-3,sess-4',
    Array.isArray(autoEntries) ? autoEntries.map((entry) => entry.target).join(',') : 'not-array',
  )
  ok(
    '/audit 条目字段就是 recordAudit 写下的那些（at/actor/action/target/decision/gate + 可选 orphan）',
    Array.isArray(autoEntries) &&
      autoEntries.every((entry) =>
        typeof entry.at === 'string' &&
        entry.actor === 'butler' &&
        entry.action === 'session.create' &&
        typeof entry.target === 'string' &&
        (entry.decision === 'allowed' || entry.decision === 'denied') &&
        entry.gate === 'session-create',
      ) &&
      autoEntries[3]?.orphan === true &&
      autoEntries[0]?.orphan === undefined,
    JSON.stringify(autoEntries?.[0]),
  )
  ok(
    '/audit 不臆造字段：条目键集合不超过 recordAudit 的产出',
    Array.isArray(autoEntries) &&
      autoEntries.every((entry) => Object.keys(entry).every((key) =>
        ['at', 'actor', 'action', 'target', 'decision', 'gate', 'workOrderId', 'orphan'].includes(key),
      )),
    JSON.stringify(Object.keys(autoEntries?.[0] ?? {})),
  )
  ok('没有截断时 truncated 是 false', autoRes.json?.data?.truncated === false, String(autoRes.json?.data?.truncated))

  // limit 生效，且此时必须自报 truncated。
  const limitRes = makeRes()
  await auditRouteHandler(makeReq({ body: { limit: 2 } }), limitRes)
  ok(
    'limit 只回尾部两条 + truncated:true',
    limitRes.json?.data?.entries?.length === 2 &&
      limitRes.json.data.entries.map((entry) => entry.target).join(',') === 'sess-3,sess-4' &&
      limitRes.json?.data?.truncated === true,
    JSON.stringify(limitRes.json?.data?.entries?.map((entry) => entry.target)),
  )
  // limit 越界要夹住：0 ⇒ 1 条；999 ⇒ 1..200 的上限 200（此处只有 4 条，只能验「不报错且全给」）。
  const zeroRes = makeRes()
  await auditRouteHandler(makeReq({ body: { limit: 0 } }), zeroRes)
  ok('limit:0 被夹成 1 条（不是 0 条，也不是报错）', zeroRes.status === 200 && zeroRes.json?.data?.entries?.length === 1, `${zeroRes.status} ${zeroRes.json?.data?.entries?.length}`)

  const hugeRes = makeRes()
  await auditRouteHandler(makeReq({ body: { limit: 999 } }), hugeRes)
  ok('limit:999 不报错，条目不超过实际条数', hugeRes.status === 200 && hugeRes.json?.data?.entries?.length === 4, `${hugeRes.status} ${hugeRes.json?.data?.entries?.length}`)

  const nanRes = makeRes()
  await auditRouteHandler(makeReq({ body: { limit: 'x' } }), nanRes)
  ok('limit 不是数字时回落默认值（不 NaN、不空）', nanRes.status === 200 && nanRes.json?.data?.entries?.length === 4, `${nanRes.status} ${nanRes.json?.data?.entries?.length}`)

  // 坏行（JSONL 里可能出现的半行）跳过并计数，不能让整个端点炸掉。
  const shardName = readdirSync(auditDir).filter((name) => name.endsWith('.jsonl')).sort()[0]
  appendFileSync(join(auditDir, shardName), '{"at":"半行截断\n', 'utf8')
  const badRes = makeRes()
  await auditRouteHandler(makeReq({ body: {} }), badRes)
  ok(
    '坏行被跳过并计入 badLines（其余条目照常返回）',
    badRes.status === 200 &&
      badRes.json?.data?.entries?.length === 4 &&
      badRes.json?.data?.badLines === 1,
    `${badRes.status} entries=${badRes.json?.data?.entries?.length} badLines=${badRes.json?.data?.badLines}`,
  )

  // 超长分片：只读尾部 AUDIT_MAX_BYTES 字节，前面的不读；起点落在行中间时丢掉那半行，
  // 不能把一条记录截成两条、也不能记成坏行。
  const bigHome = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-big-'))
  const bigRoot = join(bigHome, 'butler', 'work_orders')
  const bigDir = join(bigHome, 'butler', 'audit')
  mkdirSync(bigDir, { recursive: true })
  const bigLines = []
  const filler = 'x'.repeat(400)
  for (let index = 0; index < 400; index += 1) {
    bigLines.push(JSON.stringify({ at: '2026-01-01T00:00:00.000Z', actor: 'butler', action: 'session.create', target: `big-${index}`, decision: 'allowed', gate: 'session-create', note: filler }))
  }
  writeFileSync(join(bigDir, '2026-01-01.jsonl'), bigLines.join('\n') + '\n', 'utf8')
  const bigRes = makeRes()
  await auditRoute({ runtime: { workOrderRoot: bigRoot } })(makeReq({ body: {} }), bigRes)
  const bigEntries = bigRes.json?.data?.entries
  ok(
    '超长分片只读尾部（truncated:true，条数远小于 400）',
    bigRes.status === 200 &&
      bigRes.json?.data?.truncated === true &&
      Array.isArray(bigEntries) &&
      bigEntries.length > 0 &&
      bigEntries.length <= AUDIT_TAIL_LIMIT,
    `${bigRes.status} entries=${bigEntries?.length} truncated=${bigRes.json?.data?.truncated}`,
  )
  ok(
    '尾部起点落在行中间时那半行被丢掉，不算坏行',
    bigRes.json?.data?.badLines === undefined,
    String(bigRes.json?.data?.badLines),
  )
  ok(
    '读回的是最后几条（target 是 big-399 结尾）',
    Array.isArray(bigEntries) && textTail(bigEntries) === 'big-399',
    Array.isArray(bigEntries) ? textTail(bigEntries) : 'not-array',
  )

  // t14：尾部起点**恰好压在行边界**时不能丢第一条。
  // t13 复审抓的 low finding：旧写法用 `start > 0` 当「读到了半行」的判据，只要不从文件头读就
  // 无条件 shift()。行宽整除时 start 正好落在行首，第一段是完整一行，shift 掉就白丢一条真记录。
  // 400 行 × 512 字节、总长 204800、start = 204800 - 65536 = 139264，139264 / 512 = 272 整除，
  // 几何上可读 128 条 —— 旧写法只给 127 条。
  {
    const exactHome = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-exact-'))
    const exactRoot = join(exactHome, 'butler', 'work_orders')
    const exactDir = join(exactHome, 'butler', 'audit')
    mkdirSync(exactDir, { recursive: true })
    const width = 512
    const count = 400
    const payload = buildFixedWidthShard(width, count)
    writeFileSync(join(exactDir, '2026-01-01.jsonl'), payload, 'utf8')
    const size = Buffer.byteLength(payload)
    const start = Math.max(0, size - AUDIT_MAX_BYTES)
    const exactRes = makeRes()
    await auditRoute({ runtime: { workOrderRoot: exactRoot } })(makeReq({ body: { limit: 200 } }), exactRes)
    const exactEntries = exactRes.json?.data?.entries ?? []
    const expected = Math.floor((size - start) / width)
    ok(
      '尾部起点整除行宽时不丢条数（start 压在行首，第一段是整行）',
      start % width === 0 &&
        exactEntries.length === expected &&
        exactEntries[exactEntries.length - 1]?.target === `t-${count - 1}` &&
        exactEntries[0]?.target === `t-${count - expected}`,
      `size=${size} start=${start} start%${width}=${start % width} entries=${exactEntries.length} 期望=${expected} 首条=${exactEntries[0]?.target}`,
    )
    ok(
      '整除情形也不产出假记录、不记坏行（t-n 连续无跳号）',
      exactRes.json?.data?.badLines === undefined &&
        exactEntries.every((entry, index) => entry.target === `t-${count - expected + index}`),
      `badLines=${exactRes.json?.data?.badLines} 序列=${exactEntries.slice(0, 3).map((e) => e.target).join(',')}…`,
    )
  }

  // 反过来：起点落在行**中间**时，那半行必须丢掉 —— 否则一条记录被截成两段，
  // 前一段是解析不出来的坏行（badLines 会变 1），假记录也混进来。500 字节行宽让它非整除。
  {
    const midHome = mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-mid-'))
    const midRoot = join(midHome, 'butler', 'work_orders')
    const midDir = join(midHome, 'butler', 'audit')
    mkdirSync(midDir, { recursive: true })
    const width = 500
    const count = 400
    const payload = buildFixedWidthShard(width, count)
    writeFileSync(join(midDir, '2026-01-01.jsonl'), payload, 'utf8')
    const size = Buffer.byteLength(payload)
    const start = Math.max(0, size - AUDIT_MAX_BYTES)
    const midRes = makeRes()
    await auditRoute({ runtime: { workOrderRoot: midRoot } })(makeReq({ body: { limit: 200 } }), midRes)
    const midEntries = midRes.json?.data?.entries ?? []
    // 半行里的整行数：起点后第一个换行之后才有完整行。
    const expected = Math.floor((size - start) / width)
    ok(
      '尾部起点落在行中间时丢掉那半行，条数正好是半行之后的整行数',
      start % width !== 0 &&
        midEntries.length === expected &&
        midEntries[midEntries.length - 1]?.target === `t-${count - 1}` &&
        midEntries[0]?.target === `t-${count - expected}`,
      `size=${size} start=${start} start%${width}=${start % width} entries=${midEntries.length} 期望=${expected} 首条=${midEntries[0]?.target}`,
    )
    ok(
      '行中间情形不产出被截断的假记录，也不记坏行',
      midRes.json?.data?.badLines === undefined &&
        midEntries.every((entry, index) => entry.target === `t-${count - expected + index}`),
      `badLines=${midRes.json?.data?.badLines} 首条=${JSON.stringify(midEntries[0])?.slice(0, 80)}`,
    )
  }

  // 纯内存模式：workOrderRoot 为空串 ⇒ 不读盘，也不报错。
  const memoryRes = makeRes()
  await auditRoute({ runtime: { workOrderRoot: '' } })(makeReq({ body: {} }), memoryRes)
  ok(
    '纯内存模式（workOrderRoot 空串）返回 ok:true + 明确 reason',
    memoryRes.status === 200 &&
      memoryRes.json?.data?.entries?.length === 0 &&
      typeof memoryRes.json?.data?.reason === 'string' &&
      memoryRes.json.data.reason.includes('纯内存'),
    `${memoryRes.status} ${memoryRes.text.slice(0, 120)}`,
  )

  // 信封与三个数据端点一致：顶层 ok + data.ok（这里 data 不带头，与 /board 同形）。
  ok('/audit 的信封是顶层 ok:true + data 对象', autoRes.json?.ok === true && autoRes.json?.data !== null && typeof autoRes.json?.data === 'object', autoRes.text.slice(0, 80))

  // ── 五、信封：顶层 ok 与 data.ok 两层不压平 ───────────────────────────
  const sourcePayload = {
    ok: true,
    workOrders: [{ id: 'wo-1', humanStatus: '待你审' }],
    attentionBudget: { interrupt: null, queued: 0, digest: '' },
    degradedListing: null,
  }
  const boardSpy = countingService(sourcePayload)
  const okRoutes = createBridgeRoutes({ runtime: makeRuntime(boardSpy.service), channel: createEventChannel() })
  const okRes = makeRes()
  await handlerOf(okRoutes, BRIDGE_PATHS.board)(makeReq({ body: { includeArchived: true } }), okRes)
  ok(
    '/board 成功时顶层 ok 为 true',
    okRes.status === 200 && okRes.json?.ok === true,
    `${okRes.status} ${okRes.text}`,
  )
  ok(
    '/board 的 data.ok 原样保留（两层不压平）',
    okRes.json?.data?.ok === true && okRes.json?.data?.workOrders?.length === 1,
    JSON.stringify(okRes.json?.data),
  )
  ok('/board 的响应头声明 JSON 且 no-referrer', (
    okRes.headers?.['content-type'] === 'application/json; charset=utf-8' &&
      okRes.headers?.['referrer-policy'] === 'no-referrer'
  ), JSON.stringify(okRes.headers))

  const noServiceRoutes = createBridgeRoutes({ runtime: makeRuntime(undefined), channel: createEventChannel() })
  const noServiceRes = makeRes()
  await handlerOf(noServiceRoutes, BRIDGE_PATHS.board)(makeReq({ body: {} }), noServiceRes)
  ok(
    '/board 缺 service 时是 500 bridge-failed',
    noServiceRes.status === 500 && noServiceRes.json?.code === 'bridge-failed',
    `${noServiceRes.status} ${noServiceRes.text}`,
  )

  const dashboardRoutes = createBridgeRoutes({ runtime: makeRuntime(undefined), channel: createEventChannel() })
  const dashRes = makeRes()
  await handlerOf(dashboardRoutes, BRIDGE_PATHS.dashboard)(makeReq({ body: {} }), dashRes)
  ok(
    '/dashboard 成功时顶层 ok 为 true 且带 snapshot',
    dashRes.status === 200 && dashRes.json?.ok === true && typeof dashRes.json?.data === 'object',
    `${dashRes.status} ${dashRes.text.slice(0, 120)}`,
  )
  ok(
    '/dashboard 的 snapshot 形状是八指标 + schemaVersion 1',
    dashRes.json?.data?.schemaVersion === 1 &&
      Array.isArray(dashRes.json?.data?.metrics) &&
      dashRes.json.data.metrics.length === 8,
    `schemaVersion=${dashRes.json?.data?.schemaVersion} metrics=${dashRes.json?.data?.metrics?.length}`,
  )

  const dashArgsRes = makeRes()
  await handlerOf(dashboardRoutes, BRIDGE_PATHS.dashboard)(makeReq({ body: { home: '/tmp' } }), dashArgsRes)
  ok(
    '/dashboard 带任何参数都 400（不静默忽略）',
    dashArgsRes.status === 400 && /不接受请求参数/.test(dashArgsRes.json?.message ?? ''),
    `${dashArgsRes.status} ${dashArgsRes.text}`,
  )

  // 契约 §1.3 的「（或省略）」在 /dashboard 这一端要真的成立：客户端最常见的写法就是
  // `fetch(url, { method:'POST' })`，一个字节都不发。t11 之前这里落 400。
  const dashOmittedRes = makeRes()
  await handlerOf(dashboardRoutes, BRIDGE_PATHS.dashboard)(makeReq({ body: undefined }), dashOmittedRes)
  ok(
    '/dashboard 省略 body 时 200，且 data 是完整快照（八指标 + schemaVersion 1）',
    dashOmittedRes.status === 200 &&
      dashOmittedRes.json?.ok === true &&
      dashOmittedRes.json?.data?.schemaVersion === 1 &&
      Array.isArray(dashOmittedRes.json?.data?.metrics) &&
      dashOmittedRes.json.data.metrics.length === 8,
    `${dashOmittedRes.status} schemaVersion=${dashOmittedRes.json?.data?.schemaVersion} metrics=${dashOmittedRes.json?.data?.metrics?.length}`,
  )

  const dashEmptyStringRes = makeRes()
  await handlerOf(dashboardRoutes, BRIDGE_PATHS.dashboard)(makeReq({ body: '' }), dashEmptyStringRes)
  ok(
    "/dashboard body 是空串 '' 时同样 200 + 完整快照",
    dashEmptyStringRes.status === 200 &&
      dashEmptyStringRes.json?.ok === true &&
      dashEmptyStringRes.json?.data?.metrics?.length === 8,
    `${dashEmptyStringRes.status} ${dashEmptyStringRes.text.slice(0, 120)}`,
  )

  // 反过来：空 body 放行了，但「非对象的合法 JSON」一个都不能跟着混进来。
  for (const [label, raw] of [['null', 'null'], ['[]', '[]'], ['"x"', '"x"']]) {
    const notObjectRes = makeRes()
    await handlerOf(dashboardRoutes, BRIDGE_PATHS.dashboard)(makeReq({ body: raw }), notObjectRes)
    ok(
      `/dashboard body 是 ${label} 时仍 400 body must be a JSON object`,
      notObjectRes.status === 400 && notObjectRes.json?.message === 'body must be a JSON object',
      `${notObjectRes.status} ${notObjectRes.text}`,
    )
  }

  const policyRes = makeRes()
  await handlerOf(dashboardRoutes, BRIDGE_PATHS.policy)(makeReq({ body: {} }), policyRes)
  ok(
    '/policy 成功时 data 有 inputs / decision / rules / available 四键',
    policyRes.status === 200 &&
      policyRes.json?.ok === true &&
      ['inputs', 'decision', 'rules', 'available'].every((key) => policyRes.json?.data?.[key] !== undefined),
    Object.keys(policyRes.json?.data ?? {}).join(','),
  )
  ok(
    '/policy 没宿主时 available 给空列表 + 结构化 unavailable（不编渠道、不编档位）',
    Array.isArray(policyRes.json?.data?.available?.providers) &&
      policyRes.json.data.available.providers.length === 0 &&
      policyRes.json?.data?.available?.unavailable?.code !== undefined,
    JSON.stringify(policyRes.json?.data?.available),
  )
  ok(
    '/policy 的 decision 仍是 chooseModel 的原样出口（三键未动）',
    JSON.stringify(Object.keys(policyRes.json?.data?.decision ?? {}).sort()) ===
      JSON.stringify(['ceilingUsd', 'effort', 'model', 'preset', 'provider', 'requiresConfirmation', 'rule']),
    Object.keys(policyRes.json?.data?.decision ?? {}).join(','),
  )
  ok(
    '/policy 的 rules 是 P1–P8 八行',
    Array.isArray(policyRes.json?.data?.rules) && policyRes.json.data.rules.length === 8,
    String(policyRes.json?.data?.rules?.length),
  )
  ok(
    '/policy 不回填 costRemainingUsd（不给就是不可得，不填 0）',
    policyRes.json?.data?.inputs?.costRemainingUsd === undefined,
    JSON.stringify(policyRes.json?.data?.inputs),
  )
  ok(
    '/policy 缺省 reviewCount / failureCount 都是 0（照 policy.js 的缺省）',
    policyRes.json?.data?.inputs?.reviewCount === 0 && policyRes.json?.data?.inputs?.failureCount === 0,
    JSON.stringify(policyRes.json?.data?.inputs),
  )
  ok(
    'normalizePolicyInputs 的 size 由 writeScope 推导',
    normalizePolicyInputs({ writeScope: ['src/a.js'] }).size === '小' &&
      normalizePolicyInputs({ size: '中', writeScope: [] }).size === '中',
    JSON.stringify(normalizePolicyInputs({ writeScope: ['src/a.js'] })),
  )

  // ── 五、五个数据端点都声明 JSON 且 no-referrer ─────────────────────────
  //
  // t18 复审指出：仓库里原先只有 /board 一条响应头断言，其余三个端点、以及 guard 拦下
  // 时的 403 响应都没人看着。`referrer-policy: no-referrer` 是契约 §1 的硬要求（桥不该
  // 把宿主地址泄给外链），删掉它现有测试不会红 —— 这一节补上。

  const headerService = countingService({
    ok: true,
    workOrders: [],
    attentionBudget: { interrupt: null, queued: 0, digest: '' },
    degradedListing: null,
  })
  const headerRoutes = createBridgeRoutes({
    runtime: makeRuntime(headerService.service),
    channel: createEventChannel(),
  })

  const headerCases = [
    ['/board', BRIDGE_PATHS.board],
    ['/dashboard', BRIDGE_PATHS.dashboard],
    ['/policy', BRIDGE_PATHS.policy],
    ['/audit', BRIDGE_PATHS.audit],
    ['/rate', BRIDGE_PATHS.rate],
  ]
  for (const [label, path] of headerCases) {
    const res = makeRes()
    await handlerOf(headerRoutes, path)(makeReq({ body: {} }), res)
    ok(
      `${label} 成功时 content-type 是 application/json; charset=utf-8`,
      res.status === 200 && res.headers?.['content-type'] === 'application/json; charset=utf-8',
      `${res.status} ${JSON.stringify(res.headers?.['content-type'])}`,
    )
    ok(
      `${label} 的响应头带 referrer-policy: no-referrer`,
      res.headers?.['referrer-policy'] === 'no-referrer',
      JSON.stringify(res.headers ?? {}),
    )
  }

  const guardHeaderRes = makeRes()
  await handlerOf(headerRoutes, BRIDGE_PATHS.board)(
    makeReq({ headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' }, body: {} }),
    guardHeaderRes,
  )
  ok(
    '被 403 拦下时响应头同样是 JSON + no-referrer',
    guardHeaderRes.status === 403 &&
      guardHeaderRes.headers?.['content-type'] === 'application/json; charset=utf-8' &&
      guardHeaderRes.headers?.['referrer-policy'] === 'no-referrer',
    `${guardHeaderRes.status} ${JSON.stringify(guardHeaderRes.headers ?? {})}`,
  )

  // ── 六、HEAD /events：只回头，不进连接集合 ────────────────────────────
  //
  // 反向演示的口子就在这里：把 `connections.add(res)` 挪到 HEAD 分支前面照样能「不抛错」，
  // 但每个 HEAD 探测会常驻一个死连接，size 只增不减。所以这里断言的是**计数**，不是没报错。

  const headChannel = createEventChannel({ log: { warn() {} } })
  const headHandler = handlerOf(createBridgeRoutes({ runtime, channel: headChannel }), BRIDGE_PATHS.events)

  const headOnlyRes = makeRes()
  headHandler(makeReq({ method: 'HEAD' }), headOnlyRes)
  ok('HEAD /events 状态码 200', headOnlyRes.status === 200, String(headOnlyRes.status))
  ok(
    'HEAD /events 带齐三个 SSE 头',
    headOnlyRes.headers?.['content-type'] === 'text/event-stream' &&
      headOnlyRes.headers?.['cache-control'] === 'no-cache' &&
      headOnlyRes.headers?.['connection'] === 'keep-alive',
    JSON.stringify(headOnlyRes.headers ?? {}),
  )
  ok('HEAD /events 首帧同样写 ": connected\\n\\n"', headOnlyRes.text === ': connected\n\n', JSON.stringify(headOnlyRes.text))
  ok('HEAD 之后连接集合为空（size 为 0）', headChannel.size() === 0, `size=${headChannel.size()}`)
  ok(
    'HEAD 的响应已收尾、没有保持长连接',
    headOnlyRes.ended === true && headOnlyRes.destroyed === false,
    `ended=${headOnlyRes.ended} destroyed=${headOnlyRes.destroyed}`,
  )
  ok('HEAD 之后 emit 没有连接可写，返回 0', headChannel.emit(changedFrame({ card: 'board' })) === 0)

  const getAfterHeadRes = makeRes()
  headHandler(makeReq({ method: 'GET' }), getAfterHeadRes)
  ok('HEAD 之后一次 GET 把 size 变成 1', headChannel.size() === 1, `size=${headChannel.size()}`)
  ok(
    'GET 这条断开后 size 归 0',
    (() => {
      getAfterHeadRes.destroy()
      return headChannel.size() === 0
    })(),
    `size=${headChannel.size()}`,
  )

  // ── 七、帧的键集合恒 ⊆ {type, card, at, reason}（dashboard 才可能有 fingerprint）──
  //
  // 断言用的是**真写进响应的字节**：emitChanged 走中转站、channel.emit 走通道，
  // 两条路各写一帧，再从响应文本里解析回来 —— 不是手搓对象比对自己。

  const frameChannel = createEventChannel({ log: { warn() {} } })
  const frameHandler = handlerOf(createBridgeRoutes({ runtime, channel: frameChannel }), BRIDGE_PATHS.events)
  const frameRes = makeRes()
  frameHandler(makeReq({ method: 'GET' }), frameRes)

  const detachFrames = attachChangedChannel(frameChannel)
  const wroteBoard = emitChanged('board', 'suite:t21-board')
  const wroteAudit = emitChanged('audit', 'suite:t21-audit')
  const wrotePolicy = emitChanged('policy', 'suite:t21-policy')
  const wroteDashboard = frameChannel.emit(
    changedFrame({ card: 'dashboard', reason: 'suite:t21-dashboard', fingerprint: 'fp-1' }),
  )
  detachFrames()

  const frames = framesOf(frameRes)
  const keySet = (frame) => Object.keys(frame ?? {}).sort()
  const FRAME_KEYS = ['at', 'card', 'reason', 'type']

  ok(
    'emitChanged 走真通道写出 board / audit 两帧，channel.emit 再写一帧',
    wroteBoard === true && wroteAudit === true && wroteDashboard === 1 && frames.length === 3,
    `board=${wroteBoard} audit=${wroteAudit} dashboard=${wroteDashboard} frames=${frames.length}`,
  )
  ok(
    'board 帧的键恰为 at/card/reason/type',
    JSON.stringify(keySet(frames[0])) === JSON.stringify(FRAME_KEYS),
    JSON.stringify(keySet(frames[0])),
  )
  ok(
    'audit 帧的键恰为 at/card/reason/type',
    JSON.stringify(keySet(frames[1])) === JSON.stringify(FRAME_KEYS),
    JSON.stringify(keySet(frames[1])),
  )
  ok(
    'dashboard 帧可以多一个 fingerprint，但键不超出四个基础键 + fingerprint',
    frames[2]?.card === 'dashboard' &&
      frames[2]?.fingerprint === 'fp-1' &&
      JSON.stringify(keySet(frames[2])) === JSON.stringify([...FRAME_KEYS, 'fingerprint'].sort()),
    JSON.stringify(keySet(frames[2])),
  )
  ok(
    '非 dashboard 帧不带 fingerprint（board / audit 都没有）',
    frames[0]?.fingerprint === undefined && frames[1]?.fingerprint === undefined,
    `${JSON.stringify(frames[0]?.fingerprint)} ${JSON.stringify(frames[1]?.fingerprint)}`,
  )
  ok(
    '所有帧的键都在 {type,card,at,reason,fingerprint} 内，没有夹带数据',
    frames.length === 3 &&
      frames.every((frame) =>
        keySet(frame).every((key) => ['type', 'card', 'at', 'reason', 'fingerprint'].includes(key)),
      ),
    JSON.stringify(frames.map((frame) => keySet(frame))),
  )
  ok(
    'emitChanged 拒绝 board / audit 之外的卡（policy 不写出帧）',
    wrotePolicy === false && frames.length === 3,
    `policy=${wrotePolicy} frames=${frames.length}`,
  )

  // ── 八、/rate 与 /policy 的 available：真值从宿主来，不编 ─────────────
  //
  // 这一节盯三件事：订阅是**懒**的（第一次被问才订）、只认 `assistant/message` 的
  // 有限正 `outputTokens`、90 秒窗口外的样本直接丢。`available` 那边盯的是
  // 「宿主没说有档位就返回空数组」和「一家渠道挂掉不拖垮整批」。

  const rateHost = {
    effect: (fn) => fn(),
    on(name, fn) {
      rateHost.listeners.push({ name, fn })
      return () => {
        const index = rateHost.listeners.findIndex((entry) => entry.fn === fn)
        if (index >= 0) rateHost.listeners.splice(index, 1)
      }
    },
    listeners: [],
    emit(name, payload) {
      for (const entry of rateHost.listeners.filter((item) => item.name === name)) entry.fn(payload)
    },
  }

  const tracker = createRateTracker({ host: rateHost })
  const rateRoutes = createBridgeRoutes({
    runtime: makeRuntime(undefined),
    channel: createEventChannel(),
    rateTracker: tracker,
  })

  ok('采样器在装配时一个监听都不挂（懒订阅）', rateHost.listeners.length === 0, String(rateHost.listeners.length))

  const rateEmptyRes = makeRes()
  await handlerOf(rateRoutes, BRIDGE_PATHS.rate)(makeReq({ body: {} }), rateEmptyRes)
  ok(
    '/rate 空窗口也照常 200：runs 是空数组、windowMs 是 90000',
    rateEmptyRes.status === 200 &&
      rateEmptyRes.json?.ok === true &&
      Array.isArray(rateEmptyRes.json?.data?.runs) &&
      rateEmptyRes.json.data.runs.length === 0 &&
      rateEmptyRes.json?.data?.windowMs === RATE_WINDOW_MS,
    `${rateEmptyRes.status} ${rateEmptyRes.text}`,
  )
  ok(
    // 原来这里是「只订一条」。加了运行态订阅之后是两条，但意图没变：
    // 装配期不许挂监听，第一次被问才订，且订的必须是白名单里那几个 ——
    // 断言从「数量恰为 1」改成「集合恰为这两条」，防的还是同一件事：
    // 不许偷偷多挂第三个监听。
    '第一次被问之后才订上 session/event 与 agent/status，且不多订第三条',
    rateHost.listeners.length === 2
      && rateHost.listeners.map((entry) => entry.name).sort().join(',') === 'agent/status,session/event',
    rateHost.listeners.map((entry) => entry.name).join(','),
  )

  const assistantPayload = (sessionId, tokens, at) => ({
    session: { id: sessionId },
    time: new Date(at).toISOString(),
    event: { type: 'assistant/message', data: { usage: { outputTokens: tokens } } },
  })
  const atNow = Date.now()
  rateHost.emit('session/event', assistantPayload('run-abcdef123', 120, atNow - 3000))
  // 同一批里的坏样本：类型不对、0、负数、非数字 —— 一条都不许进窗口。
  rateHost.emit('session/event', { session: { id: 'run-abcdef123' }, time: new Date(atNow).toISOString(), event: { type: 'user/message', data: { usage: { outputTokens: 999 } } } })
  rateHost.emit('session/event', assistantPayload('run-abcdef123', 0, atNow - 2000))
  rateHost.emit('session/event', assistantPayload('run-abcdef123', -5, atNow - 1000))
  rateHost.emit('session/event', { session: { id: 'run-abcdef123' }, event: { type: 'assistant/message', data: { usage: { outputTokens: '999' } } } })
  rateHost.emit('session/event', assistantPayload('run-abcdef123', 120, atNow - 1000))
  // 单一 run 只有一个样本，且样本在 90 秒窗口外 —— 两种情况都不该出现在 runs 里。
  rateHost.emit('session/event', assistantPayload('run-single', 500, atNow - 500))
  rateHost.emit('session/event', assistantPayload('run-stale01', 900, atNow - 200000))
  rateHost.emit('session/event', assistantPayload('run-stale01', 900, atNow - 190000))

  const rateRes = makeRes()
  await handlerOf(rateRoutes, BRIDGE_PATHS.rate)(makeReq({ body: {} }), rateRes)
  const rateRuns = rateRes.json?.data?.runs ?? []
  ok(
    '/rate 只留下窗口内样本 ≥ 2 的那个 run（单样本与超窗都丢）',
    rateRuns.length === 1 && rateRuns[0]?.runId === 'run-abcdef123',
    JSON.stringify(rateRuns.map((run) => run.runId)),
  )
  ok(
    '/rate 的列是 {label, tokensPerMinute, samples}，label 取 runId 前六位',
    rateRuns[0]?.columns?.length === 1 &&
      rateRuns[0].columns[0].label === '任务 run-ab' &&
      rateRuns[0].columns[0].samples === 2 &&
      rateRuns[0].columns[0].tokensPerMinute === Math.round((240 / (RATE_WINDOW_MS / 60000)) * 10) / 10,
    JSON.stringify(rateRuns[0]?.columns),
  )
  ok(
    '/rate 拿不到工单号时给 null，不按 runId 编一个',
    rateRuns[0]?.workOrderId === null,
    JSON.stringify(rateRuns[0]?.workOrderId),
  )
  tracker.dispose()
  ok('采样器 dispose 之后监听摘干净', rateHost.listeners.length === 0, String(rateHost.listeners.length))

  const llmHost = {}
  const llmModels = Array.from({ length: 14 }, (unused, index) => ({ id: `m${index + 1}`, name: `模型${index + 1}` }))
  llmHost.llm = {
    listProviders: () => [{ id: 'lane-a', name: '渠道甲' }, { id: 'lane-b', name: '渠道乙' }],
    async listModels(id) {
      if (id === 'lane-b') throw new Error('渠道乙挂了')
      return llmModels
    },
    async resolveModel(provider, model) {
      // 奇数号给 on/off 两档，偶数号不给档位 —— 空档位必须原样返回空数组。
      const reasoning = Number(model.slice(1)) % 2 === 1
        ? { efforts: [{ id: 'on', name: '开' }, { id: 'off', name: '关' }], defaultEffort: 'on' }
        : { efforts: [] }
      return { provider, id: model, name: `解析:${model}`, reasoning }
    },
  }

  const availableRes = makeRes()
  await policyRoute({ runtime: { host: llmHost } })(makeReq({ body: {} }), availableRes)
  const available = availableRes.json?.data?.available
  ok(
    '/policy 的 available 带两家渠道，每家有 id / name / models / truncated',
    available?.providers?.length === 2 &&
      available.providers.every((provider) => typeof provider.id === 'string' && typeof provider.name === 'string' && Array.isArray(provider.models) && typeof provider.truncated === 'boolean'),
    JSON.stringify(available?.providers?.map((provider) => [provider.id, provider.models.length, provider.truncated])),
  )
  ok(
    '/policy 的 available 每家最多 12 个模型，多的标 truncated',
    available?.providers?.[0]?.models?.length === CHANNEL_MODEL_LIMIT && available.providers[0].truncated === true,
    JSON.stringify([available?.providers?.[0]?.models?.length, available?.providers?.[0]?.truncated]),
  )
  ok(
    '/policy 的 available 有档位就照抄 id / name 与默认档，没档位就是空数组 + undefined',
    JSON.stringify(available?.providers?.[0]?.models?.[0]) === JSON.stringify({ id: 'm1', name: '解析:m1', efforts: [{ id: 'on', name: '开' }, { id: 'off', name: '关' }], defaultEffort: 'on' }) &&
      JSON.stringify(available?.providers?.[0]?.models?.[1]?.efforts) === '[]' &&
      available.providers[0].models[1].defaultEffort === undefined,
    JSON.stringify(available?.providers?.[0]?.models?.slice(0, 2)),
  )
  ok(
    '/policy 的单家渠道挂掉只记一条 warning，其余渠道照常返回',
    available?.providers?.[1]?.models?.length === 0 &&
      available.providers[1].truncated === false &&
      available?.warnings?.length === 1 &&
      available.warnings[0].includes('lane-b'),
    JSON.stringify(available?.warnings),
  )

  // ── /settings：桥里唯一会写盘的端点 ──────────────────────────────────
  // 真形状是 `<$DSH_HOME>/butler/work_orders`，settings.json 与它同级 —— 用一个
  // 单层的临时目录会算出 `<tmp>/settings.json`，那是另一回事。
  const settingsRoot = join(mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-set-')), 'butler', 'work_orders')
  mkdirSync(settingsRoot, { recursive: true })
  const settingsRuntime = { service: undefined, home, workOrderRoot: settingsRoot }

  const readInitial = makeRes()
  await settingsRoute({ runtime: settingsRuntime })(makeReq({ body: {} }), readInitial)
  ok(
    '/settings 只读时不写盘，三个键都是空串（继承宿主，不猜默认模型）',
    readInitial.status === 200 &&
      readInitial.json?.data?.ok === true &&
      JSON.stringify(readInitial.json?.data?.settings?.defaultModel) === JSON.stringify({ provider: '', model: '', reasoningEffort: '' }) &&
      readInitial.json?.data?.existed === false,
    JSON.stringify(readInitial.json?.data),
  )
  ok(
    '/settings 只读时不产生 settings.json',
    !existsSync(join(dirname(settingsRoot), 'settings.json')),
    join(dirname(settingsRoot), 'settings.json'),
  )

  const settingsWritten = makeRes()
  await settingsRoute({ runtime: settingsRuntime })(
    makeReq({ body: { defaultModel: { provider: 'buddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } }),
    settingsWritten,
  )
  ok(
    '/settings 带 defaultModel 时写盘并回 saved:true + 落盘路径',
    settingsWritten.status === 200 &&
      settingsWritten.json?.data?.saved === true &&
      settingsWritten.json?.data?.path === join(dirname(settingsRoot), 'settings.json') &&
      settingsWritten.json?.data?.settings?.defaultModel?.provider === 'buddy',
    JSON.stringify(settingsWritten.json?.data),
  )
  ok(
    '/settings 写完真的落在 work_orders 同级的 settings.json',
    existsSync(join(dirname(settingsRoot), 'settings.json')),
    join(dirname(settingsRoot), 'settings.json'),
  )

  const reread = makeRes()
  await settingsRoute({ runtime: settingsRuntime })(makeReq({ body: {} }), reread)
  ok(
    '/settings 再读回来是刚存的那份，existed 变 true',
    reread.json?.data?.existed === true &&
      JSON.stringify(reread.json?.data?.settings?.defaultModel) ===
        JSON.stringify({ provider: 'buddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }),
    JSON.stringify(reread.json?.data?.settings),
  )

  const cleared = makeRes()
  await settingsRoute({ runtime: settingsRuntime })(
    makeReq({ body: { defaultModel: { provider: '', model: '', reasoningEffort: '' } } }),
    cleared,
  )
  ok(
    '/settings 传三个空串就是清掉（回到继承宿主），不是"没设置"和"设成空"两种状态',
    cleared.json?.data?.saved === true &&
      JSON.stringify(cleared.json?.data?.settings?.defaultModel) ===
        JSON.stringify({ provider: '', model: '', reasoningEffort: '' }),
    JSON.stringify(cleared.json?.data?.settings),
  )

  const noRoot = makeRes()
  await settingsRoute({ runtime: { workOrderRoot: '' } })(makeReq({ body: {} }), noRoot)
  const noRootWrite = makeRes()
  await settingsRoute({ runtime: { workOrderRoot: '' } })(
    makeReq({ body: { defaultModel: { provider: 'p', model: 'm' } } }),
    noRootWrite,
  )
  ok(
    '/settings 没有落盘根时写失败回 500，不假装存下来了',
    noRootWrite.status === 500 && noRootWrite.json?.ok === false,
    `${noRootWrite.status} ${noRootWrite.text.slice(0, 120)}`,
  )
  ok('/settings 没有落盘根时读也不炸，回结构化不可用', noRoot.status === 200 && noRoot.json?.data?.ok === false, noRoot.text.slice(0, 120))

  // ── /presets：封板键那个下拉的数据源 ───────────────────────────────────────
  // 宿主没给 agentPresets 时**不能编一个默认预设**：空数组 + unavailable，让客户端去决定
  // 「整块不显示」。这条能挡住「客户端 404 之后静默回落成空数组」那种看不出坏了的失败。
  const noPresets = makeRes()
  await presetsRoute({ runtime: { host: {} } })(makeReq({ body: {} }), noPresets)
  ok(
    '/presets 宿主没有 agentPresets 时回空数组 + unavailable，不编默认预设',
    noPresets.status === 200 &&
      noPresets.json?.data?.presets?.length === 0 &&
      typeof noPresets.json?.data?.unavailable?.message === 'string',
    noPresets.text.slice(0, 140),
  )

  const presetHost = {
    agentPresets: {
      async list() {
        return [
          { id: 'standard', name: '标准', order: 1 },
          { id: 'broken-one', broken: '激活失败：缺插件' },
          { id: '   ' },
          { name: '没有 id 的行' },
        ]
      },
    },
  }
  const listed = makeRes()
  await presetsRoute({ runtime: { host: presetHost } })(makeReq({ body: {} }), listed)
  const rows = listed.json?.data?.presets ?? []
  ok(
    '/presets 转述宿主清单，丢掉没有 id 的行',
    listed.status === 200 && rows.length === 2 && rows[0].id === 'standard' && rows[1].id === 'broken-one',
    JSON.stringify(rows),
  )
  ok('/presets 有 name / order 就带、没有就不带', rows[0].name === '标准' && rows[0].order === 1 && !('name' in rows[1]), JSON.stringify(rows[0]))
  ok('/presets broken 如实带出来（不假装那个预设能用）', rows[1].broken === '激活失败：缺插件', JSON.stringify(rows[1]))

  const presetBoom = makeRes()
  await presetsRoute({
    runtime: { host: { agentPresets: { async list() { throw new Error('roster 读不出来') } } } },
  })(makeReq({ body: {} }), presetBoom)
  ok(
    '/presets 宿主 list 抛错时回 500 并带上原因，不静默成空清单',
    presetBoom.status === 500 && String(presetBoom.json?.message ?? '').includes('roster 读不出来'),
    presetBoom.text.slice(0, 140),
  )

  // ── /settings 的 butlerSessionId 写入口（t13） ─────────────────────────────
  // 回流落点原来只有读没有写：t6 会把子会话终态结果投给这个会话，可没人能把它写进来。
  // 这里用一棵干净的临时根，逐条钉住「单写 / 一起写 / 空串算给了 / 没给是纯读 / 非法不落盘」。
  const t13Root = join(mkdtempSync(join(tmpdir(), 'dsh-butler-bridge-bsid-')), 'butler', 'work_orders')
  mkdirSync(t13Root, { recursive: true })
  const t13Runtime = { service: undefined, home, workOrderRoot: t13Root }
  const t13File = join(dirname(t13Root), 'settings.json')

  const t13Read = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: {} }), t13Read)
  ok(
    't13 纯读时回 existed / 不带 saved，且 butlerSessionId 是空串',
    t13Read.status === 200 &&
      t13Read.json?.data?.ok === true &&
      !('saved' in (t13Read.json?.data ?? {})) &&
      t13Read.json?.data?.settings?.butlerSessionId === '' &&
      t13Read.json?.data?.existed === false,
    t13Read.text.slice(0, 200),
  )
  ok('t13 纯读不产生 settings.json', !existsSync(t13File), t13File)

  const t13Session = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: 'sess-abc' } }), t13Session)
  ok(
    't13 只给 butlerSessionId 时写盘并回 saved:true，settings 里读得到',
    t13Session.status === 200 &&
      t13Session.json?.data?.saved === true &&
      t13Session.json?.data?.settings?.butlerSessionId === 'sess-abc' &&
      t13Session.json?.data?.path === t13File,
    t13Session.text.slice(0, 240),
  )
  ok('t13 只给 butlerSessionId 也真的落了盘', existsSync(t13File), t13File)

  const t13Both = makeRes()
  await settingsRoute({ runtime: t13Runtime })(
    makeReq({ body: { defaultModel: { provider: 'buddy', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }, butlerSessionId: 'sess-both' } }),
    t13Both,
  )
  ok(
    't13 defaultModel 与 butlerSessionId 可以一起给，两个都写进去',
    t13Both.status === 200 &&
      t13Both.json?.data?.saved === true &&
      t13Both.json?.data?.settings?.defaultModel?.provider === 'buddy' &&
      t13Both.json?.data?.settings?.butlerSessionId === 'sess-both',
    t13Both.text.slice(0, 240),
  )

  const t13Merge = makeRes()
  await settingsRoute({ runtime: t13Runtime })(
    makeReq({ body: { defaultModel: { provider: 'other', model: 'm2', reasoningEffort: 'low' } } }),
    t13Merge,
  )
  ok(
    't13 只给 defaultModel 时是合并，butlerSessionId 不被清掉',
    t13Merge.status === 200 &&
      t13Merge.json?.data?.settings?.defaultModel?.provider === 'other' &&
      t13Merge.json?.data?.settings?.butlerSessionId === 'sess-both',
    t13Merge.text.slice(0, 240),
  )

  const t13Empty = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: '' } }), t13Empty)
  const t13EmptyDisk = JSON.parse(readFileSync(t13File, 'utf8'))
  ok(
    't13 空串算给了：清掉回流落点并落盘，不是当成没给',
    t13Empty.status === 200 &&
      t13Empty.json?.data?.saved === true &&
      t13Empty.json?.data?.settings?.butlerSessionId === '' &&
      t13EmptyDisk.butlerSessionId === '',
    t13Empty.text.slice(0, 200),
  )

  const t13Trim = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: '   sess-trim   ' } }), t13Trim)
  ok(
    't13 字符串先 trim 再存',
    t13Trim.json?.data?.settings?.butlerSessionId === 'sess-trim',
    t13Trim.text.slice(0, 160),
  )

  const t13Ignored = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: 42 } }), t13Ignored)
  ok(
    't13 非字符串按没给处理：不写、不报错，回纯读',
    t13Ignored.status === 200 &&
      !('saved' in (t13Ignored.json?.data ?? {})) &&
      t13Ignored.json?.data?.settings?.butlerSessionId === 'sess-trim',
    t13Ignored.text.slice(0, 200),
  )

  const t13TooLong = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: 'x'.repeat(BUTLER_SESSION_ID_MAX + 1) } }), t13TooLong)
  const t13LongDisk = JSON.parse(readFileSync(t13File, 'utf8'))
  ok(
    't13 超长按非法拒掉：回 400 + 可读原因，不静默截断、不落盘',
    t13TooLong.status === 400 &&
      t13TooLong.json?.ok === false &&
      String(t13TooLong.json?.message ?? '').includes(String(BUTLER_SESSION_ID_MAX)) &&
      t13LongDisk.butlerSessionId === 'sess-trim',
    t13TooLong.text.slice(0, 220),
  )

  const t13Max = makeRes()
  await settingsRoute({ runtime: t13Runtime })(makeReq({ body: { butlerSessionId: 'y'.repeat(BUTLER_SESSION_ID_MAX) } }), t13Max)
  ok(
    't13 正好 200 字符是合法上限，照写',
    t13Max.status === 200 && t13Max.json?.data?.settings?.butlerSessionId?.length === BUTLER_SESSION_ID_MAX,
    t13Max.text.slice(0, 160),
  )

  const t13NoRoot = makeRes()
  await settingsRoute({ runtime: { workOrderRoot: '' } })(makeReq({ body: { butlerSessionId: 'abc' } }), t13NoRoot)
  ok(
    't13 没有落盘根时写 butlerSessionId 也如实回 500',
    t13NoRoot.status === 500 && t13NoRoot.json?.ok === false,
    t13NoRoot.text.slice(0, 160),
  )

  ok(
    't13 写键仍然不新开路由：路由表十条（八条读端点 + 语音两条），/settings 还是一条',
    createBridgeRoutes({ runtime, channel: createEventChannel() }).length === 10,
    String(createBridgeRoutes({ runtime, channel: createEventChannel() }).length),
  )

  // —— t27 客户端自证信标（/beacon）：只追加，上面一条断言都没改 ——

  ok('t27 /beacon 路径逐字', BRIDGE_PATHS.beacon === '/api/dsh-butler/beacon', BRIDGE_PATHS.beacon)

  ok(
    't27 /beacon 不进 createBridgeRoutes：那张表仍然是十条',
    createBridgeRoutes({ runtime, channel: createEventChannel() }).length === 10,
    String(createBridgeRoutes({ runtime, channel: createEventChannel() }).length),
  )

  const beaconHome = mkdtempSync(join(tmpdir(), 'dsh-butler-beacon-'))
  const beaconRoot = join(beaconHome, 'butler', 'work_orders')
  const beaconDir = diagRoot(beaconRoot)
  const beaconPath = beaconFile(beaconRoot)
  const beaconHandler = beaconRoute({ runtime: { workOrderRoot: beaconRoot } })

  ok(
    't27 信标落点与 work_orders 同级：…/butler/diag/beacon.jsonl',
    beaconDir === join(beaconHome, 'butler', 'diag') && beaconPath === join(beaconDir, BEACON_FILE_NAME),
    beaconPath,
  )

  ok('t27 目录还没建时信标文件不存在', !existsSync(beaconPath), beaconPath)

  for (const phase of ['loaded', 'applied', 'apply-error', 'slot-error']) {
    const phaseRes = makeRes()
    await beaconHandler(makeReq({ body: { phase, pluginVersion: '0.1.0' } }), phaseRes)
    ok(
      `t27 phase「${phase}」被接受：200 + 两层信封`,
      phaseRes.status === 200 &&
        phaseRes.json?.ok === true &&
        phaseRes.json?.data?.entry?.phase === phase &&
        phaseRes.json?.data?.file === beaconPath,
      phaseRes.text.slice(0, 220),
    )
  }

  const beaconDisk = readFileSync(beaconPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  ok(
    't27 四个 phase 各落一行（目录自动 mkdir -p），每行补了 serverTime',
    beaconDisk.length === 4 && beaconDisk.every((row) => typeof row.serverTime === 'string' && row.serverTime !== ''),
    `行数 ${beaconDisk.length}，首行 ${JSON.stringify(beaconDisk[0] ?? null)}`,
  )

  const beaconBootRes = makeRes()
  await beaconHandler(
    makeReq({ body: { phase: 'loaded', bootId: 'boot-1', hasBootRow: true, slots: { sidebar: 'ok', card: 'missing' } } }),
    beaconBootRes,
  )
  const beaconBootRow = readFileSync(beaconPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).pop()
  ok(
    't27 合法 body 200 且文件多一行：bootId / hasBootRow / slots 原样保留',
    beaconBootRes.status === 200 &&
      beaconBootRow?.bootId === 'boot-1' &&
      beaconBootRow?.hasBootRow === true &&
      beaconBootRow?.slots?.sidebar === 'ok' &&
      beaconBootRow?.slots?.card === 'missing',
    JSON.stringify(beaconBootRow),
  )

  const beaconBeforeNoPhase = readFileSync(beaconPath, 'utf8').split('\n').length
  const beaconNoPhase = makeRes()
  await beaconHandler(makeReq({ body: { pluginVersion: '0.1.0' } }), beaconNoPhase)
  ok(
    't27 缺 phase → 400 + 可读原因，且一行都不写',
    beaconNoPhase.status === 400 &&
      beaconNoPhase.json?.ok === false &&
      beaconNoPhase.json?.code === BRIDGE_CODES.badRequest &&
      String(beaconNoPhase.json?.message ?? '').includes('phase') &&
      readFileSync(beaconPath, 'utf8').split('\n').length === beaconBeforeNoPhase,
    beaconNoPhase.text.slice(0, 220),
  )

  const beaconBadPhase = makeRes()
  await beaconHandler(makeReq({ body: { phase: 'bogus' } }), beaconBadPhase)
  ok(
    't27 非法 phase → 400，文案里点出收到的是什么、允许哪几个',
    beaconBadPhase.status === 400 &&
      beaconBadPhase.json?.code === BRIDGE_CODES.badRequest &&
      String(beaconBadPhase.json?.message ?? '').includes('bogus') &&
      String(beaconBadPhase.json?.message ?? '').includes('slot-error'),
    beaconBadPhase.text.slice(0, 220),
  )

  const beaconLongRes = makeRes()
  await beaconHandler(
    makeReq({ body: { phase: 'apply-error', error: 'e'.repeat(BEACON_FIELD_MAX + 500), stack: 's'.repeat(BEACON_FIELD_MAX + 500) } }),
    beaconLongRes,
  )
  const beaconLongRow = readFileSync(beaconPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).pop()
  ok(
    't27 超长 error / stack 截断到 2000 字符，不是整个拒掉',
    beaconLongRes.status === 200 &&
      beaconLongRow?.error?.length === BEACON_FIELD_MAX &&
      beaconLongRow?.stack?.length === BEACON_FIELD_MAX,
    `error=${beaconLongRow?.error?.length} stack=${beaconLongRow?.stack?.length}`,
  )

  const beaconDropRes = makeRes()
  await beaconHandler(makeReq({ body: { phase: 'applied', secret: 'should-not-land', extra: { ok: 1, bad: { deep: true } } } }), beaconDropRes)
  const beaconDropRow = readFileSync(beaconPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).pop()
  ok(
    't27 白名单外的键不落盘，但在 dropped 里如实列出来',
    beaconDropRes.status === 200 &&
      beaconDropRes.json?.data?.dropped?.includes('secret') &&
      !('secret' in (beaconDropRow ?? {})) &&
      beaconDropRow?.extra?.ok === 1 &&
      !('bad' in (beaconDropRow?.extra ?? {})),
    beaconDropRes.text.slice(0, 260),
  )

  const beaconBadBody = makeRes()
  await beaconHandler(makeReq({ body: JSON.stringify(['not', 'an', 'object']) }), beaconBadBody)
  ok(
    't27 body 不是 JSON 对象 → 400',
    beaconBadBody.status === 400 && beaconBadBody.json?.code === BRIDGE_CODES.badRequest,
    beaconBadBody.text.slice(0, 160),
  )

  const beaconNoRoot = makeRes()
  await beaconRoute({ runtime: { workOrderRoot: '' } })(makeReq({ body: { phase: 'loaded' } }), beaconNoRoot)
  ok(
    't27 没有落盘根时回 500 说清楚写不进，不是 200 假成功、也不抛',
    beaconNoRoot.status === 500 &&
      beaconNoRoot.json?.ok === false &&
      beaconNoRoot.json?.code === 'beacon-no-root' &&
      String(beaconNoRoot.json?.message ?? '').includes('其余功能不受影响'),
    beaconNoRoot.text.slice(0, 220),
  )

  const blockedHome = mkdtempSync(join(tmpdir(), 'dsh-butler-beacon-bad-'))
  const blockedRoot = join(blockedHome, 'butler', 'work_orders')
  // 用普通文件占住 diag 目录的位置：mkdir 必失败，正好测「写不进去」的分支。
  writeFileSync(join(blockedHome, 'butler'), 'not a directory', 'utf8')
  let blockedThrew = null
  const blockedRes = makeRes()
  try {
    await beaconRoute({ runtime: { workOrderRoot: blockedRoot } })(makeReq({ body: { phase: 'applied' } }), blockedRes)
  } catch (error) {
    blockedThrew = error
  }
  ok(
    't27 目录建不出来时回 500 带路径、不抛异常',
    blockedThrew === null &&
      blockedRes.status === 500 &&
      blockedRes.json?.ok === false &&
      blockedRes.json?.code === 'beacon-write-failed' &&
      String(blockedRes.json?.message ?? '').includes('beacon.jsonl'),
    `threw=${blockedThrew ? String(blockedThrew) : 'no'} ${blockedRes.text.slice(0, 180)}`,
  )

  const rotateAbsent = rotateBeaconIfNeeded({
    workOrderRoot: join(mkdtempSync(join(tmpdir(), 'dsh-butler-beacon-rot-')), 'butler', 'work_orders'),
  })
  ok(
    't27 还没有信标文件时滚动是 skipped/absent，不是失败',
    rotateAbsent.action === 'skipped' && rotateAbsent.reason === 'absent',
    JSON.stringify(rotateAbsent),
  )

  const rotateNoRoot = rotateBeaconIfNeeded({ workOrderRoot: '' })
  ok(
    't27 没有落盘根时滚动是 skipped/no-root',
    rotateNoRoot.action === 'skipped' && rotateNoRoot.reason === 'no-root',
    JSON.stringify(rotateNoRoot),
  )

  const rotateSmall = rotateBeaconIfNeeded({ workOrderRoot: beaconRoot })
  ok(
    't27 文件没超上限时滚动是 skipped/small-enough（1MB 门槛）',
    rotateSmall.action === 'skipped' && rotateSmall.reason === 'small-enough',
    JSON.stringify(rotateSmall),
  )

  const rotateHome = mkdtempSync(join(tmpdir(), 'dsh-butler-beacon-big-'))
  const rotateRoot = join(rotateHome, 'butler', 'work_orders')
  const rotateFile = beaconFile(rotateRoot)
  mkdirSync(dirname(rotateFile), { recursive: true })
  writeFileSync(rotateFile, 'x'.repeat(2048), 'utf8')
  const rotated = rotateBeaconIfNeeded({ workOrderRoot: rotateRoot, maxBytes: 1024 })
  ok(
    't27 超过上限才滚动成 beacon.1.jsonl（只留一份），原文件让位',
    rotated.action === 'rotated' &&
      rotated.rolled === join(dirname(rotateFile), 'beacon.1.jsonl') &&
      !existsSync(rotateFile) &&
      existsSync(rotated.rolled),
    JSON.stringify(rotated),
  )

  ok(
    't27 normalizeBeacon 认四个 phase，非法值给出可读原因',
    normalizeBeacon({ phase: 'loaded' }).ok === true &&
      normalizeBeacon({ phase: 'slot-error' }).ok === true &&
      normalizeBeacon({ phase: 'nope' }).ok === false &&
      normalizeBeacon({}).ok === false,
    JSON.stringify([normalizeBeacon({ phase: 'loaded' }).ok, normalizeBeacon({ phase: 'nope' }).ok]),
  )

  // —— t8 会话写口（/session）：只追加，上面一条断言都没改 ——

  ok('t8 /session 路径逐字', BRIDGE_PATHS.session === '/api/dsh-butler/session', BRIDGE_PATHS.session)

  ok(
    't8 /session 不进 createBridgeRoutes：那张表仍然是十条读端点',
    createBridgeRoutes({ runtime, channel: createEventChannel() }).length === 10,
    String(createBridgeRoutes({ runtime, channel: createEventChannel() }).length),
  )

  const sessionCalls = []
  const sessionService = {
    createSession: async (input) => {
      sessionCalls.push(input)
      return { ok: true, sessionId: 'sess-t8', preset: input?.preset ?? '', effortApplied: true, effortSource: 'policy' }
    },
  }
  const sessionHandler = sessionRoute({ runtime: makeRuntime(sessionService) })

  const sessionMedium = makeRes()
  await sessionHandler(makeReq({ body: { effort: 'medium', preset: 'write' } }), sessionMedium)
  ok(
    't8 合法 effort 开成功：200 + 两层信封，服务收到原样 medium',
    sessionMedium.status === 200 &&
      sessionMedium.json?.ok === true &&
      sessionMedium.json?.data?.ok === true &&
      sessionMedium.json?.data?.sessionId === 'sess-t8' &&
      sessionCalls.at(-1)?.effort === 'medium' &&
      sessionCalls.at(-1)?.preset === 'write',
    sessionMedium.text.slice(0, 240),
  )

  const sessionDecision = makeRes()
  await sessionHandler(makeReq({ body: { decision: { effort: 'low', model: 'x' } } }), sessionDecision)
  ok(
    't8 decision.effort 同样透传：路由层不重算、不替换档位',
    sessionDecision.status === 200 &&
      sessionCalls.at(-1)?.decision?.effort === 'low' &&
      sessionCalls.at(-1)?.decision?.model === 'x',
    sessionDecision.text.slice(0, 200),
  )

  const sessionNoEffort = makeRes()
  await sessionHandler(makeReq({ body: { workOrderId: 'wo-1' } }), sessionNoEffort)
  ok(
    't8 缺 effort 不算错：照样开，且路由层不替调用方补一个档位',
    sessionNoEffort.status === 200 &&
      sessionNoEffort.json?.ok === true &&
      !('effort' in (sessionCalls.at(-1) ?? {})) &&
      sessionCalls.at(-1)?.workOrderId === 'wo-1',
    sessionNoEffort.text.slice(0, 200),
  )

  const sessionInherited = makeRes()
  await sessionHandler(makeReq({ body: { effort: 'inherited' } }), sessionInherited)
  ok(
    't8 effort「inherited」在词汇里：放行、原样透传（不是路由层翻成空串）',
    sessionInherited.status === 200 && sessionCalls.at(-1)?.effort === 'inherited',
    sessionInherited.text.slice(0, 200),
  )

  const sessionWild = makeRes()
  await sessionHandler(makeReq({ body: { effort: 'turbo' } }), sessionWild)
  ok(
    't8 非法 effort 被拒：400 + 点出收到的是什么、允许哪几个，且一个会话都不开',
    sessionWild.status === 400 &&
      sessionWild.json?.ok === false &&
      sessionWild.json?.code === BRIDGE_CODES.badRequest &&
      String(sessionWild.json?.message ?? '').includes('turbo') &&
      String(sessionWild.json?.message ?? '').includes('medium') &&
      sessionCalls.length === 4,
    sessionWild.text.slice(0, 260),
  )

  const sessionBadEffortType = makeRes()
  await sessionHandler(makeReq({ body: { effort: 42 } }), sessionBadEffortType)
  ok(
    't8 effort 不是字符串 → 400，不按继承悄悄放过',
    sessionBadEffortType.status === 400 &&
      sessionBadEffortType.json?.code === BRIDGE_CODES.badRequest &&
      String(sessionBadEffortType.json?.message ?? '').includes('字符串') &&
      String(sessionBadEffortType.json?.message ?? '').includes('number'),
    sessionBadEffortType.text.slice(0, 200),
  )

  const sessionUnknownKey = makeRes()
  await sessionHandler(makeReq({ body: { effort: 'low', schedual: 'typo' } }), sessionUnknownKey)
  ok(
    't8 未知键 → 400 并列出白名单：静默忽略会让人以为传了生效',
    sessionUnknownKey.status === 400 &&
      sessionUnknownKey.json?.code === BRIDGE_CODES.badRequest &&
      String(sessionUnknownKey.json?.message ?? '').includes('schedual') &&
      String(sessionUnknownKey.json?.message ?? '').includes('effort'),
    sessionUnknownKey.text.slice(0, 240),
  )

  const sessionBadDecision = makeRes()
  await sessionHandler(makeReq({ body: { decision: ['not', 'an', 'object'] } }), sessionBadDecision)
  ok(
    't8 decision 不是对象 → 400',
    sessionBadDecision.status === 400 && sessionBadDecision.json?.code === BRIDGE_CODES.badRequest,
    sessionBadDecision.text.slice(0, 200),
  )

  const sessionBadJson = makeRes()
  await sessionHandler(makeReq({ body: JSON.stringify(['not', 'an', 'object']) }), sessionBadJson)
  ok(
    't8 body 不是 JSON 对象 → 400',
    sessionBadJson.status === 400 && sessionBadJson.json?.code === BRIDGE_CODES.badRequest,
    sessionBadJson.text.slice(0, 160),
  )

  const sessionNoService = makeRes()
  await sessionRoute({ runtime: makeRuntime(undefined) })(makeReq({ body: {} }), sessionNoService)
  ok(
    't8 团队服务没挂上时回 500 说清楚，不假装开成功、也不抛',
    sessionNoService.status === 500 &&
      sessionNoService.json?.ok === false &&
      String(sessionNoService.json?.message ?? '').includes('createSession'),
    sessionNoService.text.slice(0, 240),
  )

  const sessionFailService = {
    createSession: async () => ({ ok: false, code: 'session-preset-unresolved', message: '没有可用的预设「x」。' }),
  }
  const sessionFail = makeRes()
  await sessionRoute({ runtime: makeRuntime(sessionFailService) })(makeReq({ body: { preset: 'x' } }), sessionFail)
  ok(
    't8 服务层的失败原样转出：中文原因带到界面，不压成一句 bridge failed',
    sessionFail.status === 500 &&
      sessionFail.json?.ok === false &&
      String(sessionFail.json?.message ?? '').includes('预设'),
    sessionFail.text.slice(0, 240),
  )

  const sessionBadBody = makeRes()
  await sessionHandler(makeReq({ body: 'not-json-at-all{' }), sessionBadBody)
  ok(
    't8 坏 JSON → 400 bridge-bad-request',
    sessionBadBody.status === 400 && sessionBadBody.json?.code === BRIDGE_CODES.badRequest,
    sessionBadBody.text.slice(0, 160),
  )

  const sessionNoBody = makeRes()
  await sessionHandler(makeReq({}), sessionNoBody)
  ok(
    't8 省略 body 当 {} 处理：照开（与 /board、/dashboard 同一条读法）',
    sessionNoBody.status === 200 && sessionNoBody.json?.ok === true,
    sessionNoBody.text.slice(0, 160),
  )

  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
