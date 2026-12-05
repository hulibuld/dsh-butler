/**
 * IM 出站（t25）的回归套件。
 *
 * 守六件事，每件对应 acceptance 里的一条：
 *   ① 三层目录 + 五平台适配器各自只吃自己平台的形状
 *   ② 退避：间隔严格递增，且用完 maxAttempts 就不再试（用注入的 sleep 记录，不真等）
 *   ③ 分片按 UTF-8 字节切：不切坏多字节字符，拼回来逐字等于原文
 *   ④ 群聊 / 私聊分流：群里没 @ 必须 ignore 且写明原因，私聊没 @ 照常接
 *   ⑤ 幂等落盘：同一条 messageId 只发一次，**重启后仍然只发一次**
 *   ⑥ 失败不被吞：平台回非零 errcode 时 ok:false 且原样带出 code 与 message；
 *      并且不存在「ok:true 而实际没发出去」的路径
 *
 * 两条刻意：
 *   · 全程不联网。`deps.request` 是计数桩，`deps.sleep` 只记间隔。
 *   · 全程用临时目录做 outboxPath，不碰真 $DSH_HOME（跑几次就往用户 butler/ 里塞文件）。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-im-outbound.mjs
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

import {
  OUTBOUND_CODES,
  OUTBOUND_GATE_CODES,
  OUTBOUND_PLATFORMS,
  REASON_GROUP_NOT_MENTIONED,
  adapterOf,
  backoffOf,
  byteLength,
  createOutbound,
  createOutbox,
  decideOutboundTarget,
  deliverOnce,
  outboxPath,
  splitBytes,
} from '../src/im/outbound/index.js'
import { TRIGGER_CODES, decideTrigger } from '../src/im/trigger.js'
import { PARTIAL_STATUS } from '../src/im/outbound/queue.js'
import { imOutboundRoute } from '../src/web/handlers/im-outbound.js'

const PKG = dirname(dirname(fileURLToPath(import.meta.url)))

let failed = 0
let passed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    passed += 1
    lines.push('PASS  ' + name)
    return
  }
  failed += 1
  lines.push('FAIL  ' + name + (detail === undefined ? '' : '  —— ' + detail))
}

function section(title) {
  lines.push('')
  lines.push('--- ' + title + ' ---')
}

/** 临时目录，退出时清。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-im-out-'))
  return {
    dir,
    file: join(dir, 'im-outbox.json'),
    workOrderRoot: join(dir, 'butler', 'work_orders'),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/** 计数桩：记录每次请求的 body，返回预设响应。 */
function stubRequest(responses) {
  const calls = []
  const fn = async (request) => {
    calls.push(request)
    const index = calls.length - 1
    const preset = Array.isArray(responses)
      ? responses[Math.min(index, responses.length - 1)]
      : responses
    if (preset instanceof Error) throw preset
    return preset
  }
  fn.calls = calls
  return fn
}

/**
 * 一个「每次都能成」的响应，按平台给对形状 —— 用来测分片 / 退避这类
 * 与平台判据无关的行为，避免响应形状本身成为失败源。
 */
const OK_BY_PLATFORM = {
  wecom: { status: 200, body: { errcode: 0, errmsg: 'ok' } },
  dingtalk: { status: 200, body: { errcode: 0, errmsg: 'ok' } },
  feishu: { status: 200, body: { code: 0, msg: 'success', data: { message_id: 'om_1' } } },
  qq: { status: 200, body: { id: 'qq_msg_1', timestamp: 1 } },
  weixin: { status: 200, body: { code: 0, message: 'ok', data: { messageId: 'wx_1' } } },
}

/** 各平台「发成功了」的最小凭据。 */
const CREDENTIALS = {
  wecom: { key: 'WECOM_KEY' },
  dingtalk: { accessToken: 'DING_TOKEN' },
  feishu: { tenantAccessToken: 'FEISHU_TOKEN' },
  qq: { accessToken: 'QQ_TOKEN' },
  weixin: { endpoint: 'http://127.0.0.1:3000/message/send' },
}

/** 各平台一个能拼出来的投递目标（群）。 */
const TARGETS = {
  wecom: { chatType: 'group', to: 'chat-1' },
  dingtalk: { chatType: 'group', to: 'chat-1' },
  feishu: { chatType: 'group', to: 'oc_1' },
  qq: { chatType: 'group', to: 'g_openid_1' },
  weixin: { chatType: 'group', to: '123@chatroom' },
}

// ─────────────────────────────────────────────────────────────────────────────
// ① 三层结构与五个适配器的形状
// ─────────────────────────────────────────────────────────────────────────────

section('① 三层结构：queue / deliver / adapters')

const outboundFiles = readdirSync(join(PKG, 'src', 'im', 'outbound'))
ok('src/im/outbound/ 下有 queue.js', outboundFiles.includes('queue.js'), outboundFiles.join(','))
ok('src/im/outbound/ 下有 deliver.js', outboundFiles.includes('deliver.js'), outboundFiles.join(','))
ok('src/im/outbound/ 下有 adapters/ 目录',
  existsSync(join(PKG, 'src', 'im', 'outbound', 'adapters')))

const adapterFiles = readdirSync(join(PKG, 'src', 'im', 'outbound', 'adapters')).filter((f) => f.endsWith('.js')).sort()
const FIVE = ['dingtalk.js', 'feishu.js', 'qq.js', 'wecom.js', 'weixin.js']
ok('adapters/ 下五家各一个文件（weixin / wecom / dingtalk / feishu / qq）',
  FIVE.every((file) => adapterFiles.includes(file)),
  adapterFiles.join(','))

ok('OUTBOUND_PLATFORMS 正好五家',
  OUTBOUND_PLATFORMS.length === 5 && ['weixin', 'wecom', 'dingtalk', 'feishu', 'qq'].every((p) => OUTBOUND_PLATFORMS.includes(p)),
  JSON.stringify(OUTBOUND_PLATFORMS))

ok('lark 归到 feishu，不是第六家',
  adapterOf('lark').ok === true && adapterOf('lark').name === 'feishu',
  JSON.stringify(adapterOf('lark')?.name))

ok('认不出的平台给稳定错误码，不兜底到「最像的那家」',
  adapterOf('telegram').ok === false && adapterOf('telegram').code === 'E_OUTBOUND_UNKNOWN_PLATFORM',
  JSON.stringify(adapterOf('telegram')))

for (const platform of ['weixin', 'wecom', 'dingtalk', 'feishu', 'qq']) {
  const mod = adapterFiles.includes(platform + '.js')
    ? (await import(`../src/im/outbound/adapters/${platform}.js`))
    : {}
  ok('adapters/' + platform + '.js 导出 buildPayload 与 normalizeResult',
    typeof mod.buildPayload === 'function' && typeof mod.normalizeResult === 'function',
    Object.keys(mod).join(','))
}

// 每个适配器只吃自己平台的形状：把别家的响应喂给它，必须判失败而不是「碰巧成功」。
{
  const cases = [
    { platform: 'wecom', foreign: { status: 200, body: { code: 0, msg: 'success' } }, name: '飞书的 code:0' },
    { platform: 'feishu', foreign: { status: 200, body: { errcode: 0, errmsg: 'ok' } }, name: '企微的 errcode:0' },
    { platform: 'dingtalk', foreign: { status: 200, body: { code: 0 } }, name: '飞书的 code:0' },
    { platform: 'qq', foreign: { status: 200, body: { errcode: 0 } }, name: '企微的 errcode:0' },
  ]
  for (const item of cases) {
    const mod = await import(`../src/im/outbound/adapters/${item.platform}.js`)
    const result = mod.normalizeResult(item.foreign)
    ok('adapters/' + item.platform + ' 不认别家的成功标记（喂' + item.name + '必须判失败）',
      result.ok === false, JSON.stringify(result))
  }
}

// 反向：自己家的成功形状必须判成功，而且不是靠 HTTP 200。
{
  for (const platform of ['wecom', 'dingtalk', 'feishu', 'qq', 'weixin']) {
    const mod = await import(`../src/im/outbound/adapters/${platform}.js`)
    ok('adapters/' + platform + ' 认自己家的成功形状',
      mod.normalizeResult(OK_BY_PLATFORM[platform]).ok === true,
      JSON.stringify(mod.normalizeResult(OK_BY_PLATFORM[platform])))
  }
  const mod = await import('../src/im/outbound/adapters/wecom.js')
  ok('企业微信：HTTP 200 但 errcode 非零 → 判失败（不是「200 就算发出去了」）',
    mod.normalizeResult({ status: 200, body: { errcode: 93000, errmsg: 'invalid webhook key' } }).ok === false)
  const feishuMod = await import('../src/im/outbound/adapters/feishu.js')
  ok('飞书：HTTP 200 但 code 非零 → 判失败',
    feishuMod.normalizeResult({ status: 200, body: { code: 99991663, msg: 'token invalid' } }).ok === false)
  ok('飞书：失败时原样带出 msg（不是自己编一句）',
    feishuMod.normalizeResult({ status: 200, body: { code: 99991663, msg: 'token invalid' } }).message === 'token invalid')
}

