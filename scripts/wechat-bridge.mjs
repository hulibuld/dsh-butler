#!/usr/bin/env node
/**
 * dsh-butler × 企业微信群机器人 companion 桥（t6）。
 *
 * 形态照 ~/douyin/one-video.mjs：单文件、node 直跑、零依赖、不监听端口、不加定时器、
 * 不落盘、不新开存储。一次运行只做一件事：把 /butler 的 digest / needsYou 投影拼成一条
 * markdown，推给企业微信群机器人官方 webhook；带 --dry-run 时只打印 payload，一个字节都不发。
 *
 * 用法：
 *   node scripts/wechat-bridge.mjs --webhook https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=KEY --once --input snapshot.json
 *   node scripts/wechat-bridge.mjs --webhook ... --dry-run --input snapshot.json   # 不发请求，只打 payload
 *   cat snapshot.json | node scripts/wechat-bridge.mjs --webhook ... --once --input -
 *
 * 来源注释（借了什么，逐条可查；无第三方依赖，逻辑全部内联）：
 *   1) payload 形状 —— @agentor/chat-wecom@0.1.3（dist/index.mjs，WeComWebhookChannel.sendMarkdown）：
 *      POST /cgi-bin/webhook/send?key=KEY，body = { msgtype: 'markdown', markdown: { content } }。
 *      同一份源码里每个 channel 的构造参数都接受注入的 fetch —— 本桥照此把请求函数做成可注入参数
 *      （deps.request），测试据此断言 dry-run 时调用次数为 0，而不是靠一句自述。
 *   2) 成败判据 —— @wecom/wecom-openclaw-plugin@2026.10.30（dist/src/agent/api-client.js:130、
 *      dist/src/message-sender.js）：只有 errcode === 0 才算发出去，其它一律失败，不因为 HTTP 200
 *      就认为成功。本桥据此返回 E_WECOM_ERRCODE，把 errcode / errmsg 原样带出。
 *   3) 内容上限 4096 字节 —— 企业微信群机器人 markdown 消息的官方限制（「群机器人配置说明」），
 *      落地为 clampBytes()：超了按 UTF-8 字节裁断并补一行截断说明，不发半截乱码。
 *
 * 个人微信分支：默认关闭，且本桥不内置任何实现。未加 --unsafe-personal 直接拒（E_PERSONAL_UNSAFE，
 * 消息里写明风险）；加了也只打印风险声明并拒（E_PERSONAL_NO_HOOK）——不代任何人接第三方 hook。
 *
 * 只读纪律：本桥不自己翻工单库（那会触碰存储），数据一律由 --input 传入 /butler 的快照 JSON。
 */

import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { fileURLToPath } from 'node:url'

/** 企业微信 markdown 消息正文上限（字节）。 */
export const MAX_CONTENT_BYTES = 4096

const WECOM_HOST = 'qyapi.weixin.qq.com'
const WECOM_PATH = '/cgi-bin/webhook/send'

const USAGE = [
  '用法：node scripts/wechat-bridge.mjs --webhook <url> (--once | --dry-run) [--input <file|->]',
  '',
  '  --webhook <url>    企业微信群机器人 webhook，必须是 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…',
  '  --once             发一次就退出（本桥不驻留，没有定时器）',
  '  --dry-run          只拼 payload 并打印，不发任何请求',
  '  --input <file|->   /butler 快照 JSON（数组，或 { workOrders: [...] }）；- 表示读 stdin',
  '  --personal         个人微信通道（默认关闭；必须再加 --unsafe-personal）',
  '  --unsafe-personal  显式承担风险后进入个人微信分支，并打印风险声明',
].join('\n')

/** 个人微信通道的风险声明，只在显式 --unsafe-personal 时打印。 */
export const PERSONAL_RISK_NOTICE = [
  '风险声明（个人微信通道）：个人微信没有官方 bot API。',
  '第三方 hook 靠非官方协议收发消息，可能导致账号被限制或封禁、聊天内容经第三方服务器中转、',
  '协议随时失效而桥突然不通。本桥不内置任何第三方 hook 实现，也不代你承担这些后果。',
].join('')

