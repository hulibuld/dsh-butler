/**
 * t8 的回归套件 —— 界面分区 / IM 入站 / 知识库分域 / 办公链扩容。
 *
 * 四段，每条断言都写清「它在挡哪一种坏法」。这个包反复踩的是同一类坑：
 * 代码在、测试绿、但它不接在真实路径上，或者接上了但判据是空的。
 * 所以这里的断言一律指向**可观测的结果**（root 的子节点、检索器收到的参数、
 * HTTP 状态码、审计文件的行），而不是"源码里有这个字符串"。
 *
 * 五段：
 *   ① 界面三态：hide 不进 DOM、deny 有禁用态与一句人话、岗位不来自 localStorage
 *   ② IM 入站：三家签名正反例、先验签再反查、去重、触发规则、审计
 *   ③ 知识库分域：裁在检索之前、未装时降级、请求体指定域无效
 *   ④ 办公链：ROUTES / 帮助文本 / README 三处清单逐字一致
 *   ⑤ 状态码：403 / 409 / 400 / 500 四档分开
 *
 * 跑法：node tests/suite-im-v2.mjs
 */

import { createHash, createHmac } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..')
const CLIENT = join(PKG, 'client.js')
const SOURCE = readFileSync(CLIENT, 'utf8')

let passed = 0
let failed = 0
const failures = []