// 凭据缺失必须在拼装期就拒（本层不碰网络）。
{
  for (const platform of ['wecom', 'dingtalk', 'feishu', 'qq', 'weixin']) {
    const mod = await import(`../src/im/outbound/adapters/${platform}.js`)
    const built = mod.buildPayload('hi', { ...TARGETS[platform], credential: {} })
    ok('adapters/' + platform + ' 缺凭据时拼不出请求（拒绝而不是发半截）',
      built.ok === false && typeof built.code === 'string' && built.code.startsWith('E_'),
      JSON.stringify(built))
  }
  const weixinMod = await import('../src/im/outbound/adapters/weixin.js')
  ok('个人微信：公网主机上用 http 被拒（聊天内容不许明文过公网）',
    weixinMod.buildPayload('hi', { to: 'a', chatType: 'p2p', credential: { endpoint: 'http://gateway.example.com/send' } }).ok === false)
  ok('个人微信：本机 http 允许（网关多数在内网）',
    weixinMod.buildPayload('hi', { to: 'a', chatType: 'p2p', credential: { endpoint: 'http://127.0.0.1:3000/send' } }).ok === true)
}

// 飞书的 content 必须是字符串化 JSON（入站侧同一个坑的镜像）。
{
  const feishuMod = await import('../src/im/outbound/adapters/feishu.js')
  const built = feishuMod.buildPayload('你好', { ...TARGETS.feishu, credential: CREDENTIALS.feishu })
  ok('飞书：content 是字符串化的 JSON（不是对象）',
    built.ok === true && typeof built.request.body.content === 'string',
    typeof built?.request?.body?.content)
  ok('飞书：receive_id_type 走查询串且群聊用 chat_id',
    built.ok === true && /receive_id_type=chat_id/.test(built.request.url), built?.request?.url)
}

// ─────────────────────────────────────────────────────────────────────────────
// ② 退避：间隔严格递增，用完次数不再试
// ─────────────────────────────────────────────────────────────────────────────

section('② 退避重试：间隔递增且不无限重试')

ok('backoffOf：1×、2×、4×（严格递增）',
  backoffOf(1, 100) === 100 && backoffOf(2, 100) === 200 && backoffOf(3, 100) === 400,
  [backoffOf(1, 100), backoffOf(2, 100), backoffOf(3, 100)].join(','))

{
  const box = sandbox()
  try {
    const waits = []
    const sleeper = async (ms) => { waits.push(ms) }
    // 每次都失败，且明确可重试 —— 这样 maxAttempts 是唯一的上限。
    const request = stubRequest({ status: 429, body: { errcode: 45009, errmsg: 'api freq out of limit' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 3, baseDelayMs: 100, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: sleeper,
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: '一条会失败的消息', messageId: 'msg-backoff-1', credential: CREDENTIALS.wecom,
    })

    ok('maxAttempts=3 时一共只发 3 次（不是 4 次，也不是无限）',
      request.calls.length === 3, String(request.calls.length))
    ok('等待发生了 2 次（第 3 次失败后不再等）',
      waits.length === 2, JSON.stringify(waits))
    ok('等待间隔严格递增（第 2 次 > 第 1 次）',
      waits.length === 2 && waits[1] > waits[0], JSON.stringify(waits))
    ok('等待间隔就是 1× / 2× 基值（100 / 200）',
      waits[0] === 100 && waits[1] === 200, JSON.stringify(waits))
    ok('三次都失败 → ok:false（不是「重试过了就算成功」）',
      result.ok === false && result.code === OUTBOUND_CODES.failed, JSON.stringify({ ok: result.ok, code: result.code }))
  } finally {
    box.dispose()
  }
}

{
  // 不可重试的错误（key 失效）：只发 1 次，绝不等。
  const box = sandbox()
  try {
    const waits = []
    const request = stubRequest({ status: 200, body: { errcode: 93000, errmsg: 'invalid webhook url' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 3, baseDelayMs: 100, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async (ms) => { waits.push(ms) },
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: 'key 失效了', messageId: 'msg-fatal-1', credential: CREDENTIALS.wecom,
    })
    ok('不可重试的失败只发 1 次（重试只会让日志更脏）',
      request.calls.length === 1, String(request.calls.length))
    ok('不可重试的失败不产生任何等待', waits.length === 0, JSON.stringify(waits))
    ok('不可重试的失败仍判 ok:false', result.ok === false)
  } finally {
    box.dispose()
  }
}

{
  // 第一次失败、第二次成功：只等一次，且最终 ok:true。
  const box = sandbox()
  try {
    const waits = []
    const request = stubRequest([
      { status: 429, body: { errcode: 45009, errmsg: 'slow down' } },
      { status: 200, body: { errcode: 0, errmsg: 'ok' } },
    ])
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 3, baseDelayMs: 50, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async (ms) => { waits.push(ms) },
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: '第二次会成功', messageId: 'msg-retry-ok', credential: CREDENTIALS.wecom,
    })
    ok('先失败后成功：发 2 次、等 1 次、最终 ok:true',
      request.calls.length === 2 && waits.length === 1 && result.ok === true,
      JSON.stringify({ calls: request.calls.length, waits, ok: result.ok }))
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ③ 分片按 UTF-8 字节切
// ─────────────────────────────────────────────────────────────────────────────

section('③ 分片：按 UTF-8 字节，不切坏多字节字符')

{
  // 10000 字节的中文正文：3333 个三字节汉字 + 1 个单字节 ASCII = 10000 字节。
  const source = '中'.repeat(3333) + 'a'
  ok('构造的正文正好 10000 字节', byteLength(source) === 10000, String(byteLength(source)))

  const chunks = splitBytes(source, 4000)
  ok('4000 字节上限下切成 3 片', chunks.length === 3, String(chunks.length))
  ok('每片 ≤ 4000 字节', chunks.every((piece) => byteLength(piece) <= 4000),
    chunks.map((piece) => byteLength(piece)).join(','))
  ok('拼回来逐字等于原文（一个字符都没丢、没坏）', chunks.join('') === source)
  ok('没有出现替换字符 U+FFFD（那是「切坏多字节」的证据）',
    chunks.every((piece) => !piece.includes('\uFFFD')))
  ok('第一片正好 3999 字节（1333 个汉字，下一个汉字放不进去就换片）',
    byteLength(chunks[0]) === 3999, String(byteLength(chunks[0])))
}

{
  // 4 字节字符（emoji）不许被劈成两半。
  const source = '😀'.repeat(1500) // 6000 字节
  const chunks = splitBytes(source, 1000)
  ok('emoji 正文按字节切后每片 ≤ 1000 字节',
    chunks.every((piece) => byteLength(piece) <= 1000),
    chunks.map((piece) => byteLength(piece)).join(','))
  ok('emoji 正文拼回来逐字等于原文', chunks.join('') === source)
  ok('emoji 没有被劈成半个（每片都是完整码点）',
    chunks.every((piece) => [...piece].every((char) => char === '😀')))
}

{
  ok('短于上限的正文只有一片', splitBytes('短消息', 4000).length === 1)
  ok('空串得到 [\'\']（调用方永远至少有一片，且不会数组为空）',
    JSON.stringify(splitBytes('', 4000)) === '[""]', JSON.stringify(splitBytes('', 4000)))
  ok('恰好等于上限时只有一片', splitBytes('a'.repeat(4000), 4000).length === 1)
}

{
  // 分片在真实投递里也成立：一次 3 片的投递 → 3 次请求，且请求里没有替换字符。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 3, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const source = '中'.repeat(3333) + 'a'
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: source, messageId: 'msg-chunk-1', credential: CREDENTIALS.wecom,
    })
    ok('一次 10000 字节的投递 → 3 次请求（分片真的发出去了）',
      request.calls.length === 3 && result.chunkCount === 3,
      JSON.stringify({ calls: request.calls.length, chunkCount: result.chunkCount }))
    ok('三片正文拼回来等于原文（请求体里的 content 逐字可还原）',
      request.calls.map((call) => call.body.markdown.content).join('') === source)
    ok('没有任何一片超平台上限（配置调大也不能突破 4096）',
      request.calls.every((call) => byteLength(call.body.markdown.content) <= 4096),
      request.calls.map((call) => byteLength(call.body.markdown.content)).join(','))
  } finally {
    box.dispose()
  }
}

