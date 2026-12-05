/**
 * /im 与 /bootstrap 两条端点的回归套件。
 *
 * 覆盖：
 *   ① 路径常量：BRIDGE_PATHS 里那两条与任务书逐字一致
 *   ② /im 读不到 channels.json：ok:true + existed:false + channels:[]，不抛
 *   ③ /im 读到 channels.json：七个字段原样摊平，不补默认值
 *   ④ /im 的元数据：拿不到 im-connect 的 meta.js → metaSource 'fallback'；
 *      拿得到 → metaSource 'im-connect' 且字段清单原样透传（这里用临时 profile 造一个假包）
 *   ⑤ /im 的方法与来源：POST → 405 空响应；跨站 → 403
 *   ⑥ /bootstrap：形状逐字、幂等（连调两次回同一份）、且不写盘不建目录
 *   ⑦ /bootstrap 的 superagent 探测：装没装、版本号、profile 清单里那条
 *
 * 全部在临时目录里造 $DSH_HOME / $DSH_PROFILE_DIR，不碰真 home。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-im.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BRIDGE_PATHS, SUPERAGENT_MARKET_VERSION, bootstrapRoute, imChannelsPath, imRoute } from '../src/web/routes.js'
import { butlerWorkspaceDir } from '../src/core/butler-workspace-guide.js'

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

/** 一个临时 $DSH_HOME 骨架：home/ + profile/ + butler/work_orders/。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-im-'))
  const home = join(dir, 'home')
  const profile = join(dir, 'profile')
  mkdirSync(home, { recursive: true })
  mkdirSync(profile, { recursive: true })
  return {
    dir,
    home,
    profile,
    env: { DSH_HOME: home, DSH_PROFILE_DIR: profile },
    workOrderRoot: join(home, 'butler', 'work_orders'),
    channelsPath: join(home, 'dsh-im-connect', 'channels.json'),
    writeChannels(value) {
      mkdirSync(join(home, 'dsh-im-connect'), { recursive: true })
      writeFileSync(this.channelsPath, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8')
    },
    /** 在临时 profile 里造一个「装了 im-connect」的样子（只造 meta.js，不装整包）。 */
    fakeImConnectMeta(source) {
      const file = join(profile, 'node_modules', '@michengai', 'dsh-im-connect', 'lib', 'channels', 'meta.js')
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, source, 'utf8')
      return file
    },
    writeProfilePackage(value) {
      writeFileSync(join(profile, 'package.json'), JSON.stringify(value, null, 2), 'utf8')
    },
    fakeSuperagent(version) {
      const dir = join(profile, 'node_modules', 'dsh-session-superagent')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-session-superagent', version }, null, 2), 'utf8')
    },
    /** 快照一棵目录树（路径 → 类型），用来证明端点不写盘。 */
    snapshot(target) {
      const out = []
      const walk = (dir) => {
        let entries = []
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          const full = join(dir, entry.name)
          out.push(full + (entry.isDirectory() ? '/' : ''))
          if (entry.isDirectory()) walk(full)
        }
      }
      walk(target)
      return out.sort().join('\n')
    },
    dispose() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** GET 假请求。 */
function makeReq(method, options) {
  const opts = options ?? {}
  return {
    method: method ?? 'GET',
    headers: opts.headers ?? { host: '127.0.0.1:64427' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      // /bootstrap 走 readJsonBody：0 字节是合法的空 body（{}/省略 同义）。
    },
  }
}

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

async function call(route, req) {
  const res = makeRes()
  await route(req, res)
  return res
}

// ── 一、路径常量 ────────────────────────────────────────────────────────
ok('BRIDGE_PATHS.im 逐字是 /api/dsh-butler/im', BRIDGE_PATHS.im === '/api/dsh-butler/im', BRIDGE_PATHS.im)
ok('BRIDGE_PATHS.bootstrap 逐字是 /api/dsh-butler/bootstrap', BRIDGE_PATHS.bootstrap === '/api/dsh-butler/bootstrap', BRIDGE_PATHS.bootstrap)
ok('BRIDGE_PATHS 仍只冻结（Object.isFrozen）', Object.isFrozen(BRIDGE_PATHS))
ok('superagent 市场版本号是 0.10.12', SUPERAGENT_MARKET_VERSION === '0.10.12', SUPERAGENT_MARKET_VERSION)

