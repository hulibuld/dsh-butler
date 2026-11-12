/**
 * t6：企业微信群机器人 companion 桥的断言。
 *
 * 跑法：node tests/suite-wechat.mjs（也挂在 tests/smoke.mjs 的 SUITES 里）
 * 纪律：所有可能走到「发送」的断言都注入打桩请求函数（deps.request），只数调用次数与收到的
 * payload；defaultRequest 一次都碰不到，所以整套跑完零真实网络请求。最后一条断言就是把这件
 * 事量化：全套只发生 3 次请求，且全部落在打桩函数上。
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_CONTENT_BYTES,
  buildPayload,
  normalizeWebhook,
  parseArgs,
  runCli,
} from '../scripts/wechat-bridge.mjs'

let total = 0
let failed = 0
const lines = []

function ok(name, condition, detail) {
  total += 1
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** 打桩请求函数：记账每一次调用，可指定返回值或抛错。 */
let stubCallsTotal = 0
function makeStub(responder = () => ({ status: 200, body: { errcode: 0, errmsg: 'ok' } })) {
  const calls = []
  const request = async (input) => {
    stubCallsTotal += 1
    calls.push(input)
    return responder(input)
  }
  return {
    request,
    calls,
    get count() {
      return calls.length
    },
  }
}

const WEBHOOK = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=TEST-KEY-0000'

const WORK_ORDERS = [
  { id: 'w1', status: 'reported', needsYou: true, stalled: false, digest: '干完了，等你验收：去掉侧边栏的工作区一栏' },
  { id: 'w2', status: 'draft', needsYou: true, stalled: false, digest: '等你确认：企业微信桥的 dry-run 怎么证明' },
  { id: 'w3', status: 'running', needsYou: false, stalled: true, digest: '正在干：文档计数同步' },
]

const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-wechat-'))
const snapshotPath = join(dir, 'snapshot.json')
writeFileSync(snapshotPath, JSON.stringify({ workOrders: WORK_ORDERS }), 'utf8')
const badSnapshotPath = join(dir, 'bad.json')
writeFileSync(badSnapshotPath, '{not json', 'utf8')

// ① dry-run 不发任何真实请求：唯一证据是打桩函数调用次数为 0。
{
  const stub = makeStub()
  const result = await runCli(['--webhook', WEBHOOK, '--dry-run', '--input', snapshotPath], {
    request: stub.request,
    now: 1770000000000,
  })
  ok('① --dry-run 时打桩请求函数调用次数为 0', stub.count === 0, `实际 ${stub.count} 次`)
  ok(
    '① dry-run 返回 ok=true / sent=false / dryRun=true',
    result.ok === true && result.sent === false && result.dryRun === true,
    JSON.stringify({ ok: result.ok, sent: result.sent, dryRun: result.dryRun, code: result.code }),
  )
}

// ② payload 形状符合企业微信 markdown 消息。
{
  const payload = buildPayload({ workOrders: WORK_ORDERS, now: 1770000000000 })
  const topKeys = Object.keys(payload).sort().join(',')
  const markdown = payload.markdown ?? {}
  const bytes = Buffer.byteLength(String(markdown.content ?? ''), 'utf8')
  ok(
    '② payload 只有 msgtype/markdown 两个键，msgtype=markdown',
    topKeys === 'markdown,msgtype' && payload.msgtype === 'markdown',
    topKeys,
  )
  ok(
    '② markdown.content 是非空字符串且不超过 4096 字节（唯一键 content）',
    typeof markdown.content === 'string' && markdown.content.length > 0 && bytes <= MAX_CONTENT_BYTES && Object.keys(markdown).join(',') === 'content',
    `bytes=${bytes}`,
  )
  ok(
    '② 正文带「等你动手」分区、带 digest 原文与计数',
    markdown.content.includes('**等你动手**') && markdown.content.includes('去掉侧边栏的工作区一栏') && markdown.content.includes('等你动手 2 张'),
    String(markdown.content).slice(0, 120),
  )
}

// ③ 缺 webhook 时返回明确错误码，且一个请求都不发。
{
  const stub = makeStub()
  const result = await runCli(['--once', '--input', snapshotPath], { request: stub.request })
  ok(
    '③ 缺 --webhook 返回 E_NO_WEBHOOK（exitCode=2）且请求 0 次',
    result.ok === false && result.code === 'E_NO_WEBHOOK' && result.exitCode === 2 && stub.count === 0,
    `${result.code} / ${stub.count} 次`,
  )
}

// ④ 未打 --unsafe-personal 时个人微信分支被拒，且拒绝信息写清风险。
{
  const stub = makeStub()
  const result = await runCli(['--personal', '--once', '--input', snapshotPath], { request: stub.request })
  const message = String(result.message ?? '')
  ok(
    '④ 未加 --unsafe-personal 时个人微信分支被拒（E_PERSONAL_UNSAFE）且请求 0 次',
    result.ok === false && result.code === 'E_PERSONAL_UNSAFE' && stub.count === 0,
    `${result.code} / ${stub.count} 次`,
  )
  ok(
    '④ 拒绝信息写清风险（第三方 / 封禁 / 自担），不是含糊的「暂不支持」',
    message.includes('第三方') && message.includes('封') && message.includes('自担') && !message.includes('暂不支持'),
    message.slice(0, 100),
  )
}

// ⑤ 加了 --unsafe-personal 也必须打印风险声明；dry-run 下仍然不发请求。
{
  const stub = makeStub()
  const result = await runCli(['--unsafe-personal', '--dry-run', '--input', snapshotPath], { request: stub.request })
  ok(
    '⑤ --unsafe-personal 打印风险声明，dry-run 仍不发请求',
    result.dryRun === true && stub.count === 0 && String(result.riskNotice ?? '').includes('风险'),
    `dryRun=${result.dryRun} calls=${stub.count}`,
  )
}