{
  // 配置把 chunkBytes 调得比平台上限大时，取平台上限 —— 否则「配了一个大数」= 每片都超限被平台拒。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 65536, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    await outbound.deliver({
      platform: 'weixin', chatType: 'p2p', to: 'wxid_1',
      text: 'x'.repeat(5000), messageId: 'msg-cap-1', credential: CREDENTIALS.weixin,
    })
    ok('配置 65536 但平台上限 2048 → 每片仍 ≤ 2048（配置不能突破平台硬限）',
      request.calls.every((call) => byteLength(call.body.content) <= 2048),
      request.calls.map((call) => byteLength(call.body.content)).join(','))
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ④ 群聊 / 私聊分流
// ─────────────────────────────────────────────────────────────────────────────

section('④ 分流：群里没 @ 不接，私聊不需要 @')

const ALLOWLIST = ['u1']
const MEMBER = { id: 'u1' }

function envelopeOf(over) {
  return {
    platform: 'wecom',
    messageId: 'm1',
    chatId: 'chat-1',
    chatType: 'group',
    senderId: 'u1',
    senderName: '小王',
    text: '帮我看看这个',
    mentionsBot: false,
    at: '2026-12-05T00:00:00.000Z',
    ...over,
  }
}

{
  const groupNotAt = envelopeOf({ chatType: 'group', mentionsBot: false })
  const triggerVerdict = decideTrigger({ envelope: groupNotAt, member: MEMBER, allowlist: ALLOWLIST })
  ok('入站侧：群聊没 @ → drop-not-at（这是既有分支，本任务不许改它）',
    triggerVerdict.ok === false && triggerVerdict.code === TRIGGER_CODES.dropNotAt,
    JSON.stringify({ ok: triggerVerdict.ok, code: triggerVerdict.code }))

  const outboundVerdict = decideOutboundTarget({ envelope: groupNotAt, member: MEMBER, allowlist: ALLOWLIST })
  ok('出站侧：群聊没 @ → action=ignore（不是 drop，也不是 respond）',
    outboundVerdict.action === 'ignore', JSON.stringify(outboundVerdict))
  ok('出站侧：ignore 的 reason 写明「群里没 @ 不接」',
    outboundVerdict.reason === REASON_GROUP_NOT_MENTIONED && outboundVerdict.reason.includes('群里没 @ 不接'),
    outboundVerdict.reason)
  ok('出站侧：ignore 时不带任何投递目标（没有 to 就不可能误发）',
    outboundVerdict.to === '', JSON.stringify(outboundVerdict.to))
}

{
  const groupAt = envelopeOf({ chatType: 'group', mentionsBot: true })
  const verdict = decideOutboundTarget({ envelope: groupAt, member: MEMBER, allowlist: ALLOWLIST })
  ok('群聊 @ 了 → respond，目标回到 chatId',
    verdict.action === 'respond' && verdict.to === 'chat-1' && verdict.chatType === 'group',
    JSON.stringify(verdict))
}

{
  const p2pNoAt = envelopeOf({ chatType: 'p2p', mentionsBot: false, chatId: '' })
  const verdict = decideOutboundTarget({ envelope: p2pNoAt, member: MEMBER, allowlist: ALLOWLIST })
  ok('私聊没 @ → 照常 respond（@ 与否不影响单聊）',
    verdict.action === 'respond' && verdict.chatType === 'p2p', JSON.stringify(verdict))
  ok('私聊的投递目标是 senderId（不是空 chatId）',
    verdict.to === 'u1', JSON.stringify(verdict.to))
}

{
  const p2pAt = envelopeOf({ chatType: 'p2p', mentionsBot: true })
  ok('私聊 @ 了也照样 respond（@ 不是私聊的门槛）',
    decideOutboundTarget({ envelope: p2pAt, member: MEMBER, allowlist: ALLOWLIST }).action === 'respond')

  const unknown = envelopeOf({ chatType: '' })
  const verdict = decideOutboundTarget({ envelope: unknown, member: MEMBER, allowlist: ALLOWLIST })
  ok('认不出 chatType → drop（不猜成单聊，那等于群消息全回）',
    verdict.action === 'drop' && verdict.code === TRIGGER_CODES.dropUnknownChat, JSON.stringify(verdict))

  const outsider = envelopeOf({ chatType: 'p2p', senderId: 'u9' })
  ok('白名单外 → drop（且不是 ignore：这是要落审计的那一类）',
    decideOutboundTarget({ envelope: outsider, member: { id: 'u9' }, allowlist: ALLOWLIST }).action === 'drop')

  const noSender = envelopeOf({ chatType: 'p2p', senderId: '' })
  ok('单聊但缺 senderId → drop（不知道回到哪就不回）',
    decideOutboundTarget({ envelope: noSender, member: MEMBER, allowlist: ALLOWLIST }).action === 'drop')
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 幂等：同一条 messageId 只发一次，重启后仍只发一次
// ─────────────────────────────────────────────────────────────────────────────

section('⑤ 幂等：落在盘上，重启后仍然只发一次')

{
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const config = { enabled: true, maxAttempts: 3, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file }
    const first = createOutbound({ config, request, sleep: async () => {} })

    const message = {
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: '只该发一次', messageId: 'msg-idem-1', credential: CREDENTIALS.wecom,
    }

    const one = await first.deliver(message)
    ok('第一次：真的发了（ok:true 且请求 1 次）',
      one.ok === true && request.calls.length === 1, JSON.stringify({ ok: one.ok, calls: request.calls.length }))

    const two = await first.deliver(message)
    ok('第二次：返回 deduped，不是再发一遍',
      two.ok === false && two.code === OUTBOUND_CODES.deduped && two.deduped === true,
      JSON.stringify({ ok: two.ok, code: two.code }))
    ok('第二次：出站调用次数仍是 1（不是 2）',
      request.calls.length === 1, String(request.calls.length))

    ok('存档文件真的落盘了', existsSync(box.file), box.file)
    const saved = JSON.parse(readFileSync(box.file, 'utf8'))
    ok('存档里有一条 sent 记录，且键里带 messageId',
      Array.isArray(saved.entries) && saved.entries.some((entry) => entry.status === 'sent' && entry.messageId === 'msg-idem-1'),
      JSON.stringify(saved.entries?.map((entry) => ({ status: entry.status, messageId: entry.messageId }))))

    // 重启：重新构造 queue（模拟进程重启，内存表清空，只剩盘上的那份）。
    const restarted = createOutbound({ config, request, sleep: async () => {} })
    const three = await restarted.deliver(message)
    ok('重启后第三次：仍然 deduped（F1「重启可重放」不许重犯）',
      three.ok === false && three.code === OUTBOUND_CODES.deduped,
      JSON.stringify({ ok: three.ok, code: three.code }))
    ok('重启后第三次：请求总数仍然是 1',
      request.calls.length === 1, String(request.calls.length))
  } finally {
    box.dispose()
  }
}

{
  // 换个 messageId 必须能发（幂等键不能宽到把不同消息也挡住）。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const config = { enabled: true, maxAttempts: 3, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file }
    const outbound = createOutbound({ config, request, sleep: async () => {} })
    await outbound.deliver({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'A', messageId: 'idem-a', credential: CREDENTIALS.wecom })
    const second = await outbound.deliver({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'B', messageId: 'idem-b', credential: CREDENTIALS.wecom })
    ok('不同 messageId 各自能发（幂等键没有宽到误挡）',
      second.ok === true && request.calls.length === 2, String(request.calls.length))
  } finally {
    box.dispose()
  }
}

{
  // 键要三段：同 messageId 不同 chat 是两个不同目标，不该互相挡。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const config = { enabled: true, maxAttempts: 3, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file }
    const outbound = createOutbound({ config, request, sleep: async () => {} })
    await outbound.deliver({ platform: 'wecom', chatType: 'group', to: 'chat-1', chatId: 'chat-1', text: 'A', messageId: 'same-id', credential: CREDENTIALS.wecom })
    const other = await outbound.deliver({ platform: 'wecom', chatType: 'group', to: 'chat-2', chatId: 'chat-2', text: 'A', messageId: 'same-id', credential: CREDENTIALS.wecom })
    ok('同 messageId 不同 chatId 是两个键（不会把发到 A 群的消息挡在 B 群外）',
      other.ok === true && request.calls.length === 2, String(request.calls.length))
  } finally {
    box.dispose()
  }
}

{
  // 落盘坏了不让发送失败：写不进去只 warn，内存里仍然生效。
  const box = sandbox()
  try {
    const badPath = join(box.dir, 'blocked', 'im-outbox.json')
    // 让 dirname 变成一个文件，mkdirSync 必然失败。
    writeFileSync(join(box.dir, 'blocked'), 'not a directory', 'utf8')
    const warns = []
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: badPath },
      request,
      sleep: async () => {},
      onWarn: (message) => warns.push(message),
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1', text: '写盘坏了也要发', messageId: 'idem-warn', credential: CREDENTIALS.wecom,
    })
    ok('落盘失败不让发送失败（一次磁盘满不该让 IM 全线不能发）', result.ok === true)
    ok('落盘失败留了 warn（不说一声就会以为在防）',
      warns.some((message) => message.includes('写不进去')), JSON.stringify(warns))
    ok('落盘失败后内存里的幂等仍然生效（同一条再投一次是 deduped）',
      (await outbound.deliver({
        platform: 'wecom', chatType: 'group', to: 'chat-1', text: '写盘坏了也要发', messageId: 'idem-warn', credential: CREDENTIALS.wecom,
      })).code === OUTBOUND_CODES.deduped)
  } finally {
    box.dispose()
  }
}