// ── 二 / 四、channels.json 缺失 + 元数据回落 ────────────────────────────
const box1 = sandbox()
try {
  ok('imChannelsPath 拼在 $DSH_HOME/dsh-im-connect/channels.json', imChannelsPath(box1.env) === box1.channelsPath, imChannelsPath(box1.env))
  ok('DSH_HOME 为空时回落 ~/.dsh', imChannelsPath({}).includes('/.dsh/dsh-im-connect/channels.json'), imChannelsPath({}))

  const im = imRoute({ env: box1.env })
  const missing = await call(im, makeReq('GET'))
  ok('/im 缺文件时 200（不是 404）', missing.status === 200, String(missing.status))
  ok('/im 缺文件时 ok:true', missing.json?.ok === true)
  ok('/im 缺文件时 existed:false', missing.json?.existed === false, JSON.stringify(missing.json?.existed))
  ok('/im 缺文件时 channels 是空数组', Array.isArray(missing.json?.channels) && missing.json.channels.length === 0)
  ok('/im 回包 path 是 channels.json 绝对路径', missing.json?.path === box1.channelsPath, missing.json?.path)
  ok('/im 拿不到 meta.js 时 metaSource 标 fallback', missing.json?.metaSource === 'fallback', missing.json?.metaSource)
  // 六条：微信 / 企业微信 / 钉钉 / 飞书 / Lark / QQ。lark 与 feishu 同一套协议，但仍是两条渠道
  // （群与个人的配对方式不同），所以不合并。
  ok('/im 回落表是六条渠道', Array.isArray(missing.json?.meta) && missing.json.meta.length === 6, String(missing.json?.meta?.length))
  ok('/im 回落表里 weixin 是「微信」', missing.json?.meta?.[0]?.id === 'weixin' && missing.json.meta[0].label === '微信', JSON.stringify(missing.json?.meta?.[0]))
  ok('/im 回落表刻意不带 fields（不做第二套真源）', missing.json?.meta?.every((item) => Array.isArray(item.fields) && item.fields.length === 0) === true)
  ok('/im 的 github 段是固定的未连接说明', missing.json?.github?.connected === false && missing.json.github.note.includes('dsh-github-router'), JSON.stringify(missing.json?.github))

  // 坏 JSON 与缺文件同口径
  box1.writeChannels('{')
  const broken = await call(im, makeReq('GET'))
  ok('/im 坏 JSON 也回 existed:false（不抛）', broken.status === 200 && broken.json?.existed === false)

  // 形状不对（channels 是数组）也不能炸
  box1.writeChannels({ channels: [] })
  const odd = await call(im, makeReq('GET'))
  ok('/im channels 形状不对时回空数组', odd.status === 200 && odd.json?.existed === true && odd.json.channels.length === 0)

  // ── 三、正常读 ───────────────────────────────────────────────────────
  box1.writeChannels({
    channels: {
      'wx-1': {
        id: 'wx-1',
        platform: 'weixin',
        name: '主微信',
        enabled: true,
        receiveEnabled: false,
        assistant: { model: 'deepseek-v4' },
        cwd: '/tmp/ws',
        secret: '不该出现',
      },
    },
  })
  const read = await call(im, makeReq('GET'))
  const channel = read.json?.channels?.[0]
  ok('/im 摊平后七个字段齐', read.json?.existed === true && read.json.channels.length === 1)
  ok('/im 字段 id/platform/name 原样', channel?.id === 'wx-1' && channel?.platform === 'weixin' && channel?.name === '主微信', JSON.stringify(channel))
  ok('/im 字段 enabled/receiveEnabled 是布尔', channel?.enabled === true && channel?.receiveEnabled === false)
  ok('/im 字段 assistantModel 取自 assistant.model', channel?.assistantModel === 'deepseek-v4', JSON.stringify(channel?.assistantModel))
  ok('/im 字段 cwd 原样', channel?.cwd === '/tmp/ws')
  ok('/im 不多吐 secret 之类的额外键', Object.keys(channel ?? {}).length === 7, JSON.stringify(Object.keys(channel ?? {})))

  // ── 五、方法与来源 ──────────────────────────────────────────────────
  const post = await call(im, makeReq('POST'))
  ok('/im 只认 GET：POST 回 405 空响应', post.status === 405 && post.text === '', post.status + '/' + post.text.slice(0, 40))
  const cross = await call(im, makeReq('GET', { headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } }))
  ok('/im 跨站来源回 403（与 /events 同一套闸）', cross.status === 403, String(cross.status))

  // ── 四（正向）、装了 im-connect ────────────────────────────────────
  box1.fakeImConnectMeta(
    [
      'export const CHANNEL_ORDER = ["weixin"]',
      'export const CHANNEL_META = { weixin: { id: "weixin", label: "微信", kind: "qr", fields: [{ key: "appId", label: "AppID" }] } }',
      'export function listChannelMeta() { return CHANNEL_ORDER.map((id) => CHANNEL_META[id]) }',
      '',
    ].join('\n'),
  )
  const withMeta = await call(im, makeReq('GET'))
  ok('/im 拿到 meta.js 时 metaSource 标 im-connect', withMeta.json?.metaSource === 'im-connect', withMeta.json?.metaSource)
  ok('/im 拿到 meta.js 时原样透传它的字段清单', withMeta.json?.meta?.[0]?.fields?.[0]?.key === 'appId', JSON.stringify(withMeta.json?.meta?.[0]))
  ok('/im 拿到 meta.js 时不掺回落表（只有它给的那一条）', withMeta.json?.meta?.length === 1, String(withMeta.json?.meta?.length))
} finally {
  box1.dispose()
}