// ⑥ 个人微信分支不内置第三方 hook：显式承担风险也只到「无实现」为止。
{
  const stub = makeStub()
  const result = await runCli(['--unsafe-personal', '--once', '--input', snapshotPath], { request: stub.request })
  ok(
    '⑥ 个人微信分支无内置 hook（E_PERSONAL_NO_HOOK）且请求 0 次',
    result.ok === false && result.code === 'E_PERSONAL_NO_HOOK' && stub.count === 0,
    `${result.code} / ${stub.count} 次`,
  )
}

// ⑦ 真发送路径：只发一次，URL 与 body 都对。
{
  const stub = makeStub(() => ({ status: 200, body: { errcode: 0, errmsg: 'ok' } }))
  const result = await runCli(['--webhook', WEBHOOK, '--once', '--input', snapshotPath], { request: stub.request })
  const call = stub.calls[0] ?? {}
  ok(
    '⑦ 直发路径只发一次，打到 /cgi-bin/webhook/send?key=…',
    result.ok === true && result.sent === true && stub.count === 1 && String(call.url ?? '').includes('/cgi-bin/webhook/send?key=TEST-KEY-0000') && call.method === 'POST',
    `${stub.count} 次 / ${call.url}`,
  )
  ok(
    '⑦ 发出去的 body 就是 markdown payload',
    Boolean(call.body) && call.body.msgtype === 'markdown' && typeof call.body.markdown?.content === 'string',
    JSON.stringify(Object.keys(call.body ?? {})),
  )
}

// ⑧ 服务端 errcode≠0 视为失败，带出 errcode/errmsg，不抛。
{
  const stub = makeStub(() => ({ status: 200, body: { errcode: 93000, errmsg: 'invalid webhook url' } }))
  const result = await runCli(['--webhook', WEBHOOK, '--once', '--input', snapshotPath], { request: stub.request })
  ok(
    '⑧ errcode≠0 返回 E_WECOM_ERRCODE（含 errcode/errmsg，exitCode=3）',
    result.ok === false && result.code === 'E_WECOM_ERRCODE' && result.errcode === 93000 && String(result.errmsg).includes('invalid webhook url') && result.exitCode === 3,
    `${result.code} / ${result.errcode} / ${result.errmsg}`,
  )
}

// ⑨ 传输层失败返回结构化错误，不抛。
{
  const stub = makeStub(() => {
    throw new Error('ECONNRESET')
  })
  const result = await runCli(['--webhook', WEBHOOK, '--once', '--input', snapshotPath], { request: stub.request })
  ok(
    '⑨ 传输层失败返回 E_HTTP 结构化错误（不抛）',
    result.ok === false && result.code === 'E_HTTP' && String(result.message).includes('ECONNRESET'),
    result.code,
  )
}

// ⑩ webhook 形状校验：非 https / 非官方主机 / 缺 key 一律拒。
{
  const plainHttp = normalizeWebhook('http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k')
  const foreign = normalizeWebhook('https://evil.example.com/cgi-bin/webhook/send?key=k')
  const noKey = normalizeWebhook('https://qyapi.weixin.qq.com/cgi-bin/webhook/send')
  ok(
    '⑩ 非 https / 非 qyapi 主机 / 缺 key 的 webhook 都判 E_BAD_WEBHOOK',
    plainHttp.code === 'E_BAD_WEBHOOK' && foreign.code === 'E_BAD_WEBHOOK' && noKey.code === 'E_BAD_WEBHOOK',
    [plainHttp.code, foreign.code, noKey.code].join('/'),
  )
}

// ⑪ 不驻留：既没 --once 也没 --dry-run 时拒绝运行。
{
  const stub = makeStub()
  const result = await runCli(['--webhook', WEBHOOK, '--input', snapshotPath], { request: stub.request })
  ok(
    '⑪ 既没 --once 也没 --dry-run 时拒绝（E_USAGE，本桥无定时器无监听）',
    result.ok === false && result.code === 'E_USAGE' && stub.count === 0,
    result.code,
  )
}

// ⑫ 快照不是合法 JSON 时返回 E_INPUT，不发请求。
{
  const stub = makeStub()
  const result = await runCli(['--webhook', WEBHOOK, '--dry-run', '--input', badSnapshotPath], { request: stub.request })
  ok(
    '⑫ --input 不是合法 JSON 时返回 E_INPUT 且请求 0 次',
    result.ok === false && result.code === 'E_INPUT' && stub.count === 0,
    result.code,
  )
}

// ⑬ 参数解析：--flag=value 也要吃，未知参数要留下痕迹。
{
  const parsed = parseArgs(['--webhook=' + WEBHOOK, '--once', '--bogus'])
  ok(
    '⑬ parseArgs 支持 --flag=value，并把未知参数记进 problems',
    parsed.webhook === WEBHOOK && parsed.once === true && parsed.problems.length === 1,
    JSON.stringify(parsed.problems),
  )
}

// ⑬ 全程零真实网络：只有 ⑦⑧⑨ 三次真的走到「请求」，且都在打桩函数上。
ok('⑬ 全套仅 3 次请求且全部落在打桩函数上（零真实网络）', stubCallsTotal === 3, `实际 ${stubCallsTotal} 次`)

if (failed > 0) process.exitCode = 1
process.stdout.write(`${lines.join('\n')}\n`)
process.stdout.write(`${total - failed}/${total} 通过\n`)