{
  // 队列满：全在飞时拒绝新条目，不挤掉在飞的（这是 F1 的反面）。
  const outbox = createOutbox({ limit: 2 })
  const a = outbox.claim({ platform: 'wecom', chatId: 'c', messageId: 'p1' })
  const b = outbox.claim({ platform: 'wecom', chatId: 'c', messageId: 'p2' })
  ok('两条 pending 各自占位成功', a.ok === true && b.ok === true)
  const c = outbox.claim({ platform: 'wecom', chatId: 'c', messageId: 'p3' })
  ok('全是待发时满了 → 拒绝新条目（不淘汰在飞的）',
    c.ok === false && c.code === 'outbox-full', JSON.stringify(c))
  outbox.settle(a.key, { ok: true })
  const d = outbox.claim({ platform: 'wecom', chatId: 'c', messageId: 'p3' })
  ok('有终态条目后能腾出位置（只淘汰已收口的）', d.ok === true, JSON.stringify(d))
}

{
  // dry-run 撤销占位：先看后发不能把 messageId 永久占掉。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const config = { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file }
    const outbound = createOutbound({ config, request, sleep: async () => {} })
    const message = { platform: 'wecom', chatType: 'group', to: 'chat-1', text: '先看再发', messageId: 'idem-dry', credential: CREDENTIALS.wecom }
    const dry = await outbound.deliver(message, { dryRun: true })
    ok('dry-run 不发请求且 ok:false', dry.ok === false && request.calls.length === 0, String(request.calls.length))
    const real = await outbound.deliver(message)
    ok('dry-run 之后真发能发出去（没被 dry-run 永久占位）',
      real.ok === true && request.calls.length === 1, JSON.stringify({ ok: real.ok, calls: request.calls.length }))
  } finally {
    box.dispose()
  }
}

{
  // outboxPath 的推导与 dedupePath 同一条：dirname(workOrderRoot)。
  const box = sandbox()
  try {
    ok('outboxPath 从 workOrderRoot 派生到同级目录',
      outboxPath(box.workOrderRoot) === join(dirname(box.workOrderRoot), 'im-outbox.json'),
      outboxPath(box.workOrderRoot))
    ok('workOrderRoot 为空时 outboxPath 是空串（不瞎拼）', outboxPath('') === '')
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 失败不被吞：没有「ok:true 而其实没发出去」的路径
// ─────────────────────────────────────────────────────────────────────────────

section('⑥ 失败不被吞：ok:true 必须等于真的发出去了')

{
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 40001, errmsg: 'invalid credential' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: '凭据错了', messageId: 'msg-fail-1', credential: CREDENTIALS.wecom,
    })
    ok('非零 errcode → ok:false', result.ok === false, JSON.stringify(result.ok))
    ok('非零 errcode → 原样带出 code（40001，不是自己编一个）',
      result.detailCode === '40001', JSON.stringify(result.detailCode))
    ok('非零 errcode → 原样带出 message（invalid credential）',
      result.message.includes('invalid credential'), result.message)
    ok('非零 errcode → 记了「一片都没发成功」', result.sent === 0 && result.unsent === 1,
      JSON.stringify({ sent: result.sent, unsent: result.unsent }))
  } finally {
    box.dispose()
  }
}

{
  // 传输层异常（DNS / 连接被拒）：同样不许吞。
  const box = sandbox()
  try {
    const request = stubRequest(new Error('connect ECONNREFUSED'))
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 2, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: '连不上', messageId: 'msg-fail-net', credential: CREDENTIALS.wecom,
    })
    ok('传输层异常 → ok:false 且带出传输层原因',
      result.ok === false && result.message.includes('ECONNREFUSED'), result.message)
    ok('传输层异常重试了 maxAttempts 次', request.calls.length === 2, String(request.calls.length))
  } finally {
    box.dispose()
  }
}

{
  // 平台回「200 但没有 id / 没有 code」这类**无法判定**的形状：必须判失败。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: {} })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const qqResult = await outbound.deliver({
      platform: 'qq', chatType: 'group', to: 'g1',
      text: '无法判定的响应', messageId: 'msg-unconfirmed', credential: CREDENTIALS.qq,
    })
    ok('QQ 回空 body → ok:false（不能因为 HTTP 200 就记成功）',
      qqResult.ok === false && qqResult.detailCode === 'E_QQ_UNCONFIRMED',
      JSON.stringify({ ok: qqResult.ok, code: qqResult.detailCode }))
  } finally {
    box.dispose()
  }
}

{
  // outbound 关着：明确不发，且用独立错误码（不是「发失败」）。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0 } })
    const outbound = createOutbound({
      config: { enabled: false, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
    })
    const result = await outbound.deliver({
      platform: 'wecom', chatType: 'group', to: 'chat-1', text: '关着', messageId: 'msg-off', credential: CREDENTIALS.wecom,
    })
    ok('关闭状态下 ok:false + outbound-disabled（不是静默成功，也不是「发失败」）',
      result.ok === false && result.code === OUTBOUND_GATE_CODES.disabled, JSON.stringify({ ok: result.ok, code: result.code }))
    ok('关闭状态下一个请求都不发', request.calls.length === 0, String(request.calls.length))
  } finally {
    box.dispose()
  }
}

{
  // 结构性断言：ok:true 与「真的发了」必须同真。
  // 做法：跑一组覆盖各种结局的场景，凡 ok===true 的，请求次数必须 > 0。
  const box = sandbox()
  try {
    const scenarios = [
      { name: '企微成功', platform: 'wecom', response: { status: 200, body: { errcode: 0 } }, credential: CREDENTIALS.wecom },
      { name: '企微失败', platform: 'wecom', response: { status: 200, body: { errcode: 40001, errmsg: 'bad' } }, credential: CREDENTIALS.wecom },
      { name: '钉钉成功', platform: 'dingtalk', response: { status: 200, body: { errcode: 0 } }, credential: CREDENTIALS.dingtalk },
      { name: '飞书成功', platform: 'feishu', response: { status: 200, body: { code: 0, data: { message_id: 'm' } } }, credential: CREDENTIALS.feishu },
      { name: 'QQ 成功', platform: 'qq', response: { status: 200, body: { id: 'x' } }, credential: CREDENTIALS.qq },
      { name: '微信成功', platform: 'weixin', response: { status: 200, body: { code: 0 } }, credential: CREDENTIALS.weixin },
      { name: '微信失败', platform: 'weixin', response: { status: 200, body: { code: 500, message: 'gateway down' } }, credential: CREDENTIALS.weixin },
    ]
    const violations = []
    const outcomes = []
    for (const item of scenarios) {
      const request = stubRequest(item.response)
      const outbound = createOutbound({
        config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
        request,
        sleep: async () => {},
      })
      const result = await outbound.deliver({
        platform: item.platform,
        ...TARGETS[item.platform],
        text: item.name,
        messageId: 'inv-' + item.name,
        credential: item.credential,
      })
      outcomes.push(item.name + '=' + (result.ok ? 'ok' : 'fail'))
      if (result.ok === true && request.calls.length === 0) violations.push(item.name)
    }
    ok('不存在「ok:true 而一个请求都没发」的场景', violations.length === 0,
      violations.length === 0 ? outcomes.join(' / ') : '违规：' + violations.join('、'))
    ok('成功失败都按平台判据分开（同一组场景里既有 ok 也有 fail）',
      outcomes.some((line) => line.endsWith('=ok')) && outcomes.some((line) => line.endsWith('=fail')),
      outcomes.join(' / '))
  } finally {
    box.dispose()
  }
}

