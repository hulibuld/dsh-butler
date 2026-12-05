/**
 * 静默开关（silent）的服务端回归套件 —— 覆盖设置字段、写入口与装配期判定。
 *
 * 覆盖：
 *   ① 默认值：空设置里 silent 是 false（默认开声，静默得用户自己点头）
 *   ② 归一：只认布尔；字符串 "true" / "false" / 1 / "off" 一律回落 false
 *   ③ 落盘回读：写 true → readSettings 回 true；同步读 readSettingsSync 也回 true
 *   ④ 透出：publicSettings 会把 silent 带出去（界面上那个复选框靠它）
 *   ⑤ 写入口：collectSilentPatch 只认布尔；settingsRoute 收 silent:true 落盘、
 *      收 silent:"true" 不落盘、坏值不把已落的 true 顶掉
 *   ⑥ 装配期：src/index.js 在 silent 为真时跳过订阅/投递/巡台三件事，
 *      但 HTTP 桥、工具、命令、服务仍照旧注册（静默 ≠ 关掉自己）
 *
 * 全部落盘在临时目录，不碰真 $DSH_HOME。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-silent.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { emptySettings, readSettings, readSettingsSync, writeSettings, settingsPath } from '../src/core/settings.js'
import { collectSilentPatch, publicSettings, settingsRoute } from '../src/web/routes.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push('PASS  ' + name)
    return
  }
  failed += 1
  lines.push('FAIL  ' + name + (detail === undefined ? '' : '  —— ' + detail))
}

/** 一份干净临时目录（要落盘的用例用）。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-silent-'))
  return {
    dir,
    workOrderRoot: join(dir, 'butler', 'work_orders'),
    settingsPath: join(dir, 'butler', 'settings.json'),
    write(raw) {
      mkdirSync(join(dir, 'butler'), { recursive: true })
      writeFileSync(this.settingsPath, raw === undefined ? '{' : JSON.stringify(raw, null, 2) + '\n', 'utf8')
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 一个能被 for await 读的假请求（readJsonBody 认 chunk.length，所以喂 Buffer）。 */
function makeReq(body, options) {
  const opts = options ?? {}
  const chunks = []
  if (body !== undefined) chunks.push(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8'))
  return {
    method: opts.method ?? 'POST',
    headers: opts.headers ?? { host: '127.0.0.1:64427' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** 记录写出的假响应。 */
function makeRes() {
  const chunks = []
  const res = {
    status: 0,
    headers: null,
    ended: false,
    writeHead(status, headers) {
      res.status = status
      if (headers !== undefined) res.headers = headers
      return res
    },
    end(payload) {
      if (payload !== undefined) chunks.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8'))
      res.ended = true
      return res
    },
    get text() {
      return Buffer.concat(chunks).toString('utf8')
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

// ── 一、默认值 ──────────────────────────────────────────────────────────
const empty = emptySettings()
ok('emptySettings() 里有 silent 键', Object.prototype.hasOwnProperty.call(empty, 'silent'))
ok('silent 默认 false（默认开声，静默要用户自己开）', empty.silent === false, String(empty.silent))
ok('silent 是布尔而不是字符串', typeof empty.silent === 'boolean', typeof empty.silent)

// ── 二、归一：只认布尔 ──────────────────────────────────────────────────
const box1 = sandbox()
try {
  const cases = [
    { name: 'true → true', raw: true, want: true },
    { name: 'false → false', raw: false, want: false },
    { name: '字符串 "true" → false', raw: 'true', want: false },
    { name: '字符串 "false" → false', raw: 'false', want: false },
    { name: '数字 1 → false', raw: 1, want: false },
    { name: 'null → false', raw: null, want: false },
    { name: '缺键 → false', raw: undefined, want: false },
  ]
  for (const item of cases) {
    await writeSettings(box1.workOrderRoot, { silent: item.raw })
    const back = await readSettings(box1.workOrderRoot)
    ok('归一：' + item.name, back.ok === true && back.settings.silent === item.want, JSON.stringify(back.settings?.silent))
  }

  // ── 三、落盘回读 ────────────────────────────────────────────────────
  await writeSettings(box1.workOrderRoot, { silent: true })
  const reread = await readSettings(box1.workOrderRoot)
  ok('写 true 后 readSettings 回读为 true', reread.ok === true && reread.settings.silent === true, String(reread.settings?.silent))
  ok('写 true 后 readSettingsSync 也回 true', readSettingsSync(box1.workOrderRoot).silent === true)
  const disk = JSON.parse(readFileSync(box1.settingsPath, 'utf8'))
  ok('落盘文件里就是布尔 true', disk.silent === true, JSON.stringify(disk.silent))
  ok('settingsPath 落在 work_orders 的上一级', settingsPath(box1.workOrderRoot) === box1.settingsPath, settingsPath(box1.workOrderRoot))

  // 写别的键不能把 silent 顶掉（「只合并传入键」）
  await writeSettings(box1.workOrderRoot, { butlerSessionId: 'sess-1' })
  const kept = await readSettings(box1.workOrderRoot)
  ok('只写 butlerSessionId 时 silent 保持不变', kept.settings.silent === true, JSON.stringify(kept.settings))

  // 坏值不把已落的 true 顶掉 —— 回落 false 是「读坏文件」的口径，不是「写坏值」的口径；
  // 这里的坏值进来会被归一成 false 并且落盘，所以显式断言它确实变 false（可预期、不暧昧）。
  await writeSettings(box1.workOrderRoot, { silent: 'yes' })
  const afterBad = await readSettings(box1.workOrderRoot)
  ok('写坏值 silent:"yes" 落盘后是 false', afterBad.settings.silent === false, JSON.stringify(afterBad.settings.silent))

  // 坏 JSON 文件：当空设置（silent:false），不抛
  box1.write(undefined)
  const corrupted = await readSettings(box1.workOrderRoot)
  ok('坏 JSON → ok:true + silent:false', corrupted.ok === true && corrupted.settings.silent === false && corrupted.corrupted === true)
  ok('坏 JSON → readSettingsSync 也回落 false', readSettingsSync(box1.workOrderRoot).silent === false)
} finally {
  box1.dispose()
}

// 没有落盘根时同步读也不抛
ok('readSettingsSync("") 返回空设置（不抛）', readSettingsSync('').silent === false)

// ── 四、透出 ───────────────────────────────────────────────────────────
const shown = publicSettings({ ...emptySettings(), silent: true })
ok('publicSettings 透出 silent:true', shown.silent === true, JSON.stringify(shown.silent))
ok('publicSettings 对缺 silent 的旧设置也给出 false', publicSettings({}).silent === false, JSON.stringify(publicSettings({}).silent))
ok('publicSettings 仍然清空 apiKey（没被 silent 改动带偏）', publicSettings({ ...emptySettings(), speech: { ...emptySettings().speech, apiKey: 'sk-x' } }).speech.apiKey === '')

// ── 五、写入口 ─────────────────────────────────────────────────────────
const give = collectSilentPatch({ silent: true })
ok('collectSilentPatch(true) → given + value', give.ok === true && give.given === true && give.value === true)
ok('collectSilentPatch(false) → given + false', collectSilentPatch({ silent: false }).given === true && collectSilentPatch({ silent: false }).value === false)
ok('collectSilentPatch 缺键 → given:false', collectSilentPatch({}).given === false)
ok('collectSilentPatch 字符串 → given:false（不猜）', collectSilentPatch({ silent: 'true' }).given === false)
ok('collectSilentPatch null → given:false', collectSilentPatch({ silent: null }).given === false)
ok('collectSilentPatch(undefined) 不抛', collectSilentPatch(undefined).given === false)

const box2 = sandbox()
try {
  const route = settingsRoute({ runtime: { workOrderRoot: box2.workOrderRoot } })

  const resOn = makeRes()
  await route(makeReq({ silent: true }), resOn)
  ok('POST /settings {silent:true} → 200', resOn.status === 200, String(resOn.status))
  ok('回包里 settings.silent 是 true', resOn.json?.data?.settings?.silent === true, resOn.text.slice(0, 160))
  ok('回包里 saved:true', resOn.json?.data?.saved === true)
  ok('落盘后 readSettings 也是 true', (await readSettings(box2.workOrderRoot)).settings.silent === true)

  const resBad = makeRes()
  await route(makeReq({ silent: 'true' }), resBad)
  ok('POST /settings {silent:"true"} 不落盘（回包 silent 仍 true）', resBad.status === 200 && resBad.json?.data?.settings?.silent === true, resBad.text.slice(0, 160))

  const resOff = makeRes()
  await route(makeReq({ silent: false }), resOff)
  ok('POST /settings {silent:false} → 回包 false', resOff.json?.data?.settings?.silent === false, resOff.text.slice(0, 160))
  ok('落盘后 readSettings 也是 false', (await readSettings(box2.workOrderRoot)).settings.silent === false)

  const resRead = makeRes()
  await route(makeReq({}), resRead)
  ok('POST /settings {} 是只读回包，带出 silent', resRead.status === 200 && resRead.json?.data?.settings?.silent === false)

  const resCross = makeRes()
  await route(makeReq({ silent: true }, { headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } }), resCross)
  ok('跨站来源被 403 挡掉', resCross.status === 403, String(resCross.status))
} finally {
  box2.dispose()
}

// ── 六、装配期判定 ─────────────────────────────────────────────────────
//
// 这一组读 src/index.js 的源码做结构化断言。理由：silent 决定的是「订阅面」，
// apply() 需要一整个 cordis host 才能跑；而这里要钉的恰好是「某几段在 silent 时不被执行」，
// 用文本断言能直接看出那几段有没有被 if 包住，且不会被假 host 的行为掩盖。
const indexSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
ok('index.js 用同步读拿设置（装配期只读一次）', indexSource.includes('readSettingsSync'))
ok('index.js 装配期算出 silent 布尔', /const silent = settings\.silent === true/.test(indexSource))
ok('投递器在 silent 时不建', /const deliverer = !silent && butler\.enabled/.test(indexSource))
ok('wakeUnavailable 在 silent 时不误报', /const wakeUnavailable =\s*\n?\s*!silent && butler\.enabled/.test(indexSource))
ok('startWake 在 silent 时直接返回（不订阅终态事件）', /if \(silent\) \{\s*\n\s*wakeHandle = null/.test(indexSource))
ok('信标巡台在 silent 时跳过', /const beaconRotation = silent \? \{ action: 'skipped' \} : rotateBeaconIfNeeded/.test(indexSource))
ok('静默没有拦掉客户端桥（静默 ≠ 关掉自己）', indexSource.includes('applyClientBridge(host, { runtime, logger })'))
ok('静默没有拦掉工具注册', indexSource.includes('registerToolDefinitions(host, butlerTools)'))
ok('静默没有拦掉命令注册', indexSource.includes('registerCommandDefinitions(host, { defs: COMMANDS, runtime })'))
ok('静默没有拦掉团队服务', indexSource.includes('provideService(host, SERVICE_NAME, built.service)'))
ok('index.js 里没有定时器（没有第二套调度）', !/setInterval\(|setTimeout\(/.test(indexSource))

console.log(lines.join('\n'))
console.log('')
console.log(`${lines.length - failed}/${lines.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