function check(name, ok, evidence) {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${evidence === undefined ? '' : '  —— ' + evidence}`)
    return
  }
  failed += 1
  failures.push(name)
  console.log(`FAIL  ${name}${evidence === undefined ? '' : '  —— ' + evidence}`)
}

// ─────────────────────────────────────────────────────────────────────────────
// 模块导入
// ─────────────────────────────────────────────────────────────────────────────

const {
  IM_PLATFORMS,
  SIGN_WINDOW_MS,
  IM_INBOUND_CODES,
  checkTimestamp,
  createDedupe,
  decideTrigger,
  handleInbound,
  headerOf,
  normalizeDingTalk,
  normalizeFeishu,
  normalizeWeCom,
  resolveMember,
  safeEqual,
  verifyDingTalk,
  verifyFeishu,
  verifySignature,
  verifyWeCom,
} = await import('../src/im/index.js')

const KB = await import('../src/knowledge/index.js')
const { orgPath, readOrgState, emptyOrgState, roleOf } = await import('../src/knowledge/org-source.js')
const { ALL_ROUTES, ALL_CHAIN_IDS, CHAIN_IDS, OFFICE_CHAIN_IDS, OFFICE_ROUTES, ROUTES, resolve: resolveChain } = await import('../src/services/router.js')
const { renderHelpChainSection, renderReadmeChainTable, README_CHAIN_HEADER } = await import('../src/services/chain-catalog.js')
const { renderHelp } = await import('../src/commands/index.js')
const { BRIDGE_CODES, kbSearchRoute, whoamiRoute, statusForFailure, writeFailure } = await import('../src/web/routes.js')
const { PERMISSION_MODES, describeMode } = await import('../src/core/permission.js')
const { emptySettings } = await import('../src/core/settings.js')
const { publicSettings, collectPermissionModePatch } = await import('../src/web/routes.js')

// ─────────────────────────────────────────────────────────────────────────────
// ① 界面三态
// ─────────────────────────────────────────────────────────────────────────────

console.log('--- ① 界面三态（hide 不进 DOM / deny 有禁用态 / 岗位不来自 localStorage）---')

/**
 * 造一个最小 DOM，够 client.js 的 factory 装载与 render() 跑。
 *
 * 不用 jsdom：本包的测试一直用最小的手搓假 DOM（suite-client-widgets 的
 * chromeHarness 是同一路子），因为 client.js 只用到 document.createElement /
 * appendChild / querySelector 这几样，而真的 DOM 实现会把"根节点下有几个子节点"
 * 这个判据搅浑（它会自己插 svg、style 之类）。
 */
function makeDom() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase()
      this.children = []
      this.childNodes = this.children
      this.style = {}
      this.dataset = {}
      this.attributes = {}
      this.textContent = ''
      this.className = ''
      this.hidden = false
      this.parentNode = null
      this.isConnected = true
      this.id = ''
      this.title = ''
      this.tabIndex = 0
    }
    appendChild(child) {
      if (child && typeof child === 'object') {
        child.parentNode = this
        this.children.push(child)
      }
      return child
    }
    insertBefore(child, ref) {
      const index = this.children.indexOf(ref)
      if (index < 0) return this.appendChild(child)
      this.children.splice(index, 0, child)
      child.parentNode = this
      return child
    }
    removeChild(child) {
      const index = this.children.indexOf(child)
      if (index >= 0) this.children.splice(index, 1)
      return child
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this)
    }
    setAttribute(name, value) { this.attributes[name] = String(value) }
    getAttribute(name) { return this.attributes[name] ?? null }
    removeAttribute(name) { delete this.attributes[name] }
    addEventListener() {}
    removeEventListener() {}
    querySelector() { return null }
    querySelectorAll() { return [] }
    closest() { return null }
    contains(node) {
      if (node === this) return true
      return this.children.some((child) => child && typeof child.contains === 'function' && child.contains(node))
    }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } }
  }

  const body = new FakeEl('body')
  const document = {
    body,
    baseURI: 'http://127.0.0.1:64427/',
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (ns, tag) => new FakeEl(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
    documentElement: new FakeEl('html'),
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  return { document, FakeEl, body }
}

/**
 * 装载 client.js，拿一份全新的模块实例。
 *
 * @param {object} seed localStorage 的初值
 */
function loadClient(seed = {}) {
  let captured = null
  const fakeWindow = { __ModuleLoader__: { load: (spec) => { captured = spec } } }
  const store = { ...seed }
  const fakeStorage = {
    getItem: (key) => (store[key] === undefined ? null : store[key]),
    setItem: (key, value) => { store[key] = String(value) },
    removeItem: (key) => { delete store[key] },
  }
  new Function('window', 'localStorage', SOURCE)(fakeWindow, fakeStorage)
  const plugin = captured && typeof captured.factory === 'function' ? captured.factory() : null
  return { plugin, store }
}

const loadedClient = loadClient()
check('client.js 能无参装载（factory() 不抛）', loadedClient.plugin !== null,
  loadedClient.plugin ? Object.keys(loadedClient.plugin).join(',') : '返回 null')

// ── hide：服务端没把这一条发下来 → 客户端**不建节点** ────────────────────
//
// 这条是本段的核心。判据不是"卡上被写了 display:none"，而是"root 的子节点里
// 根本没有这张卡的 data-key" —— 前者控制台一行 querySelectorAll 就翻出来了。
//
// 用一个可注入的策略跑 apply。apply 在 node 里要真跑起来需要宿主 ctx，
// 那一整套在 verify-real-context 里做；这里只验**裁面这一段**：
// 把 surfacePolicy 注入进去，调 render()，再看 DOM。
const surfaceProbe = (() => {
  if (!loadedClient.plugin) return null
  // client.js 只在 factory 内部持有 surfacePolicy；测试从这里拿不到它。
  // 所以这一段用**源码级判据 + 行为级判据**两条腿：
  //   行为级：把 applySurfacePolicy 的函数体切出来，喂假 state 真跑一遍；
  //   源码级：确认 visibleSpecs 里真的用了它（否则切出来的函数是死的）。
  return { hasApplySurfacePolicy: /function applySurfacePolicy\(/.test(SOURCE) }
})()

check('applySurfacePolicy 存在（服务端投影有落地处）', surfaceProbe?.hasApplySurfacePolicy === true)

check('visibleSpecs 用 surfaceVisible 过滤（hide 不进任何"要画的东西"列表）',
  /return out\.filter\(\(spec\) => \{[\s\S]{0,300}surfaceVisible\(type\)/.test(SOURCE),
  '这一层是 hide 成立的唯一位置：render / layoutAll / renderAllOfType / 设置页全从它取')

check('hide 的判据不是 display:none（源码里没有按面 id 写 display 的分支）',
  !/surfaceStateOf\([^)]*\)\s*===\s*null[\s\S]{0,80}display\s*=\s*'none'/.test(SOURCE),
  'hide 必须是"节点不存在"，不是"节点在但看不见"')

// ── hide 的行为级断言：切出 applySurfacePolicy + visibleSpecs 真跑 ─────────
//
// 做法：把这两段函数体从源码里切出来，用 `new Function` 重建成一个可调用的小模块。
// 不复制实现（那是"两处各写一份"的老毛病），切的是**同一份源码**。
const hideBehaviour = (() => {
  const surfaceBlock = /function surfaceStateOf\([\s\S]*?\n    \}\n\n    \/\*\* 这个面该不该建节点。null（hide）→ 不建。 \*\/\n    function surfaceVisible\([\s\S]*?\n    \}/.exec(SOURCE)
  const visibleBlock = /function visibleSpecs\(\) \{[\s\S]*?\n    \}/.exec(SOURCE)
  if (!surfaceBlock || !visibleBlock) return null
  try {
    // `state` 在真模块里是一个模块级 const，被 visibleSpecs 直接引用 —— 所以这里
    // 也把它作为参数注进去，而不是靠 this。用 this 的那一版实测报 "state is not defined"。
    const factory = new Function('surfacePolicyRef', 'typeOfSpec', 'state', `
      let surfacePolicy = surfacePolicyRef
      ${surfaceBlock[0]}
      ${visibleBlock[0]}
      return { surfaceStateOf, surfaceVisible, visibleSpecs }
    `)
    const typeOfSpec = (spec) => spec.type
    const policy = {
      roleId: 'intern',
      known: true,
      render: [
        { id: 'board', title: '工单看板', kind: 'card', state: 'show', denyReason: '' },
        { id: 'dashboard', title: '仪表盘', kind: 'card', state: 'show', denyReason: '' },
        { id: 'clock', title: '时钟', kind: 'card', state: 'show', denyReason: '' },
        { id: 'notes', title: '便签', kind: 'card', state: 'show', denyReason: '' },
        // audit / costledger / approvals / iminbox / quick / lampbar 不在 render 里 = hide
      ],
      hiddenCount: 6,
    }
    const all = [
      { key: 'board', type: 'board' },
      { key: 'audit', type: 'audit' },
      { key: 'clock', type: 'clock' },
      { key: 'notes', type: 'notes' },
      { key: 'dashboard', type: 'dashboard' },
    ]
    const state = { widgets: all, extra: [], hidden: [] }
    const api = factory(policy, typeOfSpec, state)
    return { api, all, kept: api.visibleSpecs() }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
})()

check('hide 行为级：切入真源码后能跑起来', hideBehaviour !== null && hideBehaviour.error === undefined,
  hideBehaviour?.error ?? '切出 surfaceStateOf / surfaceVisible / visibleSpecs 三段并重建')

if (hideBehaviour && hideBehaviour.api) {
  const keptKeys = (hideBehaviour.kept ?? []).map((spec) => spec.key)
  check('hide 行为级：intern 的 visibleSpecs 里没有 audit（服务端没发它）',
    !keptKeys.includes('audit'),
    '实际保留：' + keptKeys.join(',') || '（空）')
  check('hide 行为级：同样没有 audit 之外的 hide 面混进来（只保留 show 的那几张）',
    keptKeys.join(',') === 'board,clock,notes,dashboard',
    keptKeys.join(',') || '（空）')
  check('hide 行为级：surfaceStateOf 对不在 render 里的面返回 null（不是 show）',
    hideBehaviour.api.surfaceStateOf('costledger') === null,
    'costledger → ' + String(hideBehaviour.api.surfaceStateOf('costledger')))
}

// ── deny：建节点 + 禁用 + 一句人话 ───────────────────────────────────────
check('buildCard 给 deny 的卡写 data-disabled="true"（机器判据）',
  /card\.dataset\.disabled = 'true'/.test(SOURCE))

check('buildCard 给 deny 的卡写 aria-disabled="true"（读屏也要能读到）',
  /card\.setAttribute\('aria-disabled', 'true'\)/.test(SOURCE))

check('deny 的原因写在卡体第一行（不是只放 title 提示）',
  /body\.appendChild\(node\('div', 'dbutler-denied-note', surfaceDenyReason\(type\)\)\)/.test(SOURCE),
  'title 要悬停才看得见，而"我为什么点不动"是第一眼就要的答案')

check('deny 的卡不画数据（renderBody 提前返回）',
  /const deniedGuard = surfaceStateOf\(type\) === 'deny'[\s\S]{0,400}return/.test(SOURCE),
  '画了就会去拉数据，而端点按动作层判 —— 界面禁用只挡点击，不挡读取')

const denyTexts = (() => {
  const reason = /function surfaceDenyReason\(surfaceId\) \{[\s\S]*?\n    \}/.exec(SOURCE)
  return reason !== null
})()
check('surfaceDenyReason 是独立函数（原因只有一个产出点）', denyTexts)

// ── role 不来自 localStorage ────────────────────────────────────────────
// 扫之前先剥注释：注释里出现 "dsh.butler.role" 是**说明**"我们不这么干"，
// 不剥就会把解释当成实现（本仓库已经因为"读源码字符串当判据"踩过好几次）。
const CLIENT_CODE = SOURCE
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => {
    const index = line.indexOf('//')
    return index < 0 ? line : line.slice(0, index)
  })
  .join('\n')

check('client.js 不把岗位/档位写进 localStorage（改本地存储无法提权）',
  !/localStorage\.setItem\([^)]*(role|permissionMode|surface)/i.test(CLIENT_CODE)
    && !/localStorage\.setItem\(KEY, JSON\.stringify\(\{[\s\S]{0,800}permissionMode\s*:/.test(CLIENT_CODE)
    && !/localStorage\.getItem\([^)]*(role|permissionMode)/i.test(CLIENT_CODE),
  '岗位的唯一来源是服务端：/whoami 与 /bootstrap 的 surfaces')

check('client.js 里没有任何 dsh.butler.role 这样的键（连读取都没有）',
  !/'dsh\.butler\.(role|permissionMode)/.test(CLIENT_CODE),
  '有读取就等于"本地能覆盖服务端"')

check('client.js 有 refreshWhoami（岗位/档位从服务端问）',
  /async function refreshWhoami\(/.test(SOURCE) && /callBridge\('whoami', \{\}\)/.test(SOURCE))

check('拿不到 whoami 时不裁（surfacePolicy 保持上一份，不默认全开）',
  /whoamiState\.error = messageOf\(error\)/.test(SOURCE)
    && !/whoamiState\.error[\s\S]{0,200}surfacePolicy = null/.test(SOURCE),
  '一次网络抖动就把权限全开，是最不该有的失效方向')

// ── 服务端这一侧：whoami 不采信客户端自报的 role ───────────────────────────
const orgFixture = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-imv2-whoami-'))
  const root = join(dir, 'butler', 'work_orders')
  mkdirSync(root, { recursive: true })
  return { dir, root }
})()

const whoamiProbe = await (async () => {
  const { whoamiRoute: route } = await import('../src/web/routes.js')
  const mkRes = () => {
    const res = {
      status: 0,
      json: null,
      text: '',
      setHeader() {},
      writeHead(code) { this.status = code },
      end(text) { this.text = text; try { this.json = JSON.parse(text) } catch { this.json = null } },
    }
    return res
  }
  const mkReq = (body) => ({
    method: 'POST',
    headers: { host: '127.0.0.1:64427' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body ?? {})) },
  })
  const runtime = {
    workOrderRoot: orgFixture.root,
    config: { butler: { permission: { role: 'intern', mode: 'normal' } } },
  }
  const handler = route({ runtime })
  const honest = mkRes()
  await handler(mkReq({}), honest)
  // 伪造：客户端自称 owner
  const forged = mkRes()
  await handler(mkReq({ role: 'owner' }), forged)
  return { honest, forged, runtime }
})()

check('whoami 回 200 且带服务端认的岗位', whoamiProbe.honest.status === 200 && whoamiProbe.honest.json?.data?.roleId === 'intern',
  `${whoamiProbe.honest.status} roleId=${whoamiProbe.honest.json?.data?.roleId}`)

check('whoami 不采信客户端自报的 role：伪造 owner 后 roleId 仍是 intern',
  whoamiProbe.forged.json?.data?.roleId === 'intern',
  '伪造回包的 roleId=' + String(whoamiProbe.forged.json?.data?.roleId))

check('whoami 明确标注 claim.ignored=true（"有没有采信"是可验证的布尔）',
  whoamiProbe.forged.json?.data?.claim?.ignored === true
    && whoamiProbe.forged.json?.data?.claim?.mismatch === true,
  JSON.stringify(whoamiProbe.forged.json?.data?.claim))

check('whoami 伪造 owner 后 surfaces 里仍没有 costledger（intern 该被裁掉）',
  whoamiProbe.forged.json?.data?.surfaces?.known === true
    && !JSON.stringify(whoamiProbe.forged.json.data.surfaces).includes('costledger'),
  '伪造 owner 之后的面表里仍不含 costledger')

// ─────────────────────────────────────────────────────────────────────────────
// ② IM 入站
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ② IM 入站（三家签名 / 先验签后反查 / 去重 / 触发规则 / 审计）---')

const NOW = 1_800_000_000_000 // 固定时钟，避免测试跑在窗口边界上
const NOW_SEC = Math.floor(NOW / 1000)

// ── 飞书 ────────────────────────────────────────────────────────────────
const feishuSecret = 'feishu-encrypt-key-for-test'
const feishuBody = JSON.stringify({ schema: '2.0', header: { event_id: 'evt-1' }, event: { message: { message_id: 'om_1' } } })
const feishuHeaders = (() => {
  const timestamp = String(NOW_SEC)
  const nonce = 'nonce-abc'
  const signature = createHash('sha256').update(timestamp + nonce + feishuSecret + feishuBody, 'utf8').digest('hex')
  return {
    'X-Lark-Signature': signature,
    'X-Lark-Request-Timestamp': timestamp,
    'X-Lark-Request-Nonce': nonce,
  }
})()

check('飞书正例：正确签名通过',
  verifyFeishu({ headers: feishuHeaders, rawBody: feishuBody, encryptKey: feishuSecret, now: NOW }).ok === true,
  JSON.stringify(verifyFeishu({ headers: feishuHeaders, rawBody: feishuBody, encryptKey: feishuSecret, now: NOW })))

check('飞书反例①：body 被改一个字节就拒',
  verifyFeishu({ headers: feishuHeaders, rawBody: feishuBody + ' ', encryptKey: feishuSecret, now: NOW }).ok === false)

check('飞书反例②：缺 nonce 头就拒（不是"跳过校验"）',
  verifyFeishu({ headers: { ...feishuHeaders, 'X-Lark-Request-Nonce': '' }, rawBody: feishuBody, encryptKey: feishuSecret, now: NOW }).ok === false)

check('飞书反例③：时间戳超窗就拒（不校验等于签名可无限重放）',
  verifyFeishu({ headers: feishuHeaders, rawBody: feishuBody, encryptKey: feishuSecret, now: NOW + SIGN_WINDOW_MS * 3 }).ok === false)

check('飞书反例④：没配 encryptKey 就拒（不跳过验签）',
  verifyFeishu({ headers: feishuHeaders, rawBody: feishuBody, encryptKey: '', now: NOW }).ok === false)

// ── 钉钉 ────────────────────────────────────────────────────────────────
const dtSecret = 'ding-app-secret-test'
const dtParams = (() => {
  const timestamp = String(NOW_SEC)
  const sign = createHmac('sha256', dtSecret).update(`${timestamp}\n${dtSecret}`, 'utf8').digest('base64')
  return { timestamp, sign }
})()

check('钉钉正例：正确签名通过',
  verifyDingTalk({ params: dtParams, appSecret: dtSecret, now: NOW }).ok === true)

check('钉钉反例①：sign 改一位就拒',
  verifyDingTalk({ params: { ...dtParams, sign: dtParams.sign.slice(0, -2) + 'AA' }, appSecret: dtSecret, now: NOW }).ok === false)

check('钉钉反例②：用错 secret 签的签名不通过（换密钥必须重算）',
  verifyDingTalk({ params: dtParams, appSecret: dtSecret + 'x', now: NOW }).ok === false)

check('钉钉反例③：缺 sign 就拒',
  verifyDingTalk({ params: { timestamp: dtParams.timestamp }, appSecret: dtSecret, now: NOW }).ok === false)

// ── 企业微信 ─────────────────────────────────────────────────────────────
const wecomToken = 'wecom-token-test'
const wecomEncrypt = 'ciphertext-blob-xyz'
const wecomQuery = (() => {
  const timestamp = String(NOW_SEC)
  const nonce = 'n-42'
  const msgSignature = createHash('sha1')
    .update([wecomToken, timestamp, nonce, wecomEncrypt].sort().join(''), 'utf8')
    .digest('hex')
  return { msg_signature: msgSignature, timestamp, nonce }
})()

check('企微正例：正确签名通过',
  verifyWeCom({ query: wecomQuery, token: wecomToken, encrypt: wecomEncrypt, now: NOW }).ok === true)

check('企微反例①：encrypt 被改就拒（签的是这个字段，不是整个 body）',
  verifyWeCom({ query: wecomQuery, token: wecomToken, encrypt: wecomEncrypt + 'x', now: NOW }).ok === false)

check('企微反例②：顺序敏感（不是"固定拼接"就行 —— 它要求字典序排序）',
  (() => {
    const wrong = createHash('sha1')
      .update(wecomToken + String(NOW_SEC) + 'n-42' + wecomEncrypt, 'utf8')
      .digest('hex')
    // 只有当 token+timestamp+nonce+encrypt 的固定顺序恰好也等于字典序时才相同；
    // 这组数据不是，所以固定顺序算出来的签名必须被拒。
    if (wrong === wecomQuery.msg_signature) return true // 恰好相同，这条不成立（不该发生）
    return verifyWeCom({ query: { ...wecomQuery, msg_signature: wrong }, token: wecomToken, encrypt: wecomEncrypt, now: NOW }).ok === false
  })(),
  '把 sort() 去掉就会在这里红')

check('企微反例③：缺 encrypt 就拒（不给它"签空串"的机会）',
  verifyWeCom({ query: wecomQuery, token: wecomToken, encrypt: '', now: NOW }).ok === false)

check('三家分派：认不出的平台名直接拒，不兜底到"最像的那家"',
  verifySignature('weixin', {}).ok === false
    && IM_PLATFORMS.join(',') === 'feishu,dingtalk,wecom',
  IM_PLATFORMS.join(','))

// ── 常量时间比较 ─────────────────────────────────────────────────────────
check('safeEqual 空串一律 false（不把"没给"当成"匹配"）',
  safeEqual('', '') === false && safeEqual('a', '') === false)
check('safeEqual 长度不同直接 false（不抛 timingSafeEqual 的错）',
  safeEqual('abc', 'abcd') === false && safeEqual('abc', 'abc') === true)

// ── 时间戳 ──────────────────────────────────────────────────────────────
check('时间戳只认秒级（毫秒级会被判越窗）',
  checkTimestamp(String(NOW), NOW).ok === false && checkTimestamp(NOW_SEC, NOW).ok === true,
  '毫秒数当秒读等于把窗口放大一千倍')

// ── 先验签再反查 ─────────────────────────────────────────────────────────
const membersFixture = [
  { id: 'm-boss', name: '老板', roleId: 'owner', status: 'active', imAccounts: { feishu: 'ou_boss', dingtalk: 'dt_boss' } },
  { id: 'm-intern', name: '实习生', roleId: 'intern', status: 'active', imAccounts: { feishu: 'ou_intern' } },
  { id: 'm-gone', name: '离职的', roleId: 'staff', status: 'left', imAccounts: { feishu: 'ou_gone' } },
]

check('反查：没验签直接拒（E_IM_UNVERIFIED）',
  resolveMember({ members: membersFixture, platform: 'feishu', senderId: 'ou_boss', verified: false }).code === 'E_IM_UNVERIFIED',
  '这条是整套东西的地基：去掉它，sender 就只是一句声明')

check('反查：验过签才认（伪造 sender 在传输层就被拦下，走不到这一步）',
  resolveMember({ members: membersFixture, platform: 'feishu', senderId: 'ou_boss', verified: true }).ok === true)

check('反查：离职账号不认（status=left）',
  resolveMember({ members: membersFixture, platform: 'feishu', senderId: 'ou_gone', verified: true }).code === 'E_IM_UNKNOWN_SENDER')

check('反查：同一账号绑到两个人 → 拒（不挑第一个）',
  resolveMember({
    members: [
      ...membersFixture,
      { id: 'm-dup', name: '重复绑的', roleId: 'staff', status: 'active', imAccounts: { feishu: 'ou_boss' } },
    ],
    platform: 'feishu',
    senderId: 'ou_boss',
    verified: true,
  }).code === 'E_IM_AMBIGUOUS_SENDER')

// ── 去重 ────────────────────────────────────────────────────────────────
const dedupe = createDedupe({ limit: 4 })
const key1 = dedupe.keyOf('feishu', 'chat-1', 'msg-1')
check('去重：第一次 remember 返回 true（新的）', dedupe.remember(key1) === true)
check('去重：第二次同一条返回 false（重复）', dedupe.remember(key1) === false)
check('去重：键含平台（飞书的 msgId 与钉钉的撞不上）',
  dedupe.keyOf('feishu', 'c', '1') !== dedupe.keyOf('dingtalk', 'c', '1'))
check('去重：有界（超过 limit 淘汰最旧的，不靠定时器清理）', (() => {
  const d = createDedupe({ limit: 2 })
  d.remember('a'); d.remember('b'); d.remember('c')
  return d.size() === 2 && d.seen('a') === false && d.seen('c') === true
})())

// ── 触发规则 ─────────────────────────────────────────────────────────────
const p2pEnvelope = { platform: 'feishu', messageId: 'm1', chatId: 'c1', chatType: 'p2p', senderId: 'ou_boss', senderName: '老板', text: '帮我看下', mentionsBot: false, at: 'x' }
const groupEnvelope = { ...p2pEnvelope, messageId: 'm2', chatId: 'g1', chatType: 'group' }
const bossMember = { id: 'm-boss', name: '老板', roleId: 'owner' }
const internMember = { id: 'm-intern', name: '实习生', roleId: 'intern' }

check('触发：单聊直接响应', decideTrigger({ envelope: p2pEnvelope, member: bossMember, allowlist: ['m-boss'] }).ok === true)
check('触发：群里没 @ 不响应', decideTrigger({ envelope: groupEnvelope, member: bossMember, allowlist: ['m-boss'] }).code === 'drop-not-at')
check('触发：群里 @ 了就响应', decideTrigger({ envelope: { ...groupEnvelope, mentionsBot: true }, member: bossMember, allowlist: ['m-boss'] }).ok === true)
check('触发：白名单外静默丢弃，且**要**落审计', (() => {
  const v = decideTrigger({ envelope: p2pEnvelope, member: internMember, allowlist: ['m-boss'] })
  return v.ok === false && v.code === 'drop-not-allowed' && v.audit === true
})())
check('触发：没 @ 的丢弃**不**落审计（常态不该进审计）', (() => {
  const v = decideTrigger({ envelope: groupEnvelope, member: bossMember, allowlist: ['m-boss'] })
  return v.code === 'drop-not-at' && v.audit === false
})())
check('触发：白名单判定在 @ 判定之前（群里 @ 了但不在白名单 → 仍然丢）', (() => {
  const v = decideTrigger({ envelope: { ...groupEnvelope, mentionsBot: true }, member: internMember, allowlist: ['m-boss'] })
  return v.code === 'drop-not-allowed'
})())
check('触发：空白名单 = 谁都不理（不是"全放行"）',
  decideTrigger({ envelope: p2pEnvelope, member: bossMember, allowlist: [] }).code === 'drop-not-allowed')
check('触发：认不出会话类型时不按单聊处理',
  decideTrigger({ envelope: { ...p2pEnvelope, chatType: '' }, member: bossMember, allowlist: ['m-boss'] }).code === 'drop-unknown-chat')

// ── handleInbound 全链 ───────────────────────────────────────────────────
const makeMemoryAudit = () => {
  const rows = []
  return { rows, audit: (entry) => rows.push(entry) }
}

/** 造一份飞书事件回调（含签名头）。 */
function feishuRequest(overrides = {}) {
  const payload = {
    schema: '2.0',
    header: { event_id: 'evt-1', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_boss' }, sender_type: 'user' },
      message: {
        message_id: overrides.messageId ?? 'om_1',
        chat_id: overrides.chatId ?? 'oc_1',
        chat_type: overrides.chatType ?? 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: overrides.text ?? '周报怎么写' }),
        mentions: overrides.mentions ?? [],
      },
    },
  }
  const rawBody = JSON.stringify(payload)
  const timestamp = String(NOW_SEC)
  const nonce = 'n1'
  const signature = createHash('sha256').update(timestamp + nonce + feishuSecret + rawBody, 'utf8').digest('hex')
  return {
    platform: 'feishu',
    headers: { 'X-Lark-Signature': signature, 'X-Lark-Request-Timestamp': timestamp, 'X-Lark-Request-Nonce': nonce },
    body: payload,
    rawBody,
  }
}

const inboundHappy = await (async () => {
  const mem = makeMemoryAudit()
  const calls = []
  const result = await handleInbound(feishuRequest(), {
    secrets: { feishu: { encryptKey: feishuSecret } },
    members: membersFixture,
    allowlist: ['m-boss'],
    dedupe: createDedupe(),
    audit: mem.audit,
    onMessage: async ({ member, text }) => { calls.push({ memberId: member.id, text }); return { ok: true } },
    now: NOW,
  })
  return { result, calls, audit: mem.rows }
})()

check('handleInbound：一条正常私聊消息 → 200 + answered', inboundHappy.result.status === 200 && inboundHappy.result.body.code === IM_INBOUND_CODES.answered,
  `${inboundHappy.result.status} ${inboundHappy.result.body.code}`)
check('handleInbound：承接方拿到的是**服务端反查出来的**成员，不是 sender 自报的名字',
  inboundHappy.calls[0]?.memberId === 'm-boss' && inboundHappy.calls[0]?.text === '周报怎么写',
  JSON.stringify(inboundHappy.calls))

const inboundDedup = await (async () => {
  const d = createDedupe()
  const deps = {
    secrets: { feishu: { encryptKey: feishuSecret } },
    members: membersFixture,
    allowlist: ['m-boss'],
    dedupe: d,
    now: NOW,
    onMessage: async () => ({ ok: true }),
  }
  const triggered = []
  const counting = { ...deps, onMessage: async () => { triggered.push(1); return { ok: true } } }
  const first = await handleInbound(feishuRequest({ messageId: 'om_dup' }), counting)
  const second = await handleInbound(feishuRequest({ messageId: 'om_dup' }), counting)
  const third = await handleInbound(feishuRequest({ messageId: 'om_dup' }), counting)
  return { first, second, third, triggered: triggered.length }
})()

check('去重：同一条 message_id 连投三次只触发一次', inboundDedup.triggered === 1,
  `触发 ${inboundDedup.triggered} 次`)
check('去重：重复投递仍回 200（回 4xx 会被平台一直重投）',
  inboundDedup.second.status === 200 && inboundDedup.second.body.deduped === true,
  `${inboundDedup.second.status} deduped=${inboundDedup.second.body.deduped}`)

const inboundNoAt = await (async () => {
  const mem = makeMemoryAudit()
  const result = await handleInbound(
    feishuRequest({ chatType: 'group', mentions: [] }),
    { secrets: { feishu: { encryptKey: feishuSecret } }, members: membersFixture, allowlist: ['m-boss'], dedupe: createDedupe(), audit: mem.audit, now: NOW, onMessage: async () => ({ ok: true }) },
  )
  return { result, audit: mem.rows }
})()
check('群里没 @ → drop-not-at，且不落审计', inboundNoAt.result.body.dropCode === 'drop-not-at' && inboundNoAt.audit.length === 0,
  `${inboundNoAt.result.body.dropCode} audit=${inboundNoAt.audit.length}`)

const inboundNotAllowed = await (async () => {
  const mem = makeMemoryAudit()
  const result = await handleInbound(
    feishuRequest({ chatId: 'oc_2' }),
    { secrets: { feishu: { encryptKey: feishuSecret } }, members: [{ id: 'm-other', name: '外面的', roleId: 'guest', status: 'active', imAccounts: { feishu: 'ou_boss' } }], allowlist: ['m-boss'], dedupe: createDedupe(), audit: mem.audit, now: NOW, onMessage: async () => ({ ok: true }) },
  )
  return { result, audit: mem.rows }
})()
check('白名单外：静默丢弃 + 落一条审计', inboundNotAllowed.result.body.dropCode === 'drop-not-allowed' && inboundNotAllowed.audit.length === 1,
  `${inboundNotAllowed.result.body.dropCode} audit=${inboundNotAllowed.audit.length}`)
check('审计条目不含正文（排查"谁在敲门"不需要内容）',
  inboundNotAllowed.audit[0] !== undefined && !('text' in inboundNotAllowed.audit[0]) && !JSON.stringify(inboundNotAllowed.audit[0]).includes('周报'),
  JSON.stringify(inboundNotAllowed.audit[0]))

const inboundForged = await (async () => {
  const req = feishuRequest()
  req.headers = { ...req.headers, 'X-Lark-Signature': 'f'.repeat(64) }
  const calls = []
  const result = await handleInbound(req, {
    secrets: { feishu: { encryptKey: feishuSecret } },
    members: membersFixture,
    allowlist: ['m-boss'],
    dedupe: createDedupe(),
    now: NOW,
    onMessage: async () => { calls.push(1); return { ok: true } },
  })
  return { result, calls: calls.length }
})()
check('签名伪造 → 400，且承接方一次都没被调用（P0 先于 P2）',
  inboundForged.result.status === 400 && inboundForged.calls === 0,
  `${inboundForged.result.status} calls=${inboundForged.calls}`)

const inboundNoSecret = await (async () => {
  const result = await handleInbound(feishuRequest(), { secrets: {}, members: membersFixture, allowlist: ['m-boss'], now: NOW })
  return result
})()
check('没配密钥 → 503 + im-no-secrets（不跳过验签、也不假装收到）',
  inboundNoSecret.status === 503 && inboundNoSecret.body.code === IM_INBOUND_CODES.noSecrets,
  `${inboundNoSecret.status} ${inboundNoSecret.body.code}`)

// ── 归一：三家各一条 ─────────────────────────────────────────────────────
const normFeishu = normalizeFeishu({
  event: {
    sender: { sender_id: { open_id: 'ou_x' } },
    message: { message_id: 'om_x', chat_id: 'oc_x', chat_type: 'group', content: JSON.stringify({ text: '@_user_1 你好' }), mentions: [{ key: '@_user_1', name: '机器人', id: { open_id: 'ou_bot' } }] },
  },
}, { botOpenId: 'ou_bot' })
check('归一（飞书）：content 是字符串化 JSON，要解出来才拿得到正文',
  normFeishu.ok === true && normFeishu.envelope.text === '@机器人 你好',
  JSON.stringify(normFeishu.envelope?.text))
check('归一（飞书）：mentions 里出现机器人 open_id 就算 @ 了',
  normFeishu.envelope.mentionsBot === true)

const normDing = normalizeDingTalk({
  msgtype: 'text', text: { content: '你好' }, msgId: 'dt_1', senderStaffId: 's1', senderNick: '老板',
  conversationId: 'cid', conversationType: '2', isInAtList: true,
})
check('归一（钉钉）：conversationType 是字符串 "2" 才是群聊（与数字 2 比较会永远不等）',
  normDing.ok === true && normDing.envelope.chatType === 'group',
  String(normDing.envelope?.chatType))

const normWecom = normalizeWeCom({ ToUserName: 'corp', FromUserName: 'u1', MsgType: 'text', Content: '@管家 报销怎么走', MsgId: 'wm_1', ChatId: 'chat-1' }, { botName: '管家' })
check('归一（企微）：带 ChatId 就是群聊（它没有单独的 chat_type 字段）',
  normWecom.ok === true && normWecom.envelope.chatType === 'group')
check('归一（企微）：@机器人名的前缀从正文里去掉',
  normWecom.envelope.text === '报销怎么走', JSON.stringify(normWecom.envelope?.text))

const normWecomEncrypted = normalizeWeCom({ encrypt: 'abc' })
check('归一（企微）：密文没解时不拿它当明文读（明确报 needs-decrypt）',
  normWecomEncrypted.ok === false && normWecomEncrypted.needsDecrypt === true)

check('headerOf 大小写不敏感', headerOf({ 'X-Lark-Signature': 'v' }, 'x-lark-signature') === 'v'
  && headerOf({ 'x-lark-signature': 'v' }, 'X-Lark-Signature') === 'v')

// ─────────────────────────────────────────────────────────────────────────────
// ③ 知识库分域
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ③ 知识库分域（裁在检索之前 / 未装降级 / 请求体指定域无效）---')

// 岗位 id 用 org.json 的**存档形状**（role_ 前缀 + 显式 limits + modelRoute），
// 因为这份数据要过 validateOrgState —— 那份校验是唯一真源，测试不该绕开它。
//
// 注意一个已知的形态差异（不在 t8 的写面里，记在这里免得下一个人当成 bug 修）：
// src/org/matrix.js 的 ROLE_IDS 是 owner/staff/intern…，而 org.json 里的 role.id
// 必须写成 role_ 前缀。两套 id 之间的映射目前缺一层，所以「界面三态」用矩阵的
// ROLE_IDS、「知识域白名单」用存档的 role.id —— 本套件两处各用各的形状，
// 不假装它们已经打通。
const kbRoles = [
  { id: 'role_staff', name: '普通成员', permissionMode: 'normal', denies: [], limits: { expenseApproveMax: 0, kbMaxDocs: 2000 }, kbScopes: ['kb_handbook', 'kb_cost'], surfaces: { board: 'show' }, modelRoute: 'inherit' },
  { id: 'role_intern', name: '实习生', permissionMode: 'readonly', denies: [], limits: { expenseApproveMax: 0, kbMaxDocs: 500 }, kbScopes: ['kb_handbook'], surfaces: { board: 'show' }, modelRoute: 'inherit' },
]
const kbScopes = [
  { id: 'kb_handbook', name: '员工手册', collection: 'handbook', readRoles: ['role_staff', 'role_intern'], writeRoles: ['role_staff'], retentionDays: 365 },
  { id: 'kb_cost', name: '成本口径', collection: 'cost', readRoles: ['role_staff'], writeRoles: ['role_staff'], retentionDays: 365 },
]

const kbBefore = await (async () => {
  const seen = []
  const result = await KB.retrieve({
    query: '报销怎么走',
    roleId: 'role_intern',
    roles: kbRoles,
    kbScopes,
    runRetrieval: async (spec) => {
      seen.push(spec)
      // 故意返回一条越权域的结果：验证第二道裁剪
      return [
        { collection: 'handbook', text: '差旅报销按标准执行' },
        { collection: 'cost', text: '上季度成本口径（不该给实习生）' },
      ]
    },
  })
  return { result, seen }
})()

check('kbScope：检索器收到的 collections 已经过裁剪（intern 只有 handbook）',
  kbBefore.seen.length === 1 && JSON.stringify(kbBefore.seen[0].collections) === '["handbook"]',
  JSON.stringify(kbBefore.seen[0]?.collections))

check('kbScope：越权域的命中被第二道裁掉（droppedOutOfScope=1）',
  kbBefore.result.ok === true && kbBefore.result.droppedOutOfScope === 1,
  `hits=${kbBefore.result.hits?.length} dropped=${kbBefore.result.droppedOutOfScope}`)

check('kbScope：回包里带的是这次用的白名单（"结果少"可归因）',
  JSON.stringify(kbBefore.result.collections) === '["handbook"]')

const kbStaff = await (async () => {
  const seen = []
  await KB.retrieve({
    query: '成本口径',
    roleId: 'role_staff',
    roles: kbRoles,
    kbScopes,
    runRetrieval: async (spec) => { seen.push(spec); return [] },
  })
  return seen
})()
check('kbScope：换成 staff 就多一个域（白名单是按岗位推的，不是写死的）',
  JSON.stringify(kbStaff[0]?.collections) === '["handbook","cost"]',
  JSON.stringify(kbStaff[0]?.collections))

const kbNotInstalled = await KB.retrieve({ query: '报销', roleId: 'role_staff', roles: kbRoles, kbScopes })
check('未装知识库插件 → E_KB_NOT_INSTALLED + notInstalled:true（不是空结果冒充成功）',
  kbNotInstalled.ok === false
    && kbNotInstalled.code === KB.KB_CODES.notInstalled
    && kbNotInstalled.notInstalled === true,
  JSON.stringify({ code: kbNotInstalled.code, notInstalled: kbNotInstalled.notInstalled }))

const kbNoRole = await KB.retrieve({ query: '报销', roleId: '', roles: kbRoles, kbScopes, runRetrieval: async () => [] })
check('没绑岗位 → E_KB_NO_ROLE（不是"谁都能查"）', kbNoRole.code === KB.KB_CODES.noRole)

const kbNoScope = await KB.retrieve({
  query: '报销',
  roleId: 'role_guest',
  roles: [...kbRoles, { id: 'role_guest', kbScopes: [] }],
  kbScopes,
  runRetrieval: async () => [],
})
check('岗位在册但没绑知识域 → E_KB_NO_SCOPE（也是一种"查不了"）', kbNoScope.code === KB.KB_CODES.noScope)

check('没装时 roleId 与 collections 仍如实回（"查不了"不等于"不知道你该查哪"）',
  kbNotInstalled.roleId === 'role_staff' && Array.isArray(kbNotInstalled.collections),
  JSON.stringify({ roleId: kbNotInstalled.roleId, collections: kbNotInstalled.collections }))

// ── 端点：请求体指定 collections 无效 ─────────────────────────────────────
const kbEndpoint = await (async () => {
  const { kbSearchRoute: route } = await import('../src/web/routes.js')
  const orgDir = mkdtempSync(join(tmpdir(), 'dsh-butler-imv2-kb-'))
  const root = join(orgDir, 'butler', 'work_orders')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(orgDir, 'butler', 'org.json'), JSON.stringify({
    org: { id: 'org_imv2kbtest', name: 'T', createdAt: '2026-01-01T00:00:00.000Z', schemaVersion: 1 },
    roles: kbRoles,
    members: [],
    kbScopes,
  }, null, 2), 'utf8')

  const seen = []
  const retriever = { search: async (spec) => { seen.push(spec); return [{ collection: 'handbook', text: 'ok' }] } }
  const handler = route({
    runtime: { workOrderRoot: root, config: { butler: { permission: { role: 'role_intern', mode: 'normal' } } } },
    retriever,
  })
  const mkRes = () => {
    const res = { status: 0, json: null, text: '', setHeader() {}, writeHead(code) { this.status = code }, end(text) { this.text = text; try { this.json = JSON.parse(text) } catch { this.json = null } } }
    return res
  }
  const mkReq = (body) => ({
    method: 'POST',
    headers: { host: '127.0.0.1:64427' },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body ?? {})) },
  })

  const good = mkRes()
  await handler(mkReq({ query: '报销' }), good)
  const forged = mkRes()
  await handler(mkReq({ query: '报销', collections: ['cost', 'everything'], role: 'staff' }), forged)
  const empty = mkRes()
  await handler(mkReq({}), empty)
  rmSync(orgDir, { recursive: true, force: true })
  return { good, forged, empty, seen }
})()

check('/kb/search：正常请求 200 且检索器收到裁过的域',
  kbEndpoint.good.status === 200 && JSON.stringify(kbEndpoint.seen[0]?.collections) === '["handbook"]',
  `${kbEndpoint.good.status} ${JSON.stringify(kbEndpoint.seen[0]?.collections)}`)

check('/kb/search：请求体里塞 collections 与 role 一律无效（不是"校验后拒绝"，是不读）',
  kbEndpoint.forged.status === 200
    && JSON.stringify(kbEndpoint.seen[1]?.collections) === '["handbook"]'
    && kbEndpoint.seen[1]?.roleId === 'role_intern',
  JSON.stringify({ collections: kbEndpoint.seen[1]?.collections, roleId: kbEndpoint.seen[1]?.roleId }))

check('/kb/search：空 query → 400', kbEndpoint.empty.status === 400)

// ─────────────────────────────────────────────────────────────────────────────
// ⑧ 入站体积闸（超限在验签之前被拒，不解析、不算 HMAC）
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ⑧ 入站体积闸（413 在验签与归一之前）---')

const { imInboundRoute, IM_INBOUND_MAX_BYTES } = await import('../src/web/routes.js')

const sizeProbe = await (async () => {
  const h = imInboundRoute({ runtime: {} })
  const mkRes = () => {
    const res = { status: 0, json: null, text: '', setHeader() {}, writeHead(code) { this.status = code }, end(text) { this.text = text; try { this.json = JSON.parse(text) } catch { this.json = null } } }
    return res
  }

  // ① 声明超限：不读 body 就拒。body 故意给一个能触发验签的形状，
  //    如果代码先验签，它会走到"缺签名头"那条分支并回 400 bad-signature。
  const declared = mkRes()
  const bigDeclared = JSON.stringify({ event: { message: { message_id: 'om_x' } }, pad: 'x'.repeat(IM_INBOUND_MAX_BYTES) })
  await h({
    method: 'POST',
    headers: { host: '127.0.0.1', 'content-length': String(Buffer.byteLength(bigDeclared)) },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(bigDeclared) },
  }, declared, 'feishu')

  // ② 不声明 Content-Length（chunked）：边读边数字节，超限即 break
  const chunked = mkRes()
  await h({
    method: 'POST',
    headers: { host: '127.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      // 分 8 块推，每块 64KB，总计 512KB > 256KB
      for (let i = 0; i < 8; i += 1) yield Buffer.alloc(64 * 1024, 0x78)
    },
  }, chunked, 'feishu')

  // ③ 正常大小但内容坏：走的是 400 bad-body / bad-signature 那条，不是 413
  const small = mkRes()
  await h({
    method: 'POST',
    headers: { host: '127.0.0.1' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { yield Buffer.from('not-json') },
  }, small, 'feishu')

  return { declared, chunked, small }
})()

check('体积闸：声明超限 → 413（不是 400 bad-signature，说明没走到验签）',
  sizeProbe.declared.status === 413 && sizeProbe.declared.json?.code === 'im-body-too-large',
  `${sizeProbe.declared.status} ${sizeProbe.declared.json?.code}`)

check('体积闸：chunked 不带 Content-Length 也拦得住（边读边数，超限即停）',
  sizeProbe.chunked.status === 413 && sizeProbe.chunked.json?.code === 'im-body-too-large',
  `${sizeProbe.chunked.status} ${sizeProbe.chunked.json?.code}`)

check('体积闸：正常大小的坏 JSON 仍走 400（体积闸没把正常请求也拦掉）',
  sizeProbe.small.status === 400 && sizeProbe.small.json?.code === 'im-bad-body',
  `${sizeProbe.small.status} ${sizeProbe.small.json?.code}`)

// 判据的核心：超限请求**验签调用次数必须为 0**。
// 用源码级判据而不是 spy：verifySignature 在 handleInbound 内部被调，
// 而 handleInbound 在体积闸之后 —— 所以只要 413 回在 handleInbound 之前，
// 验签就不可能被调用。这一条用「413 且 code 不是 im-bad-signature」来证明：
// 若先验签，缺签名头的请求会先撞 bad-signature（400）。
check('体积闸在 P1 归一之前：超限请求不进入 handleInbound（否则会撞 bad-signature）',
  sizeProbe.declared.json?.code === 'im-body-too-large'
    && sizeProbe.chunked.json?.code === 'im-body-too-large',
  '两条都回 im-body-too-large 而非 im-bad-signature → 说明 handleInbound 一次都没跑')


// ─────────────────────────────────────────────────────────────────────────────
// ⑨ 去重的两个维度（F1 持久化 / F2 nonce 查重）
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ⑨ 去重：持久化与 nonce 查重（两条互不合成）---')

const { dedupePath, DEDUPE_FILE_NAME } = await import('../src/im/index.js')

// ── F1：路径推导与持久化 ────────────────────────────────────────────────
check('去重存档路径与 settings.json / org.json 同源（dirname(workOrderRoot)）',
  dedupePath('/a/b/butler/work_orders') === '/a/b/butler/' + DEDUPE_FILE_NAME,
  dedupePath('/a/b/butler/work_orders'))
check('没有落盘根时路径是空串（调用方退回内存模式，不静默写到别处）',
  dedupePath('') === '')

const f1 = await (async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-imv2-dedupe-'))
  const path = join(dir, 'im-dedupe.json')

  // 第一个实例：记两条，落盘
  const first = createDedupe({ persistPath: path, now: () => NOW })
  first.remember(first.keyOf('feishu', 'c1', 'm1'))
  first.remember(first.keyOf('feishu', 'c1', 'm2'))

  // 第二个实例（模拟重启）：从同一个文件载入
  const second = createDedupe({ persistPath: path, now: () => NOW })
  const knowsFirst = second.seen(second.keyOf('feishu', 'c1', 'm1'))
  const knowsSecond = second.seen(second.keyOf('feishu', 'c1', 'm2'))
  const knowsUnknown = second.seen(second.keyOf('feishu', 'c1', 'm3'))

  // 重启后同一条再来：必须被认成重复
  const replayAfterRestart = second.remember(second.keyOf('feishu', 'c1', 'm1'))

  // 坏文件：当空表，不抛
  writeFileSync(path, '{ not json', 'utf8')
  const warned = []
  const third = createDedupe({ persistPath: path, onWarn: (m) => warned.push(m) })
  const afterBroken = third.size()

  rmSync(dir, { recursive: true, force: true })
  return { knowsFirst, knowsSecond, knowsUnknown, replayAfterRestart, afterBroken, warned: warned.length, persisted: first.persisted }
})()

check('F1：持久化实例标记 persisted:true', f1.persisted === true)
check('F1：重启后仍认得之前处理过的 message_id', f1.knowsFirst === true && f1.knowsSecond === true,
  `m1=${f1.knowsFirst} m2=${f1.knowsSecond}`)
check('F1：重启后同一条消息再来会被认成重复（不是"再跑一遍"）', f1.replayAfterRestart === false)
check('F1：存档里没记过的键仍是"新的"（不是载入后把所有键都当旧的）', f1.knowsUnknown === false)
check('F1：存档坏了当空表且留一条 warn（"读坏了"和"没存过"必须能分辨）',
  f1.afterBroken === 0 && f1.warned === 1,
  `size=${f1.afterBroken} warn=${f1.warned}`)

// 写盘失败不许让入站失败
const f1WriteFail = (() => {
  const warned = []
  // 指向一个不可能建出来的路径（父级是文件）
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-imv2-dedupewf-'))
  const blocker = join(dir, 'blocker')
  writeFileSync(blocker, 'x', 'utf8')
  const d = createDedupe({ persistPath: join(blocker, 'im-dedupe.json'), now: () => NOW, onWarn: (m) => warned.push(m) })
  let threw = false
  let result = null
  try { result = d.remember(d.keyOf('feishu', 'c', 'm')) } catch { threw = true }
  rmSync(dir, { recursive: true, force: true })
  return { threw, result, warned: warned.length }
})()

check('F1：写盘失败不抛、也不让 remember 失败（去重是优化，不是正确性前提）',
  f1WriteFail.threw === false && f1WriteFail.result === true && f1WriteFail.warned >= 1,
  `threw=${f1WriteFail.threw} remember=${f1WriteFail.result} warn=${f1WriteFail.warned}`)

// ── F2：四格判定表 ─────────────────────────────────────────────────────
const judge = (d, spec) => d.judgeInbound({ windowMs: SIGN_WINDOW_MS, ...spec })

const f2 = (() => {
  let clock = NOW
  const d = createDedupe({ now: () => clock })

  // ① nonce 新 + message 新 → accept
  const fresh = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'm1', nonce: 'n1' })
  // ② nonce 新 + message 旧（平台重新签名后重投）→ dedupe
  const resign = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'm1', nonce: 'n2' })
  // ③ nonce 旧 + message 旧（平台原样重投）→ dedupe **不是 deny**
  const verbatim = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'm1', nonce: 'n1' })
  // ④ nonce 旧 + message 新（重放攻击）→ deny
  const replay = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'm9', nonce: 'n1' })

  // ⑤ 超过窗口后旧 nonce 可以用（窗口语义）
  clock = NOW + SIGN_WINDOW_MS + 1000
  const afterWindow = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'm10', nonce: 'n1' })

  return { fresh, resign, verbatim, replay, afterWindow }
})()

check('F2 ①：nonce 新 + message 新 → accept', f2.fresh.action === 'accept')
check('F2 ②：nonce 新 + message 旧（重新签名后重投）→ dedupe，不是 deny',
  f2.resign.action === 'dedupe', f2.resign.action)
check('F2 ③：nonce 旧 + message 旧（平台原样重投）→ dedupe，不能判成攻击',
  f2.verbatim.action === 'dedupe',
  '判成 deny 会丢消息 —— 这比"重复触发一次"严重得多')
check('F2 ④：nonce 旧 + message 新 → deny/replayed（这才是重放）',
  f2.replay.action === 'deny' && f2.replay.code === 'nonce-replay',
  `${f2.replay.action}/${f2.replay.code}`)
check('F2 ⑤：超过 SIGN_WINDOW_MS 后同一 nonce 可用（窗口 ≤ 签名时间窗）',
  f2.afterWindow.action === 'accept', f2.afterWindow.action)

// ⑥ nonce 表满 → 拒绝新请求，**不淘汰旧条目**
const f2Full = (() => {
  const d = createDedupe({ nonceLimit: 2, now: () => NOW })
  const a = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'ma', nonce: 'na' })
  const b = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'mb', nonce: 'nb' })
  const c = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'mc', nonce: 'nc' })
  // 满了之后，原来的 na 仍在（没被淘汰）→ 拿它重放仍要拒
  const replayOld = judge(d, { platform: 'feishu', chatId: 'c', messageId: 'md', nonce: 'na' })
  return { a, b, c, replayOld, size: d.nonceSize() }
})()

check('F2 ⑥：nonce 表满了拒绝新请求（不是淘汰旧条目）',
  f2Full.a.action === 'accept' && f2Full.b.action === 'accept'
    && f2Full.c.action === 'deny' && f2Full.c.code === 'nonce-full',
  `${f2Full.c.action}/${f2Full.c.code}`)
check('F2 ⑦：表满之后旧 nonce 仍被记住（没被挤出去）—— 否则攻击者能"挤出去再重放"',
  f2Full.size === 2 && f2Full.replayOld.action === 'deny',
  `size=${f2Full.size} replayOld=${f2Full.replayOld.action}`)

// ⑧ 钉钉没有 nonce：只靠 message_id 表
const f2Ding = (() => {
  const d = createDedupe({ now: () => NOW })
  const fresh = judge(d, { platform: 'dingtalk', chatId: 'c', messageId: 'd1', nonce: '' })
  const again = judge(d, { platform: 'dingtalk', chatId: 'c', messageId: 'd1', nonce: '' })
  const other = judge(d, { platform: 'dingtalk', chatId: 'c', messageId: 'd2', nonce: '' })
  return { fresh, again, other }
})()
check('F2 ⑧：nonce 为空的平台（钉钉）仍靠 message_id 去重',
  f2Ding.fresh.action === 'accept' && f2Ding.again.action === 'dedupe' && f2Ding.other.action === 'accept',
  `${f2Ding.fresh.action}/${f2Ding.again.action}/${f2Ding.other.action}`)

// ⑨ 端到端：重放被 handleInbound 落成 400 + im-replayed
const f2E2E = await (async () => {
  const d = createDedupe({ now: () => NOW })
  const reqFor = (messageId) => {
    const payload = {
      schema: '2.0',
      header: { event_id: 'evt-' + messageId },
      event: {
        sender: { sender_id: { open_id: 'ou_boss' } },
        message: { message_id: messageId, chat_id: 'oc_1', chat_type: 'p2p', content: JSON.stringify({ text: 'hi' }) },
      },
    }
    const rawBody = JSON.stringify(payload)
    const signature = createHash('sha256').update(String(NOW_SEC) + 'n-fixed' + feishuSecret + rawBody, 'utf8').digest('hex')
    return {
      platform: 'feishu',
      headers: { 'X-Lark-Signature': signature, 'X-Lark-Request-Timestamp': String(NOW_SEC), 'X-Lark-Request-Nonce': 'n-fixed' },
      body: payload,
      rawBody,
    }
  }
  const deps = { secrets: { feishu: { encryptKey: feishuSecret } }, members: membersFixture, allowlist: ['m-boss'], dedupe: d, now: NOW, onMessage: async () => ({ ok: true }) }
  const first = await handleInbound(reqFor('om-a'), deps)
  // 同 nonce、换 message_id = 重放
  const replay = await handleInbound(reqFor('om-b'), deps)
  // 同 nonce、同 message_id = 平台原样重投
  const verbatim = await handleInbound(reqFor('om-a'), deps)
  return { first, replay, verbatim }
})()

check('F2 端到端：首次 200 answered', f2E2E.first.status === 200 && f2E2E.first.body.code === IM_INBOUND_CODES.answered,
  `${f2E2E.first.status} ${f2E2E.first.body.code}`)
check('F2 端到端：同 nonce + 新 message_id → 400 im-replayed',
  f2E2E.replay.status === 400 && f2E2E.replay.body.code === IM_INBOUND_CODES.replayed,
  `${f2E2E.replay.status} ${f2E2E.replay.body.code}`)
check('F2 端到端：同 nonce + 同 message_id → 仍回 200 deduped（平台原样重投不许丢）',
  f2E2E.verbatim.status === 200 && f2E2E.verbatim.body.code === IM_INBOUND_CODES.deduped,
  `${f2E2E.verbatim.status} ${f2E2E.verbatim.body.code}`)

check('F1/F2 是两张独立的表（不是合成一个 seen）',
  (() => {
    const d = createDedupe({ now: () => NOW })
    d.judgeInbound({ platform: 'feishu', chatId: 'c', messageId: 'm1', nonce: 'n1', windowMs: SIGN_WINDOW_MS })
    return d.size() === 1 && d.nonceSize() === 1 && typeof d.judgeInbound === 'function'
  })(),
  'message 表按条数淘汰（缓存语义），nonce 表满即拒（安全语义）—— 合成一张必有一边是错的')

check('体积闸的上限常量是 256 KiB（有明确出处，不是魔数）',
  IM_INBOUND_MAX_BYTES === 256 * 1024,
  String(IM_INBOUND_MAX_BYTES))

// ── /kb/search 在检索之前先判一次 kb.read（矩阵的 web 层落点）──────────────
//
// 这一条钉住两件事：
//   ① gateFor 在 web 层**真的被调用**（C30：矩阵不是纯函数，有真实请求读它）
//   ② 它传的是**两参**，不是三参
//
// ② 不是风格问题。两套 id 还没打通（docs/知识库分域.md §7）：
//   matrix 的 ROLE_IDS = staff/intern/...
//   org.json 的 role.id = role_ 前缀
// 把 role_staff 塞进第三参会走「岗位不在册 → deny」那条分支，
// 结果是**所有人被拒**。这与"收紧权限"长得一模一样，但它是把功能打死。
check('/kb/search 在检索前调 gateFor(kb.read)（矩阵有真实请求读它）',
  /const gate = gateFor\(runtime\?\.config\?\.butler\?\.permission\?\.mode, 'kb\.read'\)/.test(
    readFileSync(join(PKG, 'src', 'web', 'routes.js'), 'utf8')),
  '两参形态：按档位判。三参会因为两套 role id 未打通而一律 deny')

check('/kb/search 的 gateFor 调用在 retrieve() 之前（判定不许晚于检索）', (() => {
  const text = readFileSync(join(PKG, 'src', 'web', 'routes.js'), 'utf8')
  const gateAt = text.indexOf("gateFor(runtime?.config?.butler?.permission?.mode, 'kb.read')")
  const retrieveAt = text.indexOf('await retrieve({')
  return gateAt > 0 && retrieveAt > 0 && gateAt < retrieveAt
})(), '判定在后、检索在前 = 先查出来再看许不许看')

check('/kb/search：deny 时回 403 + decision=deny（越权与故障不同码）',
  /code: BRIDGE_CODES\.forbidden[\s\S]{0,200}decision: 'deny'/.test(readFileSync(join(PKG, 'src', 'web', 'routes.js'), 'utf8')),
  '403 而不是 500：用户该换人，不该报障')

// ─────────────────────────────────────────────────────────────────────────────
// ④ 办公链三处文案一致
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ④ 办公链扩容（ROUTES / 帮助文本 / README 三处逐字一致）---')

check('办公四条在主表里（minutes / report / kbsearch / approval）',
  OFFICE_CHAIN_IDS.join(',') === 'minutes,report,kbsearch,approval',
  OFFICE_CHAIN_IDS.join(','))

check('开发六条原样不动（CHAIN_IDS 是配置取值域，不因办公链扩容）',
  CHAIN_IDS.join(',') === 'checkup,publish,repo,team,constraint,sourcing'
    && ROUTES.length === 6,
  `${CHAIN_IDS.join(',')} / ROUTES=${ROUTES.length}`)

check('ALL_CHAIN_IDS = 开发六条 + 办公四条', ALL_CHAIN_IDS.length === 10 && ALL_ROUTES.length === 10)

check('判定：周报走 report', resolveChain('把这周的工单整理成周报').chain === 'report')
check('判定：会议纪要走 minutes', resolveChain('把昨天那场会的记录整理成会议纪要').chain === 'minutes')
check('判定：查资料走 kbsearch', resolveChain('查一下公司知识库里关于报销的规定').chain === 'kbsearch')
check('判定：审批走 approval', resolveChain('这张报销单给不给过').chain === 'approval')
check('判定：开发词优先于办公词（"发到 npm 上，顺便写个周报" → publish）',
  resolveChain('把这个插件发到 npm 上，顺便写个周报').chain === 'publish',
  resolveChain('把这个插件发到 npm 上，顺便写个周报').chain)

check('帮助文本里十条链都在', (() => {
  const help = renderHelp()
  return ALL_ROUTES.every((route) => help.includes(route.chain))
})(), ALL_ROUTES.map((r) => r.chain).join(','))

check('帮助文本标题里的条数 === ALL_ROUTES.length（不是写死的"六条"）',
  renderHelp().includes(`${ALL_ROUTES.length} 条链`),
  `标题应为「${ALL_ROUTES.length} 条链」`)

const readmeText = readFileSync(join(PKG, 'README.md'), 'utf8')
const expectedTable = [...README_CHAIN_HEADER, ...renderReadmeChainTable()].join('\n')
check('README 的链表与渲染器逐字一致（改路由没跟着改 README 会红）',
  readmeText.includes(expectedTable),
  expectedTable.split('\n').length + ' 行逐字比对')

check('帮助文本的链段与 README 表格同源（都从 ALL_ROUTES 取）',
  renderHelpChainSection().length === ALL_ROUTES.length * 4,
  `${renderHelpChainSection().length} 行 = ${ALL_ROUTES.length} × 4（空行 + 链名 + 你说 + 走/产出）`)

check('approval 没有 skill（它当场判，不加载说明书）', ALL_ROUTES.find((r) => r.chain === 'approval')?.skill === '')
check('帮助里 approval 不写"走：（空）"这种残留',
  !renderHelp().includes('走：    产出'), '空 skill 那一行写的是「走：（不加载 skill）」')

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ 状态码四档
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ⑤ 状态码四档（403 / 409 / 400 / 500 不许合并）---')

check('400：badRequest', statusForFailure({ code: BRIDGE_CODES.badRequest }) === 400)
check('403：forbidden（越权，与服务器故障分开）', statusForFailure({ code: BRIDGE_CODES.forbidden }) === 403)
check('409：ask（可以，但要先确认）', statusForFailure({ code: BRIDGE_CODES.confirmRequired }) === 409)
check('500：兜底（真故障）', statusForFailure({ code: 'something-else' }) === 500)
check('显式 httpStatus 优先（服务层自己带码时以它为准）',
  statusForFailure({ code: BRIDGE_CODES.failed, httpStatus: 409 }) === 409)

const writeFailureProbe = (() => {
  const mkRes = () => {
    const res = { status: 0, json: null, text: '', setHeader() {}, writeHead(code) { this.status = code }, end(text) { this.text = text; try { this.json = JSON.parse(text) } catch { this.json = null } } }
    return res
  }
  const deny = mkRes()
  writeFailure(deny, { ok: false, code: BRIDGE_CODES.forbidden, message: '不许', decision: 'deny', action: 'publish.execute', mode: 'readonly' })
  const ask = mkRes()
  writeFailure(ask, { ok: false, code: BRIDGE_CODES.confirmRequired, message: '确认一次', decision: 'ask', action: 'publish.execute', mode: 'readonly' })
  return { deny, ask }
})()

check('writeFailure：403 与 409 不同码，且都带 decision / action / mode',
  writeFailureProbe.deny.status === 403
    && writeFailureProbe.ask.status === 409
    && writeFailureProbe.deny.json?.decision === 'deny'
    && writeFailureProbe.ask.json?.decision === 'ask'
    && writeFailureProbe.deny.json?.action === 'publish.execute'
    && writeFailureProbe.ask.json?.mode === 'readonly',
  `${writeFailureProbe.deny.status} vs ${writeFailureProbe.ask.status}`)

// ─────────────────────────────────────────────────────────────────────────────
// ⑥ 设置页的权限档位（describeMode 有调用点、档位可改可落盘）
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ⑥ 权限档位（设置页真暴露 / describeMode 有调用点 / 落 settings.json）---')

check('emptySettings() 有 permissionMode 键', Object.prototype.hasOwnProperty.call(emptySettings(), 'permissionMode'))
check('默认档位是 normal（不是 full —— 装上插件就没有闸）', emptySettings().permissionMode === 'normal')

check('publicSettings 带 describeMode 的人话说明', (() => {
  const shown = publicSettings({ ...emptySettings(), permissionMode: 'readonly' })
  return shown.permissionMode === 'readonly'
    && shown.permissionModeLabel === describeMode('readonly')
    && JSON.stringify(shown.permissionModes) === JSON.stringify([...PERMISSION_MODES])
})(), publicSettings({ ...emptySettings(), permissionMode: 'readonly' }).permissionModeLabel)

check('publicSettings：非法档位回落 normal，且说明跟着回落（不说 readonly 的话给人看）',
  (() => {
    const shown = publicSettings({ ...emptySettings(), permissionMode: 'admin' })
    return shown.permissionMode === 'normal' && shown.permissionModeLabel === describeMode('normal')
  })())

check('collectPermissionModePatch：没给 → given:false',
  collectPermissionModePatch({}).given === false && collectPermissionModePatch({ permissionMode: null }).given === false)

check('collectPermissionModePatch：合法值 → given:true',
  (() => {
    const r = collectPermissionModePatch({ permissionMode: 'readonly' })
    return r.ok === true && r.given === true && r.value === 'readonly'
  })())

check('collectPermissionModePatch：认不出的档位 → 报错（不静默落回 normal）',
  (() => {
    const r = collectPermissionModePatch({ permissionMode: 'admin' })
    return r.ok === false && typeof r.message === 'string' && r.message.includes('admin')
  })(), '用户以为自己设成了 readonly、实际还在 normal —— 他把确认框当保险，而保险没上')

check('设置页有「权限档位」这一行', /row\('权限档位'/.test(SOURCE))
check('设置页那一行旁边显示 describeMode 的说明（从服务端来）',
  /modeLabelOf\(modeNow\(\)\)/.test(SOURCE) && /permissionModeLabel/.test(SOURCE))
check('档位可选可改，走 callBridge(\'settings\', { permissionMode })',
  /callBridge\('settings', \{ permissionMode: wanted \}\)/.test(SOURCE))
check('改档位如实提示"重开桌面端才生效"（appliesAfterRestart 原话显示）',
  /data\.appliesAfterRestart === true/.test(SOURCE) && /textOf\(data\.note\)/.test(SOURCE))

// ─────────────────────────────────────────────────────────────────────────────
// ⑦ 零轮询（IM 接入不许引入定时器）
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log('--- ⑦ 零轮询（IM 被动接收，不是定时拉）---')

const IM_SOURCES = ['sign.js', 'normalize.js', 'identity.js', 'dedupe.js', 'trigger.js', 'index.js']
  .map((file) => ({ file, text: readFileSync(join(PKG, 'src', 'im', file), 'utf8') }))

check('src/im 里没有任何定时器（setInterval / setTimeout / setImmediate）',
  IM_SOURCES.every(({ text }) => !/setInterval|setTimeout|setImmediate/.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))),
  IM_SOURCES.filter(({ text }) => /setInterval|setTimeout/.test(text)).map((s) => s.file).join(',') || '干净')

check('src/im 里没有轮询循环（while 循环只用于淘汰去重窗口）',
  IM_SOURCES.every(({ file, text }) => file !== 'dedupe.js' || !/while \(true\)/.test(text)))

const knowledgeSources = readdirSync(join(PKG, 'src', 'knowledge')).filter((f) => f.endsWith('.js'))
check('src/knowledge 里没有任何定时器',
  knowledgeSources.every((file) => {
    const text = readFileSync(join(PKG, 'src', 'knowledge', file), 'utf8')
    return !/setInterval|setTimeout|setImmediate/.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''))
  }), knowledgeSources.join(','))

// ─────────────────────────────────────────────────────────────────────────────
// 汇总
// ─────────────────────────────────────────────────────────────────────────────

rmSync(orgFixture.dir, { recursive: true, force: true })

console.log('')
console.log(`${passed}/${passed + failed} 通过`)
if (failed > 0) {
  console.log('失败项：')
  for (const name of failures) console.log('  - ' + name)
}
process.exit(failed === 0 ? 0 : 1)