{
  // 源码层：deliver.js 的 dryRun 分支必须返回 ok:false（写成 ok:true 就是「没发也报成功」）。
  const source = readFileSync(join(PKG, 'src', 'im', 'outbound', 'deliver.js'), 'utf8')
  const block = /if \(deps\.dryRun === true\) \{([\s\S]*?)\n  \}/.exec(source)
  ok('deliver.js 的 dry-run 分支存在且明确写 ok:false',
    block !== null && /ok:\s*false/.test(block[1]) && !/ok:\s*true/.test(block[1]),
    block === null ? '没找到 dry-run 分支' : 'ok:false 已写')
  ok('deliver.js 里没有把 HTTP 200 当成功判据的代码',
    !/status\s*===?\s*200\s*\)\s*\{?\s*return\s*\{\s*ok:\s*true/.test(source))

  // 适配器层：五家里必须出现各家的判据字段，而不是统一的 status 判据。
  const names = {
    wecom: /errcode/,
    dingtalk: /errcode/,
    feishu: /body\.code/,
    qq: /retcode/,
    weixin: /retcode|body\.code/,
  }
  for (const [platform, pattern] of Object.entries(names)) {
    const text = readFileSync(join(PKG, 'src', 'im', 'outbound', 'adapters', platform + '.js'), 'utf8')
    ok('adapters/' + platform + '.js 按自己平台的判据字段判成败（' + String(pattern) + '）', pattern.test(text))
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ HTTP 端点：接上就真发，没接上仍是诚实的 501
// ─────────────────────────────────────────────────────────────────────────────

section('⑦ /im/outbound：接上真发，没接上不撒谎')

function makeRes() {
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    writeHead(status, headers) { out.status = status; Object.assign(out.headers, headers || {}) },
    setHeader(key, value) { out.headers[key] = value },
    getHeader(key) { return out.headers[key] },
    end(text) { if (typeof text === 'string') out.body += text },
    write(text) { if (typeof text === 'string') out.body += text },
  }
  return { res, out }
}

function makeReq(method, payload) {
  const chunks = payload === undefined ? [] : [Buffer.from(JSON.stringify(payload), 'utf8')]
  return {
    method,
    url: '/api/dsh-butler/im/outbound',
    headers: { host: '127.0.0.1:55864' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

{
  // 没注入 outbound：仍是 501 + not-implemented（suite-wiring 钉着这条）。
  const { res, out } = makeRes()
  await imOutboundRoute()(makeReq('POST', { platform: 'wecom', text: 'x' }), res)
  ok('没注入 outbound 时仍回 501 + not-implemented（不把「没接上」说成「发出去了」）',
    out.status === 501 && JSON.parse(out.body).code === 'not-implemented',
    out.status + ' ' + out.body.slice(0, 80))
}

{
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 0, errmsg: 'ok' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const route = imOutboundRoute({ outbound, credentials: { wecom: CREDENTIALS.wecom } })

    const sent = await (async () => {
      const { res, out } = makeRes()
      await route(makeReq('POST', { platform: 'wecom', chatType: 'group', to: 'chat-1', text: '端点发的', messageId: 'http-1' }), res)
      return { out, parsed: JSON.parse(out.body) }
    })()
    ok('注入 outbound 后端点真的发（200 + outbound-sent）',
      sent.out.status === 200 && sent.parsed.code === OUTBOUND_CODES.sent,
      sent.out.status + ' ' + sent.out.body.slice(0, 100))
    ok('端点发出去时请求次数为 1', request.calls.length === 1, String(request.calls.length))

    const again = await (async () => {
      const { res, out } = makeRes()
      await route(makeReq('POST', { platform: 'wecom', chatType: 'group', to: 'chat-1', text: '端点发的', messageId: 'http-1' }), res)
      return { out, parsed: JSON.parse(out.body) }
    })()
    ok('端点对同一条 messageId 第二次回 200 + deduped（幂等在 HTTP 层也成立）',
      again.out.status === 200 && again.parsed.code === OUTBOUND_CODES.deduped,
      again.out.status + ' ' + again.out.body.slice(0, 100))
    ok('端点上第二次没有再发请求', request.calls.length === 1, String(request.calls.length))

    const getRes = await (async () => {
      const { res, out } = makeRes()
      await route(makeReq('GET'), res)
      return out
    })()
    ok('端点只收 POST：GET 回 405', getRes.status === 405, String(getRes.status))

    const badRes = await (async () => {
      const { res, out } = makeRes()
      await route({ ...makeReq('POST'), headers: { host: '127.0.0.1:55864', 'sec-fetch-site': 'cross-site' } }, res)
      return out
    })()
    ok('端点跨站来源回 403', badRes.status === 403, String(badRes.status))
  } finally {
    box.dispose()
  }
}

{
  // 失败的结局必须是 2xx 之外的状态（否则调用方一定会写成 status===200 即成功）。
  const box = sandbox()
  try {
    const request = stubRequest({ status: 200, body: { errcode: 40001, errmsg: 'bad credential' } })
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 4000, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const route = imOutboundRoute({ outbound, credentials: { wecom: CREDENTIALS.wecom } })
    const { res, out } = makeRes()
    await route(makeReq('POST', { platform: 'wecom', chatType: 'group', to: 'chat-1', text: '会失败', messageId: 'http-fail' }), res)
    const parsed = JSON.parse(out.body)
    ok('发送失败时端点回非 2xx（502），不是 200',
      out.status === 502, String(out.status))
    ok('发送失败时端点的 body 里带得出平台的 code 与 message',
      parsed.ok === false && parsed.detailCode === '40001' && String(parsed.message).includes('bad credential'),
      out.body.slice(0, 160))
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑧ 发了一半（F2）：partial 中间态、重进只补未成功的片
// ─────────────────────────────────────────────────────────────────────────────

section('⑧ partial：发了一半不是「已发过」，重进只补剩下的')

/**
 * 造一条「第 0 片成功、第 1 片不可重试失败」的投递，返回三片所需的配置。
 * chunkBytes 1300 + wecom 4096 上限 → min=1300，3000 字节正文成 3 片。
 */
function partialRig(box, messageId, responses) {
  let call = 0
  const request = async () => {
    const preset = Array.isArray(responses) ? responses[Math.min(call, responses.length - 1)] : responses
    call += 1
    return preset
  }
  const outbound = createOutbound({
    config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 1300, outboxPath: box.file },
    request,
    sleep: async () => {},
  })
  const message = {
    platform: 'wecom', chatType: 'group', to: 'chat-1',
    text: 'A'.repeat(1000) + 'B'.repeat(1000) + 'C'.repeat(1000),
    messageId,
    credential: CREDENTIALS.wecom,
  }
  return { outbound, message, calls: () => call }
}

const OK_WECOM = { status: 200, body: { errcode: 0, errmsg: 'ok' } }
const FATAL_WECOM = { status: 200, body: { errcode: 93000, errmsg: 'invalid webhook url' } }

{
  const box = sandbox()
  try {
    // ── 断言 1：claim 对 partial 条目允许重进且带 doneChunks ──
    const outbox = createOutbox({ persistPath: box.file })
    const c = outbox.claim({ platform: 'wecom', chatId: 'chat-1', messageId: 'p-claim' })
    ok('claim 新条目：ok:true 且 resumed:false（不是老的「只有 key」形状）',
      c.ok === true && c.resumed === false && Array.isArray(c.doneChunks) && c.doneChunks.length === 0,
      JSON.stringify(c))
    outbox.settle(c.key, { ok: false, code: 'E_X', message: 'half', doneChunks: [0] })
    ok('settle：有片成功且未全成 → 状态是 partial（不是 failed）',
      outbox.get(c.key).status === PARTIAL_STATUS,
      String(outbox.get(c.key).status))
    const again = outbox.claim({ platform: 'wecom', chatId: 'chat-1', messageId: 'p-claim' })
    ok('claim 对 partial 条目：允许重进（ok:true + resumed:true），不是 deduped',
      again.ok === true && again.resumed === true, JSON.stringify(again))
    ok('claim 对 partial 条目：doneChunks 带回 [0]（知道第 0 片发过了）',
      JSON.stringify(again.doneChunks) === '[0]', JSON.stringify(again.doneChunks))
  } finally {
    box.dispose()
  }
}

{
  const box = sandbox()
  try {
    // ── 断言 2：deliver 收口三态各一条 ──
    // (a) 全成功 → sent
    {
      const rig = partialRig(box, 'p-all-ok', OK_WECOM)
      const r = await rig.outbound.deliver(rig.message)
      ok('收口 (a)：全成功 → ok:true + outbound-sent + 队列 sent',
        r.ok === true && r.code === OUTBOUND_CODES.sent &&
        rig.outbound.queue.get(rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-all-ok')).status === 'sent',
        JSON.stringify({ ok: r.ok, code: r.code }))
    }
    // (b) 有片成功 + 有片失败 → partial
    {
      const rig = partialRig(box, 'p-half', [OK_WECOM, FATAL_WECOM])
      const r = await rig.outbound.deliver(rig.message)
      ok('收口 (b)：sentCount>0 且失败 → code=outbound-partial（不是 outbound-failed）',
        r.ok === false && r.code === OUTBOUND_CODES.partial && r.partial === true,
        JSON.stringify({ ok: r.ok, code: r.code, partial: r.partial }))
      ok('收口 (b)：队列状态是 partial、doneChunks=[0]',
        rig.outbound.queue.get(rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-half')).status === PARTIAL_STATUS &&
        JSON.stringify(rig.outbound.queue.get(rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-half')).doneChunks) === '[0]',
        JSON.stringify(rig.outbound.queue.get(rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-half'))))
      ok('收口 (b)：返回值里 sent=1 / unsent=2，能看出「发了一半」',
        r.sent === 1 && r.unsent === 2, JSON.stringify({ sent: r.sent, unsent: r.unsent }))
      ok('收口 (b)：message 里写清「再投一次只会补剩下的」',
        String(r.message).includes('只会补剩下的'), String(r.message).slice(0, 120))
    }
    // (c) 一片都没成功 → failed
    {
      const rig = partialRig(box, 'p-none', FATAL_WECOM)
      const r = await rig.outbound.deliver(rig.message)
      ok('收口 (c)：sentCount===0 且失败 → code=outbound-failed（不是 partial）',
        r.ok === false && r.code === OUTBOUND_CODES.failed && r.partial === false,
        JSON.stringify({ ok: r.ok, code: r.code, partial: r.partial }))
      ok('收口 (c)：队列状态是 failed（终态，不再重进）',
        rig.outbound.queue.get(rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-none')).status === 'failed')
      const retry = await rig.outbound.deliver(rig.message)
      ok('收口 (c)：failed 之后再投是 deduped（一片没发出去，不需要补）',
        retry.code === OUTBOUND_CODES.deduped, JSON.stringify(retry.code))
    }
  } finally {
    box.dispose()
  }
}

{
  const box = sandbox()
  try {
    // ── 断言 3（关键）：重进只补未成功的片 ──
    // 3 片：第 0 片成功、第 1 片失败 → 第二次投递只发 1 次（不是 3 次）
    const rig = partialRig(box, 'p-resume', [OK_WECOM, FATAL_WECOM, OK_WECOM, OK_WECOM])
    const first = await rig.outbound.deliver(rig.message)
    ok('重进前置：第一次是 partial，且已发 1 片',
      first.code === OUTBOUND_CODES.partial && first.sent === 1, JSON.stringify({ code: first.code, sent: first.sent }))
    const before = rig.calls()

    const second = await rig.outbound.deliver(rig.message)
    const delta = rig.calls() - before
    // 3 片的算术：第 0 片已成功 → 重进要补的是第 1、2 两片，所以是 **2 次**，不是 3 次。
    // 契约文字写的是「3 片 / 第 0 片成功第 1 片失败 → 第二次必须 1 次」——
    // 那个 1 只有在「一共 2 片」时才成立，3 片的正确值是 2。判据取语义（只补未成功的），
    // 数字按实际片数算；紧接的一段单独用 2 片场景钉住契约字面的「1 次」。
    ok('重进只补未成功的片：3 片里第 0 片已成功 → 第二次请求 2 次（补第 1、2 片），不是 3 次',
      delta === 2 && delta < 3, String(delta))
    ok('重进不再发第 0 片：sentThisRun === 2（只有第 1、2 片的功，第 0 片被跳过）',
      second.sentThisRun === 2, JSON.stringify({ sentThisRun: second.sentThisRun, sent: second.sent }))
    ok('重进的返回值标了 resumed:true（调用方看得出这是补发）',
      second.resumed === true, String(second.resumed))
    ok('重进时第 0 片在 chunks 里是 skipped 而不是重新发过',
      Array.isArray(second.chunks) && second.chunks.some((c) => c.index === 0 && c.skipped === true),
      JSON.stringify((second.chunks ?? []).map((c) => ({ i: c.index, skipped: c.skipped }))))
  } finally {
    box.dispose()
  }
}


{
  const box = sandbox()
  try {
    // 契约字面那条用一个 **2 片**场景钉住：2 片里第 0 片成功、第 1 片失败 →
    // 重进只补 1 片 = 恰好 1 次请求。3 片场景见上一段（正确值是 2）。
    let call = 0
    const request = async () => {
      call += 1
      if (call === 1) return OK_WECOM
      if (call === 2) return FATAL_WECOM
      return OK_WECOM
    }
    const outbound = createOutbound({
      config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 1500, outboxPath: box.file },
      request,
      sleep: async () => {},
    })
    const message = {
      platform: 'wecom', chatType: 'group', to: 'chat-1',
      text: 'A'.repeat(1400) + 'B'.repeat(1400), // 2800 字节 / 上限 1500 → 2 片
      messageId: 'p-two',
      credential: CREDENTIALS.wecom,
    }
    const first = await outbound.deliver(message)
    ok('2 片场景：第一次是 partial（片 0 成功、片 1 失败）',
      first.code === OUTBOUND_CODES.partial && first.chunkCount === 2 && first.sent === 1,
      JSON.stringify({ code: first.code, chunkCount: first.chunkCount, sent: first.sent }))
    const before = call
    const second = await outbound.deliver(message)
    ok('契约字面那条：2 片里第 0 片成功 → 第二次投递请求次数是 1（不是 2）',
      call - before === 1, String(call - before))
    ok('2 片场景补完后转 sent',
      second.ok === true && outbound.queue.get(outbound.queue.keyOf('wecom', 'chat-1', 'p-two')).status === 'sent',
      JSON.stringify({ ok: second.ok }))
  } finally {
    box.dispose()
  }
}
{
  const box = sandbox()
  try {
    // ── 断言 4：补完后 partial → sent；补失败仍是 partial ──
    // 片0 成功 / 片1 失败 → 重进补片1、片2 成功
    const rig = partialRig(box, 'p-finish', [OK_WECOM, FATAL_WECOM, OK_WECOM, OK_WECOM])
    await rig.outbound.deliver(rig.message)
    const key = rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-finish')
    ok('补完前置：状态是 partial', rig.outbound.queue.get(key).status === PARTIAL_STATUS)
    const done = await rig.outbound.deliver(rig.message)
    ok('全部补完后状态从 partial 转 sent',
      done.ok === true && done.code === OUTBOUND_CODES.sent && rig.outbound.queue.get(key).status === 'sent',
      JSON.stringify({ ok: done.ok, code: done.code, status: rig.outbound.queue.get(key).status }))
    ok('补完后 doneChunks 是全集 [0,1,2]（跨轮次累加，不是只记本轮）',
      JSON.stringify(rig.outbound.queue.get(key).doneChunks) === '[0,1,2]',
      JSON.stringify(rig.outbound.queue.get(key).doneChunks))
    ok('补完后再投一次是 deduped（sent 是终态）',
      (await rig.outbound.deliver(rig.message)).code === OUTBOUND_CODES.deduped)
  } finally {
    box.dispose()
  }
}

{
  const box = sandbox()
  try {
    // 补失败仍 partial，不退回 failed
    // 片0 成功 / 片1 失败 → 重进补片1 又失败
    const rig = partialRig(box, 'p-still', [OK_WECOM, FATAL_WECOM, FATAL_WECOM, FATAL_WECOM])
    await rig.outbound.deliver(rig.message)
    const key = rig.outbound.queue.keyOf('wecom', 'chat-1', 'p-still')
    const again = await rig.outbound.deliver(rig.message)
    ok('补失败仍是 partial（不退回 failed —— 否则剩下的片永远补不上）',
      again.code === OUTBOUND_CODES.partial && rig.outbound.queue.get(key).status === PARTIAL_STATUS,
      JSON.stringify({ code: again.code, status: rig.outbound.queue.get(key).status }))
    ok('补失败后 doneChunks 仍保留 [0]（第 0 片不会因为这次失败被忘掉）',
      JSON.stringify(rig.outbound.queue.get(key).doneChunks) === '[0]',
      JSON.stringify(rig.outbound.queue.get(key).doneChunks))
    // 再补一次，这次成功 → sent。
    // 注意 rig 的响应序列是 [OK, FATAL, FATAL, FATAL...]，也就是往后每次都失败；
    // 所以这里换一个「失败一次之后全成功」的 rig 来验「补完转 sent」，
    // 而不是让同一条序列继续跑 —— 否则验的是「一直失败」，不是「补完」。
    const cap = sandbox()
    try {
      let call2 = 0
      const request2 = async () => {
        call2 += 1
        if (call2 === 2) return FATAL_WECOM  // 只有第一次投递的第 1 片失败
        return OK_WECOM
      }
      const ob2 = createOutbound({
        config: { enabled: true, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 1300, outboxPath: cap.file },
        request: request2,
        sleep: async () => {},
      })
      const msg2 = { ...rig.message, messageId: 'p-still-2' }
      const r1 = await ob2.deliver(msg2)
      ok('补失败后仍是 partial 的前置：第一次是 partial', r1.code === OUTBOUND_CODES.partial, String(r1.code))
      const r2 = await ob2.deliver(msg2)
      ok('再补一次成功后转 sent',
        r2.ok === true && r2.code === OUTBOUND_CODES.sent &&
        ob2.queue.get(ob2.queue.keyOf('wecom', 'chat-1', 'p-still-2')).status === 'sent',
        JSON.stringify({ ok: r2.ok, code: r2.code }))
      ok('补完那次只发了剩下的 2 片（第 0 片没重发）', r2.sentThisRun === 2, String(r2.sentThisRun))
    } finally {
      cap.dispose()
    }
  } finally {
    box.dispose()
  }
}

{
  const box = sandbox()
  try {
    // ── 断言 5：partial 必须落盘，重启后仍能重进 ──
    const outbox = createOutbox({ persistPath: box.file })
    const c = outbox.claim({ platform: 'wecom', chatId: 'chat-1', messageId: 'p-persist' })
    outbox.settle(c.key, { ok: false, code: 'E_X', message: 'half', doneChunks: [0, 2] })
    ok('落盘前置：状态 partial、doneChunks=[0,2]',
      outbox.get(c.key).status === PARTIAL_STATUS && JSON.stringify(outbox.get(c.key).doneChunks) === '[0,2]',
      JSON.stringify(outbox.get(c.key)))

    // 模拟重启：新实例（内存表空，只剩盘上那份）
    const restarted = createOutbox({ persistPath: box.file })
    const again = restarted.claim({ platform: 'wecom', chatId: 'chat-1', messageId: 'p-persist' })
    ok('重启后 claim 同 key：仍是可重进（resumed:true），不是 deduped',
      again.ok === true && again.resumed === true, JSON.stringify(again))
    ok('重启后 doneChunks 仍是 [0,2]（partial 的状态与已成功片都落盘了）',
      JSON.stringify(again.doneChunks) === '[0,2]', JSON.stringify(again.doneChunks))
  } finally {
    box.dispose()
  }
}

{
  const box = sandbox()
  try {
    // ── 断言 6：三个方法都 try/catch，抛不许穿成 500 ──
    // (a) claim 抛：换一个会抛的 queue（模拟磁盘满在最外层）
    const throwingClaim = {
      claim: () => { throw new Error('ENOSPC: no space left on device') },
      settle: () => {},
      forget: () => {},
    }
    let threw = false
    let result = null
    try {
      result = await deliverOnce({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'hi', messageId: 'q1', credential: CREDENTIALS.wecom },
        { queue: throwingClaim })
    } catch {
      threw = true
    }
    ok('claim 抛：deliver 不抛（抛了就变 500，而「发不出去」不是 500）', threw === false, String(threw))
    ok('claim 抛：deliver 返回结构化失败（ok:false + 稳定 code）',
      result !== null && result.ok === false && typeof result.code === 'string' && result.code.startsWith('outbound-'),
      JSON.stringify(result && { ok: result.ok, code: result.code }))

    // (b) settle 抛：ok:false，且 message 说清「发送可能已发生」
    const throwingSettle = {
      claim: () => ({ ok: true, key: 'k1', resumed: false, doneChunks: [] }),
      settle: () => { throw new Error('EACCES: permission denied') },
      forget: () => {},
    }
    const settleRes = await deliverOnce({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'hi', messageId: 'q2', credential: CREDENTIALS.wecom },
      { queue: throwingSettle, request: async () => OK_WECOM, sleep: async () => {} })
    ok('settle 抛：deliver 不抛且 ok:false（不是 ok:true —— 否则调用方以为处理完了）',
      settleRes.ok === false, JSON.stringify({ ok: settleRes.ok }))
    ok('settle 抛：code 是 outbound-settle-failed（可归因）',
      settleRes.code === 'outbound-settle-failed', String(settleRes.code))
    ok('settle 抛：message 里写明「发送可能已发生，要人工核对」',
      String(settleRes.message).includes('可能已经发生') && String(settleRes.message).includes('人工核对'),
      String(settleRes.message).slice(0, 160))
    ok('settle 抛：resumeUnsafe=true（明确告诉调用方别再自动重发）',
      settleRes.resumeUnsafe === true, String(settleRes.resumeUnsafe))

    // ── (b') 关键补充：deliver 自己那层 try 必须被测到 ──
    //
    // (b) 用的是 `settle: () => { throw }`，但这个抛会被 queue.js 的 guardMethod
    // 吞成 `{ok:false}` 返回值 —— 也就是说 (b) 验的是 **queue 的防御**，
    // deliver 里那层 try/catch 其实没被触达（插桩实测：删掉 deliver 的 try，(b) 全绿）。
    //
    // 真实生产路径是**返回值**不是异常：createOutbox 的 settle 在落盘失败时
    // 返回 `{ok:false, status:'write-failed'}`。所以要另外构造一个「不抛、
    // 但如实返回写失败」的 queue，验 deliver 认得出这个返回值。
    const writeFailQueue = {
      claim: () => ({ ok: true, key: 'k3', resumed: false, doneChunks: [] }),
      // 不抛，如实说写不进去 —— 这是 createOutbox 的真实形状
      settle: () => ({ ok: false, status: 'write-failed', message: '幂等表写不进去（ENOSPC）：**这一片的发送可能已经发生**，幂等记录没落盘，请人工核对后再决定是否重发。' }),
      forget: () => {},
    }
    const wfRes = await deliverOnce({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'hi', messageId: 'q4', credential: CREDENTIALS.wecom },
      { queue: writeFailQueue, request: async () => OK_WECOM, sleep: async () => {} })
    ok('settle 返回 ok:false（不抛、如实报写失败）：deliver 认得出，返回 ok:false',
      wfRes.ok === false, JSON.stringify({ ok: wfRes.ok }))
    ok('settle 返回 ok:false：code 是 outbound-settle-failed',
      wfRes.code === 'outbound-settle-failed', String(wfRes.code))
    ok('settle 返回 ok:false：把 queue 给的原话带出来（不自己编一句）',
      String(wfRes.message).includes('人工核对'), String(wfRes.message).slice(0, 120))

    // (c) 只实现 claim 的 queue：返回 no-queue 而不是抛
    const onlyClaim = { claim: () => ({ ok: true, key: 'k2' }) }
    let threw2 = false
    let res2 = null
    try {
      res2 = await deliverOnce({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'hi', messageId: 'q3', credential: CREDENTIALS.wecom },
        { queue: onlyClaim })
    } catch {
      threw2 = true
    }
    ok('只实现 claim 的 queue：deliver 不抛（三个方法缺任一都在发之前拒掉）', threw2 === false, String(threw2))
    ok('只实现 claim 的 queue：返回 outbound-no-queue 且列出缺哪几个',
      res2 !== null && res2.code === OUTBOUND_CODES.noQueue &&
      Array.isArray(res2.missing) && res2.missing.includes('settle') && res2.missing.includes('forget'),
      JSON.stringify(res2 && { code: res2.code, missing: res2.missing }))
    ok('只实现 claim 的 queue：一个请求都没发（是「发之前」拒的，不是发了一半才拒）',
      res2.sent === 0, String(res2.sent))
  } finally {
    box.dispose()
  }
}

{
  // ── 断言 7：outbound 关着时不许发（回归：partial 改动没破坏关闭闸） ──
  const box = sandbox()
  try {
    let calls = 0
    const ob = createOutbound({
      config: { enabled: false, maxAttempts: 1, baseDelayMs: 0, chunkBytes: 1300, outboxPath: box.file },
      request: async () => { calls += 1; return OK_WECOM },
    })
    const r = await ob.deliver({ platform: 'wecom', chatType: 'group', to: 'chat-1', text: 'x'.repeat(3000), messageId: 'off-1', credential: CREDENTIALS.wecom })
    ok('关闭态仍返回 outbound-disabled 且零请求（partial 改动没动关闭闸）',
      r.code === OUTBOUND_GATE_CODES.disabled && calls === 0, JSON.stringify({ code: r.code, calls }))
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ⑨ 真跨进程：A 进程写盘退出，B 进程重新构造 queue 仍 deduped
// ─────────────────────────────────────────────────────────────────────────────

section('⑨ 跨进程幂等：两个独立 node 进程，不是同进程两实例')

{
  const box = sandbox()
  try {
    // 为什么要真起两个进程：同进程 new 两个 createOutbox 也能「看起来持久化」——
    // 因为第一次写盘、第二次读盘，中间没有任何进程边界，测不出
    // 「进程退出时数据真的落盘了没有」。t22 那次已经踩过这个坑。
    //
    // 做法：写一段小脚本到临时目录，分别以 A / B 角色跑。
    //   A：claim + settle（真实写盘）后退出
    //   B：新进程、新实例，claim 同一 messageId，打印结果
    const script = join(box.dir, 'probe.mjs')
    writeFileSync(script, `
const { createOutbox } = await import(${JSON.stringify(join(PKG, 'src', 'im', 'outbound', 'queue.js'))})
const file = process.argv[2]
const role = process.argv[3]
const outbox = createOutbox({ persistPath: file })
const spec = { platform: 'wecom', chatId: 'chat-1', messageId: 'proc-1' }
if (role === 'A') {
  const c = outbox.claim(spec)
  outbox.settle(c.key, { ok: true, code: '0', message: 'ok', doneChunks: [0] })
  process.stdout.write(JSON.stringify({ role, claimed: c.ok, status: outbox.get(c.key).status }))
} else {
  const c = outbox.claim(spec)
  process.stdout.write(JSON.stringify({ role, ok: c.ok, code: c.code ?? null, resumed: c.resumed ?? false, entries: outbox.size() }))
}
`, 'utf8')

    const run = (role) => execFileSync(process.execPath, [script, box.file, role], { encoding: 'utf8' })

    const a = JSON.parse(run('A'))
    ok('跨进程 A：进程内 claim 成功并 settle 成 sent', a.claimed === true && a.status === 'sent', JSON.stringify(a))
    ok('跨进程 A：退出前文件已落盘', existsSync(box.file), box.file)

    const b = JSON.parse(run('B'))
    ok('跨进程 B（新进程、新实例）：同 messageId 是 deduped，不是重新发',
      b.ok === false && b.code === 'deduped', JSON.stringify(b))
    ok('跨进程 B：读到了 A 写的那条（entries ≥ 1，说明真的从盘上载入）',
      b.entries >= 1, JSON.stringify(b))

    // partial 的跨进程：A 留一条 partial，B 应该能重进并看到 doneChunks
    const script2 = join(box.dir, 'probe2.mjs')
    writeFileSync(script2, `
const { createOutbox } = await import(${JSON.stringify(join(PKG, 'src', 'im', 'outbound', 'queue.js'))})
const file = process.argv[2]
const role = process.argv[3]
const outbox = createOutbox({ persistPath: file })
const spec = { platform: 'wecom', chatId: 'chat-1', messageId: 'proc-2' }
if (role === 'A') {
  const c = outbox.claim(spec)
  outbox.settle(c.key, { ok: false, code: 'E_X', message: 'half', doneChunks: [0, 2] })
  process.stdout.write(JSON.stringify({ status: outbox.get(c.key).status }))
} else {
  const c = outbox.claim(spec)
  process.stdout.write(JSON.stringify({ ok: c.ok, resumed: c.resumed ?? false, doneChunks: c.doneChunks ?? [] }))
}
`, 'utf8')
    const a2 = JSON.parse(execFileSync(process.execPath, [script2, box.file, 'A'], { encoding: 'utf8' }))
    ok('跨进程 partial：A 进程留下 partial 状态', a2.status === PARTIAL_STATUS, JSON.stringify(a2))
    const b2 = JSON.parse(execFileSync(process.execPath, [script2, box.file, 'B'], { encoding: 'utf8' }))
    ok('跨进程 partial：B 进程能重进（resumed:true），不是 deduped',
      b2.ok === true && b2.resumed === true, JSON.stringify(b2))
    ok('跨进程 partial：B 读到的 doneChunks 是 [0,2]（已成功片跟着落盘）',
      JSON.stringify(b2.doneChunks) === '[0,2]', JSON.stringify(b2.doneChunks))
  } finally {
    box.dispose()
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 汇总
// ─────────────────────────────────────────────────────────────────────────────

// ═════════════════════════════════════════════════════════════════════════════
// 凭据链路：必须从**环境变量**出发，不能测试自己造对象
// ═════════════════════════════════════════════════════════════════════════════
//
// ## 为什么单独一段，而且是这一轮最重要的一段
//
// 早先本套件 116 条全绿，但五平台在真实部署里**一条也发不出去** ——
// 因为测试自己造 `CREDENTIALS.wecom = {...}` 直接调 handler，
// 绕过了「凭据从哪来」这一环，而那一环恰好是全链路唯一无法在单元测试里伪造的。
//
// R1 的复审原话：「116 条全绿是因为测试自己造凭据直接调 handler」。
//
// 所以这一段**必须从 `process.env` 形状的对象出发**，中间不许跳步：
//   环境变量 → credentialsFromEnv() → handler → adapter → request
// 每一步都断言，任何一步断掉都红。
//
// 反向插桩：把 src/web/index.js 的 `credentials: credentialsFromEnv(process.env)`
// 删掉，最后那条「装配处真的传了」必须红。

section('凭据链路（从环境变量到真发送，中间不跳步）')

{
  const { credentialsFromEnv, describeCredentials, CREDENTIAL_ENV } = await import('../src/im/outbound/credentials.js')

  // ① 空环境：一个平台都不该出现（不是给空串）。
  const empty = credentialsFromEnv({})
  ok('凭据：空环境 → 空对象（不是给一堆空串）',
    Object.keys(empty).length === 0, JSON.stringify(empty))

  // ② 有值：只在结果里出现配了的平台。
  const partial = credentialsFromEnv({
    DSH_IM_WECOM_KEY: 'wc-key-1',
    DSH_IM_FEISHU_TOKEN: 'fs-token-1',
    DSH_IM_QQ_TOKEN: '   ',  // 纯空白当没配
  })
  ok('凭据：配了的平台出现，纯空白当没配',
    partial.wecom?.key === 'wc-key-1'
    && partial.feishu?.tenantAccessToken === 'fs-token-1'
    && partial.qq === undefined,
    JSON.stringify(partial))

  // ③ 字段名必须与 adapter 读的一致 —— 这条最容易错位且最难发现。
  //
  // 判据不写「字段名等于某字符串」，而写「adapter 真的认这个字段」：
  // 造一份凭据喂给真 adapter，看它是否还报「没有 token」。
  const wecomMod = await import('../src/im/outbound/adapters/wecom.js')
  const built = wecomMod.buildPayload('hi', { chatType: 'group', to: 'g1', credential: partial.wecom })
  ok('凭据：wecom 的字段名被真 adapter 认（不报缺 key）',
    built?.ok === true, JSON.stringify(built).slice(0, 160))

  const feishuMod = await import('../src/im/outbound/adapters/feishu.js')
  const builtFs = feishuMod.buildPayload('hi', { chatType: 'p2p', to: 'u1', credential: partial.feishu })
  ok('凭据：feishu 的字段名被真 adapter 认（不报缺 token）',
    builtFs?.ok === true, JSON.stringify(builtFs).slice(0, 160))

  // ④ 人话报告只报有无，不回显值 —— 它会进日志。
  const desc = describeCredentials(partial)
  const descText = JSON.stringify(desc)
  ok('凭据：人话报告列出了已配平台',
    desc.configured.includes('wecom') && desc.configured.includes('feishu'),
    descText)
  ok('凭据：人话报告绝不回显凭据值',
    !descText.includes('wc-key-1') && !descText.includes('fs-token-1'), descText)
  ok('凭据：六个平台全部登记在 CREDENTIAL_ENV 里',
    Object.keys(CREDENTIAL_ENV).length === 6, Object.keys(CREDENTIAL_ENV).join(','))

  // ⑤ 端到端：环境变量 → handler → 真 request。
  //
  // 这一段是关键。前面几条都可能「函数对了但没人调」，只有这条证明整条链通。
  const outboundMod = await import('../src/im/outbound/index.js')
  const handlerMod = await import('../src/web/handlers/im-outbound.js')
  const sent = []
  const outbound = outboundMod.createOutbound({
    config: { enabled: true },
    request: async (spec) => { sent.push(spec); return { ok: true, status: 200, body: '{"code":0}' } },
  })
  const envCreds = credentialsFromEnv({ DSH_IM_FEISHU_TOKEN: 'fs-e2e-token' })
  const handler = handlerMod.imOutboundRoute({ outbound, credentials: envCreds })
  const res = { status: 0, body: '', writeHead(s) { this.status = s }, setHeader() {}, getHeader() {}, end(t) { this.body += t }, write(t) { this.body += t } }
  const req = {
    method: 'POST',
    url: '/api/dsh-butler/im/outbound',
    headers: { host: '127.0.0.1:55864' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ platform: 'feishu', to: 'u1', chatType: 'p2p', text: 'hi', messageId: 'cred-e2e-1' }))
    },
  }
  await handler(req, res)
  ok('凭据端到端：环境变量 → handler → 真 request 被调到',
    sent.length >= 1, 'request 次数=' + sent.length + ' status=' + res.status)

  // ⑥ 装配处真的把凭据传进去了（读源码，不走自造对象）。
  //
  // 这一条替代不了 ⑤，⑤ 也替代不了它：
  //   ⑤ 证明「有凭据时 handler 能工作」
  //   ⑥ 证明「装配处真的给了凭据」
  // 只有两条都在，才排除「handler 好但没人给它凭据」。
  const webIndexSrc = readFileSync(join(PKG, 'src', 'web', 'index.js'), 'utf8')
  ok('凭据装配：src/web/index.js 真的用 credentialsFromEnv(process.env) 传了凭据',
    /imOutboundRoute\(\{[\s\S]{0,300}?credentials:\s*credentialsFromEnv\(process\.env\)/.test(webIndexSrc),
    (webIndexSrc.match(/imOutboundRoute\(\{[\s\S]{0,300}?\}\)/) ?? ['（没找到调用）'])[0].replace(/\s+/g, ' '))
}

console.log(lines.join('\n'))
console.log('')
console.log(`${passed}/${passed + failed} 通过`)
process.exit(failed === 0 ? 0 : 1)