/**
 * 解析 argv。`--flag value` 与 `--flag=value` 都吃；缺值记进 problems，不静默当空。
 *
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  const args = {
    webhook: '',
    input: '',
    dryRun: false,
    once: false,
    personal: false,
    unsafePersonal: false,
    help: false,
    problems: [],
  }
  const list = Array.isArray(argv) ? argv.map((item) => String(item ?? '')) : []
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index]
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    const flag = eq > 0 ? token.slice(0, eq) : token
    const inline = eq > 0 ? token.slice(eq + 1) : undefined
    const takeValue = () => {
      if (inline !== undefined) return inline
      const next = list[index + 1]
      if (next === undefined || next.startsWith('--')) {
        args.problems.push(`${flag} 缺值`)
        return ''
      }
      index += 1
      return next
    }
    switch (flag) {
      case '--webhook':
        args.webhook = takeValue()
        break
      case '--input':
        args.input = takeValue()
        break
      case '--dry-run':
        args.dryRun = true
        break
      case '--once':
        args.once = true
        break
      case '--personal':
        args.personal = true
        break
      case '--unsafe-personal':
        args.personal = true
        args.unsafePersonal = true
        break
      case '--help':
      case '-h':
        args.help = true
        break
      default:
        args.problems.push(`不认识的参数：${token}`)
    }
  }
  return args
}

/**
 * 校验 webhook 形状：只认企业微信官方群机器人端点，别的一律拒。
 *
 * @param {string} raw
 * @returns {{ ok: true, url: string } | { ok: false, code: string, message: string }}
 */
export function normalizeWebhook(raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '') {
    return {
      ok: false,
      code: 'E_NO_WEBHOOK',
      message: '缺 --webhook：企业微信群机器人 webhook 必填，形如 https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=xxxx',
    }
  }
  let url
  try {
    url = new URL(text)
  } catch {
    return { ok: false, code: 'E_BAD_WEBHOOK', message: `--webhook 不是合法 URL：${text}` }
  }
  if (url.protocol !== 'https:') {
    return { ok: false, code: 'E_BAD_WEBHOOK', message: `--webhook 必须是 https（企业微信不接受明文 http）：${text}` }
  }
  if (url.hostname !== WECOM_HOST) {
    return { ok: false, code: 'E_BAD_WEBHOOK', message: `--webhook 主机必须是 ${WECOM_HOST}，收到 ${url.hostname}` }
  }
  if (url.pathname !== WECOM_PATH) {
    return { ok: false, code: 'E_BAD_WEBHOOK', message: `--webhook 路径必须是 ${WECOM_PATH}，收到 ${url.pathname}` }
  }
  if (!url.searchParams.get('key')) {
    return { ok: false, code: 'E_BAD_WEBHOOK', message: '--webhook 缺 key 查询参数（群机器人 webhook 地址里那段 key）' }
  }
  return { ok: true, url: url.toString() }
}