// meta.js 存在但自己炸了：也按拿不到处理，不抛
const box2 = sandbox()
try {
  box2.fakeImConnectMeta('export function listChannelMeta() { throw new Error("boom") }\n')
  const im = imRoute({ env: box2.env })
  const res = await call(im, makeReq('GET'))
  ok('/im meta.js 抛异常时回落 fallback（不把 500 抛给设置页）', res.status === 200 && res.json?.metaSource === 'fallback', String(res.status))
  ok('/im meta.js 抛异常时仍回六条回落表', res.json?.meta?.length === 6)
} finally {
  box2.dispose()
}

// ── 六、/bootstrap ────────────────────────────────────────────────────
const box3 = sandbox()
try {
  const route = bootstrapRoute({ runtime: { workOrderRoot: box3.workOrderRoot }, env: box3.env })

  const before = box3.snapshot(box3.dir)
  const first = await call(route, makeReq('POST'))
  const second = await call(route, makeReq('POST'))
  const after = box3.snapshot(box3.dir)

  ok('/bootstrap 回 200', first.status === 200, String(first.status))
  ok('/bootstrap 回包是扁平一层（不套 data）', first.json?.ok === true && first.json?.data === undefined, first.text.slice(0, 120))
  ok('/bootstrap 回 settingsPath', first.json?.settingsPath === join(box3.home, 'butler', 'settings.json'), first.json?.settingsPath)
  ok('/bootstrap 的 butlerWorkspaceDir 走 butlerWorkspaceDir(workOrderRoot)', first.json?.butlerWorkspaceDir === butlerWorkspaceDir(box3.workOrderRoot), first.json?.butlerWorkspaceDir)
  ok('/bootstrap 工作区没建时 butlerWorkspaceExists:false', first.json?.butlerWorkspaceExists === false)
  ok('/bootstrap 没会话时 butlerSessionId 是空串', first.json?.butlerSessionId === '', JSON.stringify(first.json?.butlerSessionId))
  ok('/bootstrap 回 profilePackagePath', first.json?.profilePackagePath === join(box3.profile, 'package.json'), first.json?.profilePackagePath)
  ok('/bootstrap 未装 superagent 时 installed:false', first.json?.superagent?.installed === false)
  ok('/bootstrap 未装时 version 是空串', first.json?.superagent?.version === '')
  ok('/bootstrap 未在清单里时 inProfileManifest:false', first.json?.superagent?.inProfileManifest === false)
  ok('/bootstrap 回 marketVersion 0.10.12', first.json?.superagent?.marketVersion === '0.10.12', first.json?.superagent?.marketVersion)
  ok('/bootstrap 幂等：连调两次回包一字不差', first.text === second.text, first.text.slice(0, 80) + ' ≠ ' + second.text.slice(0, 80))
  ok('/bootstrap 不造文件、不建目录', before === after, '目录树变了')

  // 装上 superagent、并在清单里登记过
  box3.fakeSuperagent('0.9.4')
  box3.writeProfilePackage({ name: 'desktop-profile', dependencies: { 'dsh-session-superagent': '0.9.4' } })
  mkdirSync(butlerWorkspaceDir(box3.workOrderRoot), { recursive: true })
  const installed = await call(route, makeReq('POST'))
  ok('/bootstrap 装了就 installed:true', installed.json?.superagent?.installed === true)
  ok('/bootstrap 版本号取自包内 package.json', installed.json?.superagent?.version === '0.9.4', installed.json?.superagent?.version)
  ok('/bootstrap 在 profile 清单里时 inProfileManifest:true', installed.json?.superagent?.inProfileManifest === true)
  ok('/bootstrap 工作区建好后 exists:true', installed.json?.butlerWorkspaceExists === true)

  // 方法闸：只收 POST（guard 口径与其它数据端点一致）
  const get = await call(route, makeReq('GET'))
  ok('/bootstrap 只收 POST：GET 回 405 + 方法文案', get.status === 405 && get.json?.error === 'method not allowed: GET', get.status + '/' + get.text.slice(0, 60))
  const bad = await call(route, makeReq('POST', { headers: { host: '127.0.0.1:64427', 'sec-fetch-site': 'cross-site' } }))
  ok('/bootstrap 跨站来源回 403', bad.status === 403, String(bad.status))
} finally {
  box3.dispose()
}

// runtime 缺席时 /bootstrap 也不炸（命令行 / 测试夹具里没有 workOrderRoot）
const box4 = sandbox()
try {
  const route = bootstrapRoute({ env: box4.env })
  const res = await call(route, makeReq('POST'))
  ok('/bootstrap 无 runtime 时仍回 200', res.status === 200, String(res.status))
  ok('/bootstrap 无 runtime 时 butlerWorkspaceDir 是空串', res.json?.butlerWorkspaceDir === '', JSON.stringify(res.json?.butlerWorkspaceDir))
  ok('/bootstrap 无 runtime 时 butlerWorkspaceExists:false', res.json?.butlerWorkspaceExists === false)
} finally {
  box4.dispose()
}

console.log(lines.join('\n'))
console.log('')
console.log(`${lines.length - failed}/${lines.length} 通过`)
process.exit(failed === 0 ? 0 : 1)
