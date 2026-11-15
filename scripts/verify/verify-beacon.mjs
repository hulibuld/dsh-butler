#!/usr/bin/env node
/**
 * verify-beacon.mjs —— 客户端自证信标（`POST /api/dsh-butler/beacon`）的独立验收。
 *
 * 为什么单独一个脚本：suite-bridge 是进程内断言（直接调 handler），它证明不了
 * 「真的挂上一条 HTTP 路由、真的能 POST 进来」。这里起一个真 http server，把
 * `beaconRoute` 挂在 `/api/dsh-butler/beacon` 上，用真 `fetch` 打进去，然后
 * **去磁盘上读那一行** —— 端到端。
 *
 * 跑法：
 *   node scripts/verify/verify-beacon.mjs
 *
 * 退出码：
 *   0  全部通过
 *   1  有失败项（逐条打印 FAIL 与原因）
 *   77 跳过（插件包导不进来 / 没有 beaconRoute 导出，本机跑不了这一组）
 *
 * 三条纪律（与 verify-workspace-guide-inject.mjs 同口径）：
 *   1. **只用插件自己的导出**，不复制一份实现来对拍；
 *   2. **全程临时目录**（`mkdtemp`），绝不碰真实的 `$DSH_HOME/butler/diag`；
 *   3. 跑不了就说跑不了：**SKIP + exit 77**，不假装通过。
 */

import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..', '..')

/** @type {{ name: string, ok: boolean, evidence: string }[]} */
const rows = []

/**
 * @param {string} name
 * @param {boolean} ok
 * @param {string} evidence
 */
function record(name, ok, evidence) {
  rows.push({ name, ok: Boolean(ok), evidence: String(evidence ?? '') })
}

/**
 * 跑一项；抛异常转成一条 FAIL（不让整个脚本崩在半路）。
 *
 * @param {string} name
 * @param {() => Promise<{ ok: boolean, evidence: string }>} fn
 */
async function guard(name, fn) {
  try {
    const outcome = await fn()
    record(name, outcome.ok, outcome.evidence)
  } catch (error) {
    record(name, false, '抛了异常：' + (error instanceof Error ? error.message : String(error)))
  }
}

/** 把插件包导进来；导不进来返回 null（调用方 SKIP 77）。 */
async function loadPlugin() {
  const entry = join(PKG, 'src', 'web', 'routes.js')
  if (!existsSync(entry)) return null
  try {
    const routes = await import(entry)
    const beacon = await import(join(PKG, 'src', 'core', 'beacon.js'))
    if (typeof routes.beaconRoute !== 'function') return null
    return { routes, beacon }
  } catch {
    return null
  }
}

/**
 * 起一个只挂 beacon 一条路由的最小 http server。
 *
 * `guard()` 的来源围栏要求 Host 与 remoteAddress 都是 loopback —— 这里监听
 * 127.0.0.1、fetch 也打 127.0.0.1，正好满足。
 *
 * @param {(req: object, res: object) => Promise<void>} handler
 * @returns {Promise<{ endpoint: string, close: () => Promise<void> }>}
 */
function startServer(handler) {
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, message: String(error && error.message ? error.message : error) }))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        endpoint: 'http://127.0.0.1:' + address.port,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

/**
 * POST 一个 JSON body，回状态码与解析后的 JSON。
 *
 * @param {string} endpoint
 * @param {unknown} body
 * @returns {Promise<{ status: number, json: any, text: string }>}
 */
async function post(endpoint, body) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, text }
}

const loaded = await loadPlugin()
if (loaded === null) {
  console.log('SKIP  插件包导不进来（或没有 beaconRoute 导出），本机跑不了这一组验收。')
  console.log('\n合计 0 项，通过 0 项，失败 0 项')
  process.exit(77)
}

const { beaconRoute, BRIDGE_PATHS, BRIDGE_CODES } = loaded.routes
const { BEACON_FIELD_MAX, BEACON_FILE_NAME, beaconFile, diagRoot, rotateBeaconIfNeeded } = loaded.beacon