/** 时间只用来标一行，取 ISO 切片，不引 locale。 */
function formatTime(now) {
  const ms = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const iso = new Date(ms).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`
}

/**
 * 一张单翻成一句人话。优先用 /butler 已经算好的 digest（同一份措辞不给用户看两遍）。
 *
 * @param {object} item
 */
export function digestOf(item = {}) {
  const given = typeof item.digest === 'string' ? item.digest.trim() : ''
  if (given !== '') return given
  const status =
    typeof item.humanStatus === 'string' && item.humanStatus !== ''
      ? item.humanStatus
      : typeof item.status === 'string' && item.status !== ''
        ? item.status
        : '未知状态'
  const goal = typeof item.goal === 'string' && item.goal.trim() !== '' ? item.goal.trim() : '（没有目标句）'
  const short = goal.length > 24 ? `${goal.slice(0, 24)}…` : goal
  return `${status}：${short}`
}

/**
 * 按 UTF-8 字节裁断（企业微信按字节限长，按字符数算会超）。
 *
 * @param {string} text
 * @param {number} maxBytes
 */
export function clampBytes(text, maxBytes = MAX_CONTENT_BYTES) {
  const source = typeof text === 'string' ? text : String(text ?? '')
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return source
  const marker = '\n…（内容过长已截断）'
  const room = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'))
  let out = ''
  let used = 0
  for (const char of source) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > room) break
    out += char
    used += size
  }
  return `${out}${marker}`
}

/**
 * 拼企业微信群机器人 markdown 消息。只带 msgtype 与 markdown 两个键——
 * 多塞字段会被服务端按未知字段处理，形状照官方最小集来。
 *
 * @param {{ workOrders?: object[], now?: number, limit?: number }} [input]
 */
export function buildPayload(input = {}) {
  const workOrders = Array.isArray(input.workOrders) ? input.workOrders : []
  const items = workOrders.filter((item) => item && typeof item === 'object')
  const limit = Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : 8
  const needs = items.filter((item) => item.needsYou === true)
  const stalled = items.filter((item) => item.stalled === true)
  const lines = []
  lines.push('## dsh-butler 工单摘要')
  lines.push(`> ${formatTime(input.now)} · 共 ${items.length} 张单，等你动手 ${needs.length} 张，卡住 ${stalled.length} 张`)
  lines.push('**等你动手**')
  if (needs.length === 0) {
    lines.push('- 没有，都在跑')
  } else {
    for (const item of needs.slice(0, limit)) lines.push(`- ${digestOf(item)}`)
    if (needs.length > limit) lines.push(`- …另有 ${needs.length - limit} 张没列`)
  }
  if (stalled.length > 0) {
    lines.push('**卡住了（超 24 小时没动静）**')
    for (const item of stalled.slice(0, limit)) lines.push(`- ${digestOf(item)}`)
    if (stalled.length > limit) lines.push(`- …另有 ${stalled.length - limit} 张没列`)
  }
  return { msgtype: 'markdown', markdown: { content: clampBytes(lines.join('\n'), MAX_CONTENT_BYTES) } }
}

/**
 * 默认请求实现：只用 node 内置 https，不引依赖。
 * 解析得出来就返回 {status, body}，解析不出来把原文放 body，交给上层判。
 */
export function defaultRequest({ url, method = 'POST', body, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(String(url))
    const text = typeof body === 'string' ? body : JSON.stringify(body ?? {})
    const req = httpsRequest(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(text, 'utf8'),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(raw)
          } catch {
            parsed = raw
          }
          resolve({ status: res.statusCode, body: parsed })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('请求超时')))
    req.on('error', reject)
    req.end(text)
  })
}

function errorText(error) {
  if (error === undefined || error === null) return '未知错误'
  if (typeof error === 'string') return error
  return String(error.message ?? error)
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function failInput(message) {
  return { ok: false, code: 'E_INPUT', exitCode: 2, message }
}

/**
 * 读工单快照。只读文件/stdin，不碰工单库（碰了就是新增存储 + 写盘风险）。
 *
 * @param {{ input?: string }} args
 */
export function loadWorkOrders(args = {}) {
  const input = typeof args.input === 'string' ? args.input.trim() : ''
  if (input === '') {
    return failInput(
      '缺 --input：本桥只读，不自己去翻工单库。请把 /butler 的快照 JSON 传进来（--input snapshot.json，或 --input - 读 stdin）。',
    )
  }
  let raw
  try {
    raw = input === '-' ? readFileSync(0, 'utf8') : readFileSync(input, 'utf8')
  } catch (error) {
    return failInput(`读不到 --input 指定的快照（${input}）：${errorText(error)}`)
  }
  const parsed = safeJson(raw)
  if (parsed === null) return failInput(`--input 的内容不是合法 JSON（${input}）`)
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.workOrders)
      ? parsed.workOrders
      : Array.isArray(parsed.orders)
        ? parsed.orders
        : null
  if (list === null) return failInput('--input 的 JSON 既不是数组，也没有 workOrders / orders 数组')
  return { ok: true, workOrders: list, source: input }
}

/**
 * 跑一次桥。所有失败都返回结构化对象，绝不抛。
 *
 * @param {string[]} argv
 * @param {{ request?: Function, now?: number | (() => number) }} [deps] request 可注入，dry-run 断言靠它
 */
export async function runCli(argv = [], deps = {}) {
  const args = parseArgs(argv)
  const now = typeof deps.now === 'function' ? deps.now() : typeof deps.now === 'number' ? deps.now : Date.now()

  if (args.help) return { ok: true, code: 'E_HELP', exitCode: 0, message: USAGE }

  if (args.personal && !args.unsafePersonal) {
    return {
      ok: false,
      code: 'E_PERSONAL_UNSAFE',
      exitCode: 2,
      riskNotice: PERSONAL_RISK_NOTICE,
      message: `拒绝：个人微信通道默认关闭。个人微信没有官方 bot API，第三方 hook 属非官方手段，账号被封、消息经第三方中转、协议失效都要你自担；要进这条分支必须显式加 --unsafe-personal。${PERSONAL_RISK_NOTICE}`,
    }
  }
  if (args.problems.length > 0) {
    return { ok: false, code: 'E_USAGE', exitCode: 2, message: `参数有问题：${args.problems.join('；')}` }
  }
  if (!args.once && !args.dryRun) {
    return {
      ok: false,
      code: 'E_USAGE',
      exitCode: 2,
      message: '本桥不驻留：要么 --once 发一次，要么 --dry-run 只打 payload。没有监听、没有定时器、没有循环。',
    }
  }

  let webhook = { ok: true, url: '' }
  if (!args.personal) {
    webhook = normalizeWebhook(args.webhook)
    if (!webhook.ok) return { ok: false, code: webhook.code, exitCode: 2, message: webhook.message }
  }

  const loaded = loadWorkOrders(args)
  if (!loaded.ok) return loaded
  const payload = buildPayload({ workOrders: loaded.workOrders, now })

  if (args.personal && !args.dryRun) {
    return {
      ok: false,
      code: 'E_PERSONAL_NO_HOOK',
      exitCode: 2,
      payload,
      riskNotice: PERSONAL_RISK_NOTICE,
      message: `已按 --unsafe-personal 打印风险声明，但本桥不内置任何第三方 hook 实现（默认关闭是硬约束）。要接个人微信请自备 hook；官方通道请改用企业微信群机器人。${PERSONAL_RISK_NOTICE}`,
    }
  }

  if (args.dryRun) {
    return {
      ok: true,
      sent: false,
      dryRun: true,
      code: 'E_DRY_RUN',
      exitCode: 0,
      payload,
      source: loaded.source,
      riskNotice: args.personal ? PERSONAL_RISK_NOTICE : undefined,
      message: `dry-run：没有发出任何请求。\n${payload.markdown.content}`,
    }
  }

  const request = typeof deps.request === 'function' ? deps.request : defaultRequest
  let response
  try {
    response = await request({ url: webhook.url, method: 'POST', body: payload })
  } catch (error) {
    return { ok: false, code: 'E_HTTP', exitCode: 3, payload, message: `发送失败（传输层）：${errorText(error)}` }
  }

  const rawBody = response && typeof response === 'object' && response.body !== undefined ? response.body : response
  const parsed = typeof rawBody === 'string' ? safeJson(rawBody) : rawBody
  const errcode = parsed && typeof parsed === 'object' ? parsed.errcode : undefined
  const errmsg = parsed && typeof parsed === 'object' && parsed.errmsg !== undefined ? String(parsed.errmsg) : ''
  if (errcode !== 0) {
    return {
      ok: false,
      code: 'E_WECOM_ERRCODE',
      exitCode: 3,
      payload,
      errcode: errcode === undefined ? null : errcode,
      errmsg,
      message: `企业微信拒收：errcode=${errcode === undefined ? '缺失' : errcode} errmsg=${errmsg === '' ? '（空）' : errmsg}`,
    }
  }
  return { ok: true, sent: true, code: 'E_SENT', exitCode: 0, payload, errcode: 0, errmsg: errmsg === '' ? 'ok' : errmsg, message: `已推送：errcode=0 errmsg=${errmsg === '' ? 'ok' : errmsg}` }
}

function isEntryPoint() {
  const entry = process.argv[1]
  if (entry === undefined || entry === '') return false
  try {
    const self = fileURLToPath(import.meta.url)
    return self === entry || self.endsWith(entry)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  const result = await runCli(process.argv.slice(2))
  const head = result.ok ? '' : `[${result.code}] `
  process.stdout.write(`${head}${result.message ?? ''}\n`)
  process.exitCode = typeof result.exitCode === 'number' ? result.exitCode : result.ok ? 0 : 2
}