const home = mkdtempSync(join(tmpdir(), 'dsh-butler-verify-beacon-'))
const workOrderRoot = join(home, 'butler', 'work_orders')
const file = beaconFile(workOrderRoot)

const server = await startServer(beaconRoute({ runtime: { workOrderRoot } }))
const url = server.endpoint + BRIDGE_PATHS.beacon

const readLines = () =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []

try {
  // ① 四个 phase 都接受，非法 phase 被拒（队长 t27 追加要求点名的那一条）。
  await guard('四个 phase 全被接受（loaded / applied / apply-error / slot-error），非法 phase 被 400 拒掉', async () => {
    const accepted = []
    for (const phase of ['loaded', 'applied', 'apply-error', 'slot-error']) {
      const res = await post(url, { phase, pluginVersion: '0.1.0' })
      accepted.push({ phase, status: res.status, entryPhase: res.json && res.json.data ? res.json.data.entry.phase : '' })
    }
    const rejected = await post(url, { phase: 'nope' })
    const ok =
      accepted.every((row) => row.status === 200 && row.entryPhase === row.phase) &&
      rejected.status === 400 &&
      rejected.json &&
      rejected.json.code === BRIDGE_CODES.badRequest
    return {
      ok,
      evidence:
        '接受：' +
        accepted.map((row) => row.phase + '=' + row.status).join('、') +
        '；非法：' +
        rejected.status +
        ' ' +
        (rejected.json ? rejected.json.code : ''),
    }
  })

  // ② 合法 body → 200，且磁盘上真的多一行（端到端，不看响应瞎猜）。
  await guard('合法 body 回 200，且 beacon.jsonl 真的多一行', async () => {
    const before = readLines().length
    const res = await post(url, { phase: 'applied', pluginVersion: '0.1.0', bootId: 'verify-boot', hasBootRow: true })
    const rowsNow = readLines()
    const last = rowsNow[rowsNow.length - 1] || null
    const ok =
      res.status === 200 &&
      res.json &&
      res.json.ok === true &&
      res.json.data.file === file &&
      rowsNow.length === before + 1 &&
      last !== null &&
      last.phase === 'applied' &&
      last.bootId === 'verify-boot' &&
      typeof last.serverTime === 'string'
    return { ok, evidence: '落点 ' + file + '；行数 ' + before + ' → ' + rowsNow.length + '；末行 ' + JSON.stringify(last) }
  })

  // ③ 缺 phase → 400，且一行都不写。
  await guard('缺 phase 回 400、文案可读、一行都不写', async () => {
    const before = readLines().length
    const res = await post(url, { pluginVersion: '0.1.0' })
    const after = readLines().length
    const message = String(res.json && res.json.message ? res.json.message : '')
    const ok =
      res.status === 400 &&
      res.json &&
      res.json.ok === false &&
      res.json.code === BRIDGE_CODES.badRequest &&
      message.indexOf('phase') !== -1 &&
      after === before
    return { ok, evidence: res.status + ' ' + message.slice(0, 120) + '；行数 ' + before + ' → ' + after }
  })

  // ④ 超长 error / stack 截断到 2000，不是整个拒掉。
  await guard('超长 error / stack 截断到 ' + BEACON_FIELD_MAX + ' 字符（仍然 200、仍然落盘）', async () => {
    const res = await post(url, {
      phase: 'apply-error',
      error: 'e'.repeat(BEACON_FIELD_MAX + 800),
      stack: 's'.repeat(BEACON_FIELD_MAX + 800),
    })
    const rowsNow = readLines()
    const last = rowsNow[rowsNow.length - 1] || null
    const ok =
      res.status === 200 &&
      last !== null &&
      last.error.length === BEACON_FIELD_MAX &&
      last.stack.length === BEACON_FIELD_MAX &&
      Buffer.byteLength(JSON.stringify(last), 'utf8') < 16 * 1024
    return {
      ok,
      evidence:
        'error=' + (last ? last.error.length : 0) + ' stack=' + (last ? last.stack.length : 0) + ' 行字节=' + Buffer.byteLength(JSON.stringify(last || {}), 'utf8'),
    }
  })

  // ⑤ 写不进去（目录位置被普通文件占住）→ 500 + ok:false，且不抛、进程不死。
  await guard('写目录不可用时回 500 + ok:false，不抛异常', async () => {
    const blockedHome = mkdtempSync(join(tmpdir(), 'dsh-butler-verify-beacon-bad-'))
    const blockedRoot = join(blockedHome, 'butler', 'work_orders')
    writeFileSync(join(blockedHome, 'butler'), 'not a directory', 'utf8')
    const blocked = await startServer(beaconRoute({ runtime: { workOrderRoot: blockedRoot } }))
    try {
      const res = await post(blocked.endpoint + BRIDGE_PATHS.beacon, { phase: 'applied' })
      const message = String(res.json && res.json.message ? res.json.message : '')
      const ok =
        res.status === 500 &&
        res.json &&
        res.json.ok === false &&
        res.json.code === 'beacon-write-failed' &&
        message.indexOf(BEACON_FILE_NAME) !== -1 &&
        message.indexOf('其余功能不受影响') !== -1
      return { ok, evidence: res.status + ' ' + (res.json ? res.json.code : '') + ' ' + message.slice(0, 140) }
    } finally {
      await blocked.close()
    }
  })

  // ⑥ 落点口径：与 work_orders 同级的 diag/（不另拼一处字面量）。
  await guard('落点是 <work_orders 上级>/diag/beacon.jsonl', async () => {
    const ok =
      dirname(workOrderRoot) === join(home, 'butler') &&
      diagRoot(workOrderRoot) === join(home, 'butler', 'diag') &&
      file === join(home, 'butler', 'diag', BEACON_FILE_NAME)
    return { ok, evidence: file }
  })

  // ⑦ 滚动：超过上限才改名，只留一份。
  await guard('超过上限才滚动成 beacon.1.jsonl（只留一份）', async () => {
    const rotateHome = mkdtempSync(join(tmpdir(), 'dsh-butler-verify-beacon-rot-'))
    const rotateRoot = join(rotateHome, 'butler', 'work_orders')
    const rotateFile = beaconFile(rotateRoot)
    mkdirSync(dirname(rotateFile), { recursive: true })
    writeFileSync(rotateFile, 'x'.repeat(4096), 'utf8')
    const rotated = rotateBeaconIfNeeded({ workOrderRoot: rotateRoot, maxBytes: 1024 })
    const rolled = join(dirname(rotateFile), 'beacon.1.jsonl')
    const again = rotateBeaconIfNeeded({ workOrderRoot: rotateRoot, maxBytes: 1024 })
    const ok =
      rotated.action === 'rotated' &&
      rotated.rolled === rolled &&
      !existsSync(rotateFile) &&
      existsSync(rolled) &&
      again.action === 'skipped' &&
      again.reason === 'absent'
    return {
      ok,
      evidence:
        'rotated=' + rotated.action + ' rolled=' + rotated.rolled + ' 原文件还在=' + existsSync(rotateFile) + ' 再跑=' + again.action + '/' + again.reason,
    }
  })
} finally {
  await server.close()
}

console.log('=== 逐项结果 ===')
let failed = 0
for (const row of rows) {
  if (!row.ok) failed += 1
  console.log('  ' + (row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + '  —— ' + row.evidence)
}
console.log('\n合计 ' + rows.length + ' 项，通过 ' + (rows.length - failed) + ' 项，失败 ' + failed + ' 项')
if (failed > 0) {
  console.log('\n失败项：')
  for (const row of rows.filter((item) => !item.ok)) console.log('  - ' + row.name + '：' + row.evidence)
}
process.exit(failed === 0 ? 0 : 1)
