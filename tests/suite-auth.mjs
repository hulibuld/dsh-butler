/**
 * t30 的回归套件 —— 管理员认证与健康检查。
 *
 * 这一层最容易失败的方式不是「算错哈希」，而是**判据是空的**：
 * 测试绿、代码在、锁其实没上。所以每条断言都指向一个「改成能通过时会红」的形态 ——
 * 把被测那行删掉/改错，它必须变红。凡不能这样验的，就不写进来。
 *
 * 七段：
 *   ① 空凭据 fail-open（本任务最危险的一处，实测挖出来的）
 *   ② scrypt 口令哈希：盐随机、参数进串、verify 正反例
 *   ③ 共享令牌：常量时间、空串不通过
 *   ④ TOTP：RFC 6238 官方向量 + ±1 窗口三条 + 同窗不抖
 *   ⑤ 四态裁决：disabled / exempt / allow / deny 可区分
 *   ⑥ 限速与锁定：超限锁、锁定期内对的口令也拒、429 与 401 分开
 *   ⑦ 健康检查：免认证、不泄漏凭据、真 HTTP 请求验响应体
 *
 * 跑法：node tests/suite-auth.mjs
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

import {
  createAuthMiddleware,
  createSessionStore,
  createRateLimiter,
  EXEMPT_PATHS,
  isExemptPath,
  issueSessionToken,
  looksLikeSessionToken,
  readCookie,
  SESSION_COOKIE,
  sessionCookie,
  sourceOf,
  writeDecision,
} from '../src/auth/index.js'
import {
  DEFAULT_PARAMS,
  equalBytes,
  hashPassword,
  parseStoredHash,
  requiredMaxmem,
  scryptMemBytes,
  verifyPassword,
} from '../src/auth/hash.js'
import { digestSharedToken, parseSharedTokenDigest, verifySharedToken } from '../src/auth/token.js'
import { counterFor, hotp, totpAt, totpWindowCodes, verifyTotp, decodeSecret } from '../src/auth/totp.js'
import { buildHealth, healthRoute } from '../src/deploy/health.js'
import { normalizeConfig } from '../src/config.js'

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
  console.log(`FAIL  ${name}${evidence === undefined ? '' : '  —— ' + evidence}`)
  failures.push(name)
}

function section(title) {
  console.log('')
  console.log(`── ${title} ──`)
}

/** 造一个假请求。 */
function fakeReq(overrides = {}) {
  return {
    method: 'POST',
    url: '/api/dsh-butler/board',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  }
}

// 固定假口令。**不是**任何真实环境的凭据，只为让断言可复现。
const FAKE_PASSWORD = 'test-only-not-a-real-secret'
const FAKE_TOKEN = 'test-only-shared-token-value'

// ═════════════════════════════════════════════════════════════════════════════
// ① 空凭据 fail-open
// ═════════════════════════════════════════════════════════════════════════════

section('① 空凭据 fail-open（最危险的一处）')

// 先把「陷阱本身」钉住。如果将来 node 改了行为，这三条会先红，
// 后面所有结论才有意义 —— 不然「我们防住了」可能只是因为地基本来就不同。
check('前提：Buffer.from("", "hex") 是 0 字节',
  Buffer.from('', 'hex').length === 0,
  `length=${Buffer.from('', 'hex').length}`)

let emptyEqualThrew = null
let emptyEqualResult = null
try {
  emptyEqualResult = (await import('node:crypto')).timingSafeEqual(Buffer.alloc(0), Buffer.alloc(0))
} catch (error) {
  emptyEqualThrew = error?.code ?? String(error)
}
check('前提：timingSafeEqual(空, 空) 判相等（这就是 fail-open 的来源）',
  emptyEqualThrew === null && emptyEqualResult === true,
  emptyEqualThrew === null ? `返回 ${String(emptyEqualResult)}` : `抛 ${emptyEqualThrew}`)

// 我们的 equalBytes 必须**拒绝**两个空 buffer 相等。
check('equalBytes(空, 空) 返回 false（堵住空 buffer 判相等）',
  equalBytes(Buffer.alloc(0), Buffer.alloc(0)) === false)

// 第一条验收：verify 的第一行是「存侧解不出 ≥16 字节就直接 deny」。
// 三条断言：空 hash 拒、非法 hex 拒、解出 <16 字节拒。
{
  const emptyHash = verifyPassword(FAKE_PASSWORD, '')
  check('空 passwordHash → deny + bad-config（不是 bad-credential）',
    emptyHash.ok === false && emptyHash.code === 'bad-config',
    JSON.stringify(emptyHash))

  // 空口令 + 空 hash：这正是「空凭据判通过」的组合。它会因为「hash 为空」先被拦。
  const emptyBoth = verifyPassword('', '')
  check('空口令 + 空 hash → deny（fail-open 的正面堵法）',
    emptyBoth.ok === false,
    JSON.stringify(emptyBoth))

  // 非法 base64url：`!!!!` 解出 0 字节，正好落进空 buffer 陷阱 —— 必须判非法。
  const badHex = verifyPassword(FAKE_PASSWORD, 'scrypt$32768$8$1$!!!!$!!!!')
  check('非法 base64url（解出 0 字节）→ deny + bad-config',
    badHex.ok === false && badHex.code === 'bad-config',
    JSON.stringify(badHex))

  // 解出但不足 16 字节。'YWJj' = 'abc' = 3 字节。
  const tooShort = verifyPassword(FAKE_PASSWORD, 'scrypt$32768$8$1$YWJjZGVmZ2hpamtsbW5vcA$YWJj')
  check('解出 3 字节（< 16）→ deny + bad-config',
    tooShort.ok === false && tooShort.code === 'bad-config' && /不足/.test(tooShort.reason),
    JSON.stringify(tooShort))

  // 段数不对 / 算法标签不对
  check('段数不是 6 → deny', verifyPassword(FAKE_PASSWORD, 'scrypt$32768$8$1$abc').ok === false)
  check('算法标签不是 scrypt → deny',
    verifyPassword(FAKE_PASSWORD, 'argon2$32768$8$1$YWJj$YWJj').ok === false)

  // 参数字段被改成天文数字：不能让它吃光内存（凭据文件被当成 DoS 面）。
  const hugeN = verifyPassword(FAKE_PASSWORD, `scrypt$${2 ** 30}$8$1$YWJjZGVmZ2hpamtsbW5vcA$${'A'.repeat(43)}`)
  check('N=2^30（被改过的串）→ deny + bad-config，不吃内存',
    hugeN.ok === false && hugeN.code === 'bad-config',
    JSON.stringify(hugeN))

  // N 不是 2 的幂
  check('N 非 2 的幂 → deny',
    verifyPassword(FAKE_PASSWORD, 'scrypt$30000$8$1$YWJjZGVmZ2hpamtsbW5vcA$YWJjZGVmZ2hpamtsbW5vcA').ok === false)
}

// 中间件层：enabled=true + 空 hash 时，任何凭据都进不了 allow。
{
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash: '', maxFailPerMin: 5, lockMinutes: 5 },
    now: () => 0,
  })
  const withEmptyPw = mw.judge(fakeReq(), { pathname: '/x', credential: { password: '' } })
  const withAnyPw = mw.judge(fakeReq(), { pathname: '/x', credential: { password: 'anything' } })
  check('中间件：空 hash + 空口令 → deny/bad-config（不是 allow）',
    withEmptyPw.verdict === 'deny' && withEmptyPw.code === 'bad-config',
    JSON.stringify(withEmptyPw))
  check('中间件：空 hash + 任意口令 → deny/bad-config',
    withAnyPw.verdict === 'deny' && withAnyPw.code === 'bad-config',
    JSON.stringify(withAnyPw))
}

// ═════════════════════════════════════════════════════════════════════════════
// ② scrypt 口令哈希
// ═════════════════════════════════════════════════════════════════════════════

section('② scrypt 口令哈希')

{
  const a = hashPassword(FAKE_PASSWORD)
  const b = hashPassword(FAKE_PASSWORD)
  check('同口令两次哈希的串不同（盐随机）', a !== b)

  // 解析出两段的盐，确认真的不同。
  const pa = parseStoredHash(a)
  const pb = parseStoredHash(b)
  check('两段的盐确实不同',
    pa.ok && pb.ok && !pa.salt.equals(pb.salt),
    pa.ok && pb.ok ? `${pa.salt.toString('base64url').slice(0, 8)} vs ${pb.salt.toString('base64url').slice(0, 8)}` : '解析失败')

  check('落盘串里不含明文口令', !a.includes(FAKE_PASSWORD) && !b.includes(FAKE_PASSWORD))
  check('落盘串形状是 scrypt$N$r$p$salt$hash（6 段）', a.split('$').length === 6, a.split('$')[0] + '…')

  // 参数确实在串里，且与默认值一致。
  const [algo, N, r, p] = a.split('$')
  check('算法参数存进了串本身',
    algo === 'scrypt' && Number(N) === DEFAULT_PARAMS.N && Number(r) === DEFAULT_PARAMS.r && Number(p) === DEFAULT_PARAMS.p,
    `${algo}$${N}$${r}$${p}`)

  check('verify 正确口令 → ok:true', verifyPassword(FAKE_PASSWORD, a).ok === true)
  check('verify 错误口令 → ok:false + bad-credential',
    verifyPassword(FAKE_PASSWORD + 'x', a).ok === false && verifyPassword(FAKE_PASSWORD + 'x', a).code === 'bad-credential')
  check('verify 空口令 → ok:false', verifyPassword('', a).ok === false)
  check('verify 非字符串口令 → ok:false', verifyPassword(undefined, a).ok === false)

  // 显式 maxmem 的必要性：默认 maxmem 恰好 32MiB，N=32768 会抛。
  const needed = scryptMemBytes(DEFAULT_PARAMS.N, DEFAULT_PARAMS.r)
  check('N=32768 r=8 的内存需求 = 32 MiB（正是默认 maxmem 的边界）',
    needed === 32 * 1024 * 1024,
    `${needed} bytes`)
  check('requiredMaxmem 给了 2 倍余量（64 MiB）',
    requiredMaxmem(DEFAULT_PARAMS.N, DEFAULT_PARAMS.r) === 64 * 1024 * 1024,
    `${requiredMaxmem(DEFAULT_PARAMS.N, DEFAULT_PARAMS.r)} bytes`)

  // 反向：用默认 maxmem 造同样的参数，必须抛 —— 证明「显式传 maxmem」这条不是洁癖。
  let defaultMaxmemThrew = null
  try {
    const { scryptSync } = await import('node:crypto')
    scryptSync('x', Buffer.alloc(16), 32, { N: DEFAULT_PARAMS.N, r: DEFAULT_PARAMS.r, p: DEFAULT_PARAMS.p })
  } catch (error) {
    defaultMaxmemThrew = error?.code ?? String(error)
  }
  check('默认 maxmem 下 N=32768 会抛（所以必须显式传）',
    defaultMaxmemThrew === 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS',
    String(defaultMaxmemThrew))

  // 参数变更后旧串仍可读（这是「参数进串」的真实收益）。
  const custom = hashPassword(FAKE_PASSWORD, { N: 16384 })
  check('用 N=16384 造的串能在默认实现下校验通过（参数跟着串走）',
    verifyPassword(FAKE_PASSWORD, custom).ok === true)
  check('该串里记的确实是 N=16384',
    parseStoredHash(custom).N === 16384,
    String(parseStoredHash(custom).N))
}

// ═════════════════════════════════════════════════════════════════════════════
// ③ 共享令牌
// ═════════════════════════════════════════════════════════════════════════════

section('③ 共享令牌')

{
  const stored = digestSharedToken(FAKE_TOKEN)
  check('摘要形状是 sha256:<64 位 hex>', /^sha256:[0-9a-f]{64}$/.test(stored), stored.slice(0, 16) + '…')
  check('摘要里不含明文令牌', !stored.includes(FAKE_TOKEN))

  check('正确令牌 → ok:true', verifySharedToken(FAKE_TOKEN, stored).ok === true)
  check('错误令牌 → ok:false + bad-credential',
    verifySharedToken(FAKE_TOKEN + 'x', stored).ok === false && verifySharedToken(FAKE_TOKEN + 'x', stored).code === 'bad-credential')
  check('空令牌 → ok:false', verifySharedToken('', stored).ok === false)
  check('空存侧 → bad-config（不是 bad-credential）',
    verifySharedToken(FAKE_TOKEN, '').code === 'bad-config')

  // 长度不等必须返回 false 而不是抛。这是验收原话。
  let threw = null
  let result = null
  try {
    result = verifySharedToken('短', stored)
  } catch (error) {
    threw = error?.code ?? String(error)
  }
  check('长度不符的令牌不抛异常，返回 ok:false',
    threw === null && result?.ok === false,
    threw === null ? JSON.stringify(result) : `抛 ${threw}`)

  // 直接验 timingSafeEqual 的不等长行为，把「为什么要先判长度」钉在这。
  let tseThrew = null
  try {
    const { timingSafeEqual } = await import('node:crypto')
    timingSafeEqual(Buffer.alloc(4), Buffer.alloc(8))
  } catch (error) {
    tseThrew = error?.code ?? String(error)
  }
  check('前提：timingSafeEqual 不等长抛 ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    tseThrew === 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    String(tseThrew))

  // equalBytes 在长度不等时也不抛。
  let ebThrew = null
  let ebResult = null
  try {
    ebResult = equalBytes(Buffer.alloc(4), Buffer.alloc(8))
  } catch (error) {
    ebThrew = error?.code ?? String(error)
  }
  check('equalBytes 长度不等返回 false 且不抛',
    ebThrew === null && ebResult === false)

  check('parseSharedTokenDigest 拒绝长度不对的 hex',
    parseSharedTokenDigest('sha256:abc').ok === false)
  check('parseSharedTokenDigest 拒绝大写 hex（与 digest 输出形态不一致）',
    parseSharedTokenDigest('sha256:' + 'A'.repeat(64)).ok === false)
}

// ═════════════════════════════════════════════════════════════════════════════
// ④ TOTP —— RFC 6238 官方向量
// ═════════════════════════════════════════════════════════════════════════════

section('④ TOTP（RFC 6238 官方向量）')

{
  // RFC 6238 附录 B 的原始 secret：ASCII 20 字节。
  const RFC_SECRET = '12345678901234567890'

  check('RFC secret 解出 20 字节',
    decodeSecret(RFC_SECRET).length === 20,
    `${decodeSecret(RFC_SECRET).length} 字节`)

  // 官方向量 T=59。8 位向量 94287082 → 6 位 287082。
  check('T=59 → 6 位码 287082（RFC 附录 B 的 94287082 取后 6 位）',
    totpAt(RFC_SECRET, 59) === '287082',
    totpAt(RFC_SECRET, 59))

  // 另两个 RFC 时间点，用 8 位向量的后 6 位核对。
  check('T=1111111109 → 6 位码 081804（RFC 8 位向量 07081804）',
    totpAt(RFC_SECRET, 1111111109) === '081804',
    totpAt(RFC_SECRET, 1111111109))
  check('T=1111111111 → 6 位码 050471（RFC 8 位向量 14050471）',
    totpAt(RFC_SECRET, 1111111111) === '050471',
    totpAt(RFC_SECRET, 1111111111))
  check('T=1234567890 → 6 位码 005924（RFC 8 位向量 89005924）',
    totpAt(RFC_SECRET, 1234567890) === '005924',
    totpAt(RFC_SECRET, 1234567890))
  check('T=2000000000 → 6 位码 279037（RFC 8 位向量 69279037）',
    totpAt(RFC_SECRET, 2000000000) === '279037',
    totpAt(RFC_SECRET, 2000000000))
  check('T=20000000000 → 6 位码 353130（RFC 8 位向量 65353130）',
    totpAt(RFC_SECRET, 20000000000) === '353130',
    totpAt(RFC_SECRET, 20000000000))

  // ±1 窗口三码。
  const windowCodes = totpWindowCodes(RFC_SECRET, 59)
  check('T=59 的 ±1 三码 = 755224 / 287082 / 359152',
    windowCodes.join(',') === '755224,287082,359152',
    windowCodes.join(' '))

  // 断言一：step0 与 step2 被接受 → 窗口真开了。
  const prevOk = verifyTotp(RFC_SECRET, '755224', { at: 59 })
  const nextOk = verifyTotp(RFC_SECRET, '359152', { at: 59 })
  check('窗口真开了：step-1 的码 755224 被接受',
    prevOk.ok === true && prevOk.drift === -1,
    JSON.stringify(prevOk))
  check('窗口真开了：step+1 的码 359152 被接受',
    nextOk.ok === true && nextOk.drift === 1,
    JSON.stringify(nextOk))

  // 断言二：'111111' 被拒 → 不是任意码都过。
  check('111111 被拒（不是任意码都过）',
    verifyTotp(RFC_SECRET, '111111', { at: 59 }).ok === false)

  // 断言三：同窗不随秒抖动。T=1700000059 与 T=1700000060 的 ctr 相同。
  const c59 = counterFor(1700000059)
  const c60 = counterFor(1700000060)
  check('T=1700000059 与 T=1700000060 落在同一步长（ctr 相同）',
    c59 === c60,
    `${c59} vs ${c60}`)
  check('同窗不同秒 → now 码一致（证明取的是 floor(T/30) 而不是 T）',
    totpAt(RFC_SECRET, 1700000059) === totpAt(RFC_SECRET, 1700000060),
    `${totpAt(RFC_SECRET, 1700000059)} vs ${totpAt(RFC_SECRET, 1700000060)}`)
  check('跨步长后码必须变（T=1700000009 与 T=1700000010 不同窗）',
    counterFor(1700000009) !== counterFor(1700000010),
    `${counterFor(1700000009)} vs ${counterFor(1700000010)}`)

  // 窗口=0 时必须只认当前步长 —— 这条能抓「把 window 写死成 1 无视参数」。
  check('window=0 时上一步的码被拒',
    verifyTotp(RFC_SECRET, '755224', { at: 59, window: 0 }).ok === false)
  check('window=0 时当前步长的码仍通过',
    verifyTotp(RFC_SECRET, '287082', { at: 59, window: 0 }).ok === true)

  // 形状校验：位数不对、非数字。
  check('5 位码被拒', verifyTotp(RFC_SECRET, '28708', { at: 59 }).ok === false)
  check('含字母的码被拒', verifyTotp(RFC_SECRET, '28708a', { at: 59 }).ok === false)
  check('空 secret → bad-config（不是 bad-credential）',
    verifyTotp('', '287082', { at: 59 }).code === 'bad-config')
  check('窗口越界 → bad-config',
    verifyTotp(RFC_SECRET, '287082', { at: 59, window: 99 }).code === 'bad-config')

  // base32 secret（认证器 App 的实际形态）也要能走通。
  // base32('12345678901234567890') = GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  const b32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
  check('base32 secret 与 ASCII secret 得到同一个码',
    totpAt(b32, 59) === totpAt(RFC_SECRET, 59),
    `${totpAt(b32, 59)} vs ${totpAt(RFC_SECRET, 59)}`)

  // hotp 直接调也能对上（counter=1）。
  check('hotp(counter=1) 直接得 287082', hotp(decodeSecret(RFC_SECRET), 1) === '287082')
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑤ 四态裁决
// ═════════════════════════════════════════════════════════════════════════════

section('⑤ 四态裁决')

{
  const passwordHash = hashPassword(FAKE_PASSWORD)

  // disabled：没开认证。
  const disabled = createAuthMiddleware({ auth: { enabled: false, mode: 'none' }, now: () => 0 })
  const d = disabled.judge(fakeReq(), { pathname: '/api/dsh-butler/board' })
  check('disabled 有独立标签（不是 allow）',
    d.verdict === 'disabled',
    JSON.stringify(d))
  check('disabled 的 statusFor 是 null（不许 401，否则客户端弹一个不存在的密码框）',
    disabled.statusFor(d) === null)

  // exempt：开了，但这条路径免认证。
  const enabled = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash, maxFailPerMin: 5, lockMinutes: 5 },
    now: () => 0,
  })
  const e = enabled.judge(fakeReq({ method: 'GET' }), { pathname: '/health' })
  check('exempt 有独立标签（不是 allow）',
    e.verdict === 'exempt',
    JSON.stringify(e))
  check('exempt 的 statusFor 是 null（放行到下一层）',
    enabled.statusFor(e) === null)

  // allow：说清凭什么。
  const a = enabled.judge(fakeReq(), { pathname: '/x', credential: { password: FAKE_PASSWORD } })
  check('allow 带 via 标签（via=password）',
    a.verdict === 'allow' && a.via === 'password',
    JSON.stringify(a))

  // 四态两两可区分 —— 这是本段的核心判据。
  const verdicts = new Set([d.verdict, e.verdict, a.verdict])
  check('disabled / exempt / allow 三态互不相同',
    verdicts.size === 3,
    [...verdicts].join(' / '))

  // deny 的各种 code 也要分得开。
  const noCred = enabled.judge(fakeReq(), { pathname: '/x' })
  check('deny/no-credential（没带凭据）',
    noCred.verdict === 'deny' && noCred.code === 'no-credential',
    JSON.stringify(noCred))
  const badCred = enabled.judge(fakeReq(), { pathname: '/x', credential: { password: 'wrong' } })
  check('deny/bad-credential（凭据不对）',
    badCred.verdict === 'deny' && badCred.code === 'bad-credential',
    JSON.stringify(badCred))
  check('no-credential 与 bad-credential 是两个不同的 code',
    noCred.code !== badCred.code)

  // statusFor 的映射：401 vs 429 vs 500 三档必须分开。
  check('bad-credential → 401', enabled.statusFor(badCred) === 401)
  check('bad-config → 500（配置坏了，不是有人在爆破）',
    enabled.statusFor({ verdict: 'deny', code: 'bad-config' }) === 500)
  check('locked → 429（不与 401 混用）',
    enabled.statusFor({ verdict: 'deny', code: 'locked' }) === 429)

  // 会话 via 也是独立标签。
  const store = createSessionStore({ now: () => 0 })
  const token = issueSessionToken()
  store.issue(token, 120)
  const mwWithSession = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash, maxFailPerMin: 5, lockMinutes: 5 },
    store,
    now: () => 0,
  })
  const viaSession = mwWithSession.judge(
    fakeReq({ headers: { cookie: `${SESSION_COOKIE}=${token}` } }),
    { pathname: '/x' },
  )
  check('会话放行带 via=session 标签',
    viaSession.verdict === 'allow' && viaSession.via === 'session',
    JSON.stringify(viaSession))
}

// ── exempt 只认精确路径相等 ──────────────────────────────────────────────────

section('⑤-b exempt 只认精确路径相等')

{
  check('EXEMPT_PATHS 是写死的常量（不是从配置读）',
    Array.isArray(EXEMPT_PATHS) && EXEMPT_PATHS.length === 1 && EXEMPT_PATHS[0] === '/health',
    JSON.stringify(EXEMPT_PATHS))

  check('/health 免认证', isExemptPath('/health') === true)
  check('/health/ 免认证（末尾斜杠归一）', isExemptPath('/health/') === true)
  check('/health?x=1 免认证（剥掉 query）', isExemptPath('/health?x=1') === true)

  // 这是本段的核心：前缀匹配会把这三个一起免掉。
  check('/health-admin 必须走认证（前缀陷阱）', isExemptPath('/health-admin') === false)
  check('/health.json 必须走认证（前缀陷阱）', isExemptPath('/health.json') === false)
  check('/healthz 必须走认证（前缀陷阱）', isExemptPath('/healthz') === false)
  check('/health/../advance 必须走认证（不做路径折叠）', isExemptPath('/health/../advance') === false)
  check('/health%2F..%2Fadvance 必须走认证（不做 decode）', isExemptPath('/health%2F..%2Fadvance') === false)
  check('空串不走免认证', isExemptPath('') === false)

  // 端到端：这三条路径在 middleware 里必须走到认证，不能 exempt。
  const passwordHash = hashPassword(FAKE_PASSWORD)
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash, maxFailPerMin: 5, lockMinutes: 5 },
    now: () => 0,
  })
  for (const path of ['/health-admin', '/health.json', '/healthz']) {
    const d = mw.judge(fakeReq({ method: 'GET' }), { pathname: path })
    check(`中间件：${path} 不带凭据 → no-credential（不是 exempt）`,
      d.verdict === 'deny' && d.code === 'no-credential',
      JSON.stringify(d))
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑥ 限速与锁定
// ═════════════════════════════════════════════════════════════════════════════

section('⑥ 限速与锁定')

{
  let clock = 0
  const limiter = createRateLimiter({ maxFailPerMin: 3, lockMinutes: 5, now: () => clock })

  check('初始可尝试', limiter.check('src-a').ok === true)

  const r1 = limiter.recordFailure('src-a')
  const r2 = limiter.recordFailure('src-a')
  const r3 = limiter.recordFailure('src-a')
  check('3 次失败内不锁（阈值是「超过 N 次」）',
    r1.locked === false && r2.locked === false && r3.locked === false,
    `${r1.remainingAttempts}/${r2.remainingAttempts}/${r3.remainingAttempts}`)
  const r4 = limiter.recordFailure('src-a')
  check('第 4 次失败触发锁定（maxFailPerMin=3）',
    r4.locked === true,
    JSON.stringify(r4))

  const locked = limiter.check('src-a')
  check('锁定期内 check 返回 ok:false + retryAfterSec',
    locked.ok === false && locked.retryAfterSec > 0,
    JSON.stringify(locked))

  check('剩余秒数接近 5 分钟（300 秒）',
    Math.abs(locked.retryAfterSec - 300) <= 1,
    String(locked.retryAfterSec))

  // 成功不清锁 —— 否则爆破时夹一次自己的成功登录就能无限续命。
  limiter.recordSuccess('src-a')
  check('成功之后仍未解锁（成功只清失败计数）',
    limiter.check('src-a').ok === false)

  // 到期自动解。
  clock = 5 * 60 * 1000 + 1
  check('锁定到期后自动解', limiter.check('src-a').ok === true)

  // 不同来源互不影响。
  limiter.resetAll()
  clock = 0
  for (let i = 0; i < 5; i += 1) limiter.recordFailure('src-b')
  check('src-b 被锁时 src-c 不受影响',
    limiter.check('src-b').ok === false && limiter.check('src-c').ok === true)

  // 来源数上限：不限制的话每个新来源都长一个条目，内存能被打爆。
  limiter.resetAll()
  for (let i = 0; i < 3000; i += 1) limiter.recordFailure(`flood-${i}`)
  check('来源数有上限（2048），不会无限增长',
    limiter.size() <= 2048,
    String(limiter.size()))

  // 中间件层：锁定期内即使口令正确也拒（验收原话）。
  // 注意阈值语义是「**超过** maxFailPerMin 次后锁」，所以 maxFailPerMin=2 时要第 3 次失败才锁。
  const passwordHash = hashPassword(FAKE_PASSWORD)
  clock = 0
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash, maxFailPerMin: 2, lockMinutes: 5 },
    now: () => clock,
  })
  const req = fakeReq({ socket: { remoteAddress: '10.0.0.9' } })
  const firstWrong = mw.judge(req, { pathname: '/x', credential: { password: 'wrong-1' } })
  const secondWrong = mw.judge(req, { pathname: '/x', credential: { password: 'wrong-2' } })
  check('第 1、2 次失败仍回 bad-credential（还没超过阈值）',
    firstWrong.code === 'bad-credential' && secondWrong.code === 'bad-credential',
    `${firstWrong.code} / ${secondWrong.code}`)
  const thirdWrong = mw.judge(req, { pathname: '/x', credential: { password: 'wrong-3' } })
  check('超过阈值的那次回 locked + retryAfterSec（阈值是「超过 N 次」）',
    thirdWrong.code === 'locked' && thirdWrong.retryAfterSec > 0,
    JSON.stringify(thirdWrong))
  check('locked → 429（不是 401）', mw.statusFor(thirdWrong) === 429)

  const correctWhileLocked = mw.judge(req, { pathname: '/x', credential: { password: FAKE_PASSWORD } })
  check('锁定期内即使口令正确也拒绝',
    correctWhileLocked.verdict === 'deny' && correctWhileLocked.code === 'locked',
    JSON.stringify(correctWhileLocked))

  // 到期后正确的口令能进 —— 否则锁定就成了永久封禁。
  clock = 5 * 60 * 1000 + 1
  const afterUnlock = mw.judge(req, { pathname: '/x', credential: { password: FAKE_PASSWORD } })
  check('锁定到期后正确口令能放行',
    afterUnlock.verdict === 'allow' && afterUnlock.via === 'password')

  // 不带凭据的请求不计数：浏览器预检/探针会落在这里，
  // 把它记成失败会让正常用户第 1 分钟就被自己的刷新锁在门外。
  clock = 0
  const mw2 = createAuthMiddleware({
    auth: { enabled: true, mode: 'password', passwordHash, maxFailPerMin: 1, lockMinutes: 5 },
    now: () => clock,
  })
  for (let i = 0; i < 10; i += 1) mw2.judge(req, { pathname: '/x' })
  const afterProbes = mw2.judge(req, { pathname: '/x', credential: { password: FAKE_PASSWORD } })
  check('不带凭据的请求不计数（10 次无凭据后仍能登录）',
    afterProbes.verdict === 'allow',
    JSON.stringify(afterProbes))

  // sourceOf 只认 socket，不认 header —— 否则伪造 header 就能绕过限速。
  check('sourceOf 读 socket.remoteAddress',
    sourceOf({ socket: { remoteAddress: '1.2.3.4' }, headers: { 'x-forwarded-for': '9.9.9.9' } }) === '1.2.3.4')
  check('sourceOf 不采信 x-forwarded-for',
    sourceOf({ socket: { remoteAddress: '1.2.3.4' }, headers: { 'x-forwarded-for': '9.9.9.9' } }) !== '9.9.9.9')
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑦ 会话 cookie
// ═════════════════════════════════════════════════════════════════════════════

section('⑦ 会话 cookie')

{
  const token = issueSessionToken()
  check('token 形状是 butler_sess_<uuid>', looksLikeSessionToken(token), token)
  check('token 长度 36+12=48', token.length === 48, String(token.length))
  check('两次签发不同（随机）', issueSessionToken() !== issueSessionToken())
  check('不像 token 的串被 looksLikeSessionToken 拒', looksLikeSessionToken('随便什么') === false)
  check('空串被拒', looksLikeSessionToken('') === false)

  const cookie = sessionCookie(token, 7200)
  check('Set-Cookie 含 HttpOnly（逐字）', cookie.includes('HttpOnly'), cookie)
  check('Set-Cookie 含 SameSite=Strict（逐字）', cookie.includes('SameSite=Strict'))
  check('Set-Cookie 含 Path=/（逐字）', cookie.includes('Path=/'))
  check('Set-Cookie 含 Max-Age', cookie.includes('Max-Age=7200'))
  check('Set-Cookie 不含 Secure（loopback 明文 http 下加了会被浏览器丢弃）',
    !cookie.includes('Secure'))
  check('Set-Cookie 带上了 token 本身', cookie.startsWith(`${SESSION_COOKIE}=${token}`))

  // 解析
  check('readCookie 能从请求头取回 token',
    readCookie({ headers: { cookie: `${SESSION_COOKIE}=${token}; other=1` } }, SESSION_COOKIE) === token)
  check('readCookie 取不到返回空串',
    readCookie({ headers: {} }, SESSION_COOKIE) === '')
  check('readCookie 不会把别的 cookie 误认成目标',
    readCookie({ headers: { cookie: `not_${SESSION_COOKIE}=${token}` } }, SESSION_COOKIE) === '')

  // 会话表：过期即失效。
  let clock = 0
  const store = createSessionStore({ now: () => clock })
  const t = issueSessionToken()
  store.issue(t, 120)
  check('刚签发的会话有效', store.verify(t).ok === true)
  clock = 119 * 60 * 1000
  check('未到期仍有效', store.verify(t).ok === true)
  clock = 121 * 60 * 1000
  check('过期后失效', store.verify(t).ok === false)
  check('过期项被剪掉（size 归零）', store.size() === 0)

  // 撤销
  clock = 0
  const t2 = issueSessionToken()
  store.issue(t2, 120)
  store.revoke(t2)
  check('撤销后立即失效', store.verify(t2).ok === false)
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑧ 健康检查
// ═════════════════════════════════════════════════════════════════════════════

section('⑧ 健康检查')

{
  const body = buildHealth({
    startedAt: 1000,
    now: 1000 + 90_500,
    version: '9.9.9',
    auth: { enabled: true, mode: 'password' },
  })
  check('body 含 ok', body.ok === true)
  check('body 含 uptime（秒）', body.uptime === 90, String(body.uptime))
  check('body 含 uptimeMs', body.uptimeMs === 90_500)
  check('body 含 version', body.version === '9.9.9')
  check('body 报出 auth.enabled=true（「锁有没有上」在运维面上必须可见）',
    body.auth.enabled === true)
  check('body 报出 auth.mode', body.auth.mode === 'password')

  // 不泄漏凭据。
  const serialized = JSON.stringify(body)
  check('健康响应里不含 passwordHash 字样', !/passwordHash/i.test(serialized))
  check('健康响应里不含 totpSecret 字样', !/totpSecret/i.test(serialized))
  check('健康响应里不含 sharedToken 字样', !/sharedToken/i.test(serialized))
  check('健康响应里不含 64 位 hex（可能的摘要残留）', !/[0-9a-f]{64}/i.test(serialized))

  // uptime 不许为负。
  const negative = buildHealth({ startedAt: 5000, now: 1000 })
  check('时钟回拨时 uptime 不为负', negative.uptimeMs === 0 && negative.uptime === 0)

  // 版本缺省是 unknown，不编。
  check('版本缺省是 unknown', buildHealth({}).version === 'unknown')

  // enabled=true 但 mode=none → 配置自相矛盾，ok 必须是 false（探针要能看见）。
  const misconfigured = buildHealth({ auth: { enabled: true, mode: 'none' } })
  check('enabled=true + mode=none → ok:false + misconfigured:true',
    misconfigured.ok === false && misconfigured.auth.misconfigured === true)

  // disabled 与 enabled 在同一字段上可区分（这是「锁有没有上」的投影）。
  const offBody = buildHealth({ auth: { enabled: false, mode: 'none' } })
  check('未开认证时 auth.enabled=false（与开了可区分）', offBody.auth.enabled === false)
}

// ── 真 HTTP 请求验响应体：注册成功 ≠ 挂上了 ─────────────────────────────────

section('⑧-b 健康检查走真 HTTP（注册成功 ≠ 挂上了）')

{
  // 这是验收第 8 条：不能看 register 的返回值，必须发真请求验响应体。
  // src/web/index.js:20-32 的 registerRouteOnce 遇到 WEB_DUPLICATE_ROUTE 是
  // 「warn 一句 + 复用旧注册 + 返回空 disposer」—— handler 会被静默丢弃。
  const startedAt = Date.now()
  const handler = healthRoute({
    payload: () => buildHealth({
      startedAt,
      version: '0.0.0-test',
      auth: { enabled: true, mode: 'password' },
    }),
  })

  const server = createServer((req, res) => handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  /** 发一个真请求，拿 { status, headers, body }。 */
  const request = (method, path) => new Promise((resolve, reject) => {
    const req = createServer
      ? null
      : null
    void req
    // 用 node 的 http.request 而不是 fetch：fetch 会把 HEAD 的 body 处理成空，
    // 也没法看到 content-length 的原始值。
    import('node:http').then(({ request: httpRequest }) => {
      const r = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
      })
      r.on('error', reject)
      r.end()
    }).catch(reject)
  })

  const get = await request('GET', '/health')
  check('真 HTTP GET /health → 200', get.status === 200, String(get.status))
  check('响应体是 JSON 且可解析', (() => { try { JSON.parse(get.body); return true } catch { return false } })())
  const parsed = (() => { try { return JSON.parse(get.body) } catch { return null } })()
  check('真 HTTP 响应体含 ok / uptime / version 三字段',
    parsed !== null && 'ok' in parsed && 'uptime' in parsed && 'version' in parsed,
    parsed === null ? '解析失败' : Object.keys(parsed).join(','))
  check('真 HTTP 响应里 version 是我们注入的值（证明跑的是本 handler）',
    parsed?.version === '0.0.0-test',
    String(parsed?.version))
  check('真 HTTP 响应带 cache-control: no-store（探针不能读到缓存）',
    get.headers['cache-control'] === 'no-store',
    String(get.headers['cache-control']))

  // HEAD 也要能过：不少探针发 HEAD，405 会让它对一台健康的机器报警。
  const head = await request('HEAD', '/health')
  check('真 HTTP HEAD /health → 200（探针常发 HEAD）',
    head.status === 200,
    String(head.status))
  check('HEAD 不带 body 但给了 content-length',
    head.body === '' && head.headers['content-length'] !== undefined,
    `body=${head.body.length}B, length=${String(head.headers['content-length'])}`)

  // POST 必须 405 且带 Allow。
  const post = await request('POST', '/health')
  check('真 HTTP POST /health → 405', post.status === 405, String(post.status))
  check('405 带 Allow 头', String(post.headers.allow ?? '').includes('GET'), String(post.headers.allow))

  // 未开认证时健康检查仍 200（与 enabled 无关）。
  check('健康检查不依赖 auth.enabled', (() => {
    const b = buildHealth({ auth: { enabled: false, mode: 'none' } })
    return b.ok === true
  })())

  await new Promise((resolve) => server.close(resolve))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑧-c writeDecision：429 必须带 Retry-After（真 HTTP 验响应头）
// ═════════════════════════════════════════════════════════════════════════════

section('⑧-c writeDecision：状态码与响应头')

{
  /** 造一个最小 res 记录器。 */
  const recorder = () => {
    const state = { status: 0, headers: {}, body: '' }
    return {
      state,
      writeHead(status, headers) {
        state.status = status
        state.headers = headers ?? {}
      },
      end(payload) {
        state.body = typeof payload === 'string' ? payload : ''
      },
    }
  }

  // 放行三态一律不写响应。
  for (const [label, decision] of [
    ['allow', { verdict: 'allow', via: 'password' }],
    ['exempt', { verdict: 'exempt', reason: 'exempt-path' }],
    ['disabled', { verdict: 'disabled' }],
  ]) {
    const res = recorder()
    const wrote = writeDecision(res, decision)
    check(`writeDecision：${label} 不写响应（返回 false，交给下一层）`,
      wrote === false && res.state.status === 0)
  }

  // 这是本段核心：429 必须带 Retry-After 响应头（验收原话）。
  {
    const res = recorder()
    writeDecision(res, { verdict: 'deny', code: 'locked', retryAfterSec: 297 })
    check('writeDecision：locked → 429', res.state.status === 429, String(res.state.status))
    check('writeDecision：429 带 retry-after 响应头（验收要求）',
      res.state.headers['retry-after'] === '297',
      String(res.state.headers['retry-after']))
    const body = JSON.parse(res.state.body)
    check('writeDecision：429 的 body 里也带 retryAfterSec（客户端两条路都能拿到）',
      body.retryAfterSec === 297 && body.code === 'locked',
      res.state.body)
    check('writeDecision：429 不混 401 的 remainingAttempts',
      body.remainingAttempts === undefined)
  }

  // 401 与 429 的 body 形状必须不同。
  {
    const res401 = recorder()
    writeDecision(res401, { verdict: 'deny', code: 'bad-credential', remainingAttempts: 2 })
    const b401 = JSON.parse(res401.state.body)
    check('writeDecision：bad-credential → 401', res401.state.status === 401)
    check('writeDecision：401 带 remainingAttempts（还能再试）',
      b401.remainingAttempts === 2, res401.state.body)
    check('writeDecision：401 带 www-authenticate（告诉客户端用哪套凭据）',
      typeof res401.state.headers['www-authenticate'] === 'string')
    check('writeDecision：401 不带 retry-after（与 429 分开）',
      res401.state.headers['retry-after'] === undefined)
  }

  // bad-config → 500，不混进 401。
  {
    const res = recorder()
    writeDecision(res, { verdict: 'deny', code: 'bad-config', reason: '存侧 hash 是空串' })
    check('writeDecision：bad-config → 500（配置坏了，不是有人在爆破）',
      res.state.status === 500, String(res.state.status))
    check('writeDecision：500 的 message 复用裁决的 reason',
      JSON.parse(res.state.body).message.includes('空串'))
  }

  // 未知裁决必须 fail-closed。
  {
    const res = recorder()
    const wrote = writeDecision(res, { verdict: 'something-new' })
    check('writeDecision：未知裁决 → 写响应且 fail-closed（不是放行）',
      wrote === true && res.state.status >= 400,
      `${wrote} / ${res.state.status}`)
  }

  // 真 HTTP 走一遍，验 header 真的到了 socket 上（不是只在我自己的记录器里）。
  const server = createServer((req, res) => {
    writeDecision(res, { verdict: 'deny', code: 'locked', retryAfterSec: 42 })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const response = await new Promise((resolve, reject) => {
    import('node:http').then(({ request }) => {
      const r = request({ host: '127.0.0.1', port, method: 'GET', path: '/' }, (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
      })
      r.on('error', reject)
      r.end()
    }).catch(reject)
  })
  check('真 HTTP：429 的 retry-after 真的到了 socket 上',
    response.status === 429 && response.headers['retry-after'] === '42',
    `${response.status} / ${String(response.headers['retry-after'])}`)
  await new Promise((resolve) => server.close(resolve))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑨ 配置层拒绝
// ═════════════════════════════════════════════════════════════════════════════
section('⑨ 配置层拒绝（比运行期早，运维一改就看见）')

{
  const problemsOf = (raw) => {
    const result = normalizeConfig(raw)
    if (result.ok === true) return []
    return result.fields ?? []
  }

  // 默认配置必须仍然合法 —— 这条是「别把可选能力做成必填」的守门人。
  check('默认配置（auth 全默认）仍然合法', normalizeConfig({}).ok === true)

  const cases = [
    ['enabled=true + mode=none', { auth: { enabled: true, mode: 'none' } }, 'auth.mode'],
    ['mode=password + 空 passwordHash', { auth: { enabled: true, mode: 'password', passwordHash: '' } }, 'auth.passwordHash'],
    ['mode=password + 解出过短', { auth: { enabled: true, mode: 'password', passwordHash: 'scrypt$32768$8$1$YWJjZGVmZ2hpamtsbW5vcA$YWJj' } }, 'auth.passwordHash'],
    ['mode=shared-token + 空 sharedTokenHash', { auth: { enabled: true, mode: 'shared-token', sharedTokenHash: '' } }, 'auth.sharedTokenHash'],
    ['mode=totp + 空 totpSecret', { auth: { enabled: true, mode: 'totp', passwordHash: hashPassword(FAKE_PASSWORD) } }, 'auth.totpSecret'],
    ['mode=totp + 缺口令', { auth: { enabled: true, mode: 'totp', totpSecret: '12345678901234567890' } }, 'auth.passwordHash'],
  ]
  for (const [label, raw, expectedPath] of cases) {
    const paths = problemsOf(raw).map((p) => p.path)
    check(`配置层拒：${label} → ${expectedPath}`,
      paths.includes(expectedPath),
      paths.join(',') || '（没有报错）')
  }

  // 合法的必须放行 —— 只验「该拦的拦住」会让规则越收越紧，最后逼人加放行开关。
  check('合法 password 配置放行',
    normalizeConfig({ auth: { enabled: true, mode: 'password', passwordHash: hashPassword(FAKE_PASSWORD) } }).ok === true)
  check('合法 shared-token 配置放行',
    normalizeConfig({ auth: { enabled: true, mode: 'shared-token', sharedTokenHash: digestSharedToken(FAKE_TOKEN) } }).ok === true)
  check('合法 totp 配置放行',
    normalizeConfig({
      auth: {
        enabled: true,
        mode: 'totp',
        passwordHash: hashPassword(FAKE_PASSWORD),
        totpSecret: '12345678901234567890',
      },
    }).ok === true)
  check('enabled=false 时凭据为空仍合法（可选能力不是必填）',
    normalizeConfig({ auth: { enabled: false, mode: 'none' } }).ok === true)

  // 配置层与运行期共用同一份格式知识 —— 这是「判据双源」的正面案例。
  const badHash = 'scrypt$32768$8$1$!!!!$!!!!'
  const configRejects = problemsOf({ auth: { enabled: true, mode: 'password', passwordHash: badHash } }).length > 0
  const runtimeRejects = verifyPassword(FAKE_PASSWORD, badHash).ok === false
  check('配置层与运行期对同一个坏串结论一致（judgment 双源已消除）',
    configRejects === true && runtimeRejects === true)
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑩ 默认关闭：不许影响既有行为
// ═════════════════════════════════════════════════════════════════════════════

section('⑩ 默认关闭')

{
  const off = createAuthMiddleware({ auth: { enabled: false, mode: 'none' } })
  const decision = off.judge(fakeReq(), { pathname: '/api/dsh-butler/advance' })
  check('默认配置下一切走 disabled（不改动既有 18 个端点的行为）',
    decision.verdict === 'disabled')
  check('disabled 不写响应（交给下一层判，通常是 http.js 的围栏）',
    off.statusFor(decision) === null)

  const described = off.describe()
  check('describe() 报出 enabled:false 与 mode:none',
    described.enabled === false && described.mode === 'none',
    JSON.stringify(described))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑪ 窗口下界钳制：at<30 时不抛异常
// ═════════════════════════════════════════════════════════════════════════════

section('⑪ 窗口下界钳制（at<30 时 counter 会变负）')

// 这一组守的是「认证函数不许抛」。抛出去会冒到 HTTP 层变成 500，
// 而正确答案是「这个码不对」。500 会让客户端以为「服务器坏了、重试」，
// 重试又触发新的失败计数，最后把正确的人锁在外面。
{
  const SMALL = 'JBSWY3DPEHPK3PXP'
  for (const at of [0, 15, 29]) {
    let threw = null
    let result = null
    try {
      result = verifyTotp(SMALL, '000000', { at })
    } catch (error) {
      threw = error
    }
    // 断言的是「不抛且 ok:false」——不是 ok:true。
    // 这几个时刻的 base=0，窗口下界钳到 0 之后「上一个步长」不存在，
    // 所以除非用户恰好猜到当前码，否则必然不匹配。
    check('钳制：at=' + at + ' 不抛异常且返回 ok:false',
      threw === null && result?.ok === false,
      threw ? '抛了：' + threw.message : JSON.stringify(result))
  }

  // 底层 hotp 也不许抛：输入非法与函数坏了必须分开。
  {
    const key = decodeSecret(SMALL)
    let threw = null
    let value = null
    try {
      value = hotp(key, -1)
    } catch (error) {
      threw = error
    }
    check('钳制：hotp(counter=-1) 不抛，且返回一个不可能匹配的等长串',
      threw === null && typeof value === 'string' && value.length === 6 && !/^\d{6}$/.test(value),
      threw ? '抛了：' + threw.message : JSON.stringify(value))
  }

  // 钳制不能把正常窗口一起削掉：at=15 时当前窗口的码必须仍能通过。
  {
    const current = totpAt(SMALL, 15)
    const result = verifyTotp(SMALL, current, { at: 15 })
    check('钳制：at=15 时当前窗口的码仍然通过（钳制只削掉不存在的窗口）',
      result.ok === true && result.drift === 0,
      JSON.stringify(result))
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑫ TOTP 重放防护（单调 counter）
// ═════════════════════════════════════════════════════════════════════════════

section('⑫ TOTP 重放防护（同一 counter 或更早的，一律拒）')

{
  const SECRET_REPLAY = 'JBSWY3DPEHPK3PXP'
  const stored = hashPassword(FAKE_PASSWORD)
  let NOW = 1700000060
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'totp', passwordHash: stored, totpSecret: SECRET_REPLAY, maxFailPerMin: 20, lockMinutes: 5 },
    now: () => NOW * 1000,
  })
  const req = fakeReq({ headers: {}, socket: { remoteAddress: '203.0.113.7' } })
  const tryCode = (at) => mw.judge(req, { pathname: '/api/dsh-butler/board', credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_REPLAY, at) } })

  const first = tryCode(NOW)
  check('重放：第一次用当前码 → allow', first.verdict === 'allow', JSON.stringify(first))

  const second = tryCode(NOW)
  check('重放：同一个码第二次 → deny bad-credential（不是 allow、也不是 bad-config）',
    second.verdict === 'deny' && second.code === 'bad-credential',
    JSON.stringify(second))

  // T+30 用新码：必须通过。这条守「防重放没有误伤正常推进」。
  NOW += 30
  const nextWindow = tryCode(NOW)
  check('重放：at+30 用新窗口的码 → allow（正常推进不受影响）',
    nextWindow.verdict === 'allow', JSON.stringify(nextWindow))

  // T+30 时回头用 T 的旧码：该 counter 已被用过，必须拒。
  const oldAfterAdvance = tryCode(NOW - 30)
  check('重放：at+30 回头用上一步的旧码 → deny（水位已经推进）',
    oldAfterAdvance.verdict === 'deny' && oldAfterAdvance.code === 'bad-credential',
    JSON.stringify(oldAfterAdvance))

  // T+60 用新码：仍然通过 —— 证明水位不会「锁死」后续窗口。
  NOW += 30
  const third = tryCode(NOW)
  check('重放：at+60 用新码 → allow（水位单调但不会锁死后面）',
    third.verdict === 'allow', JSON.stringify(third))

  // T+60 用 T 的码（两步之前）：自然失效，不是被重放判据误伤。
  const veryOld = tryCode(NOW - 60)
  check('重放：at+60 用两步前的旧码 → deny（本来就不在窗口内，不是重放判据的功劳）',
    veryOld.verdict === 'deny', JSON.stringify(veryOld))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑫b 重放的**状态转移**：首次就落在 drift<0 分支
// ═════════════════════════════════════════════════════════════════════════════
//
// ## 为什么单独一段，且必须用**全新实例**
//
// ⑫ 段的 6 条断言里第一条 `tryCode(NOW)` 就把水位推进了，之后所有
// 「回头用旧码」的断言都依赖这个前置。于是「水位从未推进」的情形零覆盖 ——
// 而漏洞恰好只在那里出现。
//
// 修前实测（这里是真事，不是构造）：
//   A 首次即 drift=-1，同码 5 次 → 放行 5/5
//   B 对照 drift=0，同码 2 次    → 第 2 次拒
//
// 根因：`lastUsedCounter` 初值 null，`counter <= null` 恒为假，
// 于是 drift<0 分支对每一次提交都放行，且从不登记。
// 一个单调水位表达不了两件事（「时间走到哪」与「这个用没用过」）。
//
// **这一段的断言在修之前必红、修之后必绿 —— 可以直接当反向插桩用。**

section('⑫b 重放状态转移（首次即 drift<0，水位从未推进）')

{
  const SECRET_GAP = 'JBSWY3DPEHPK3PXP'
  const stored = hashPassword(FAKE_PASSWORD)
  const NOW = 1700000060

  // 每个场景一个全新 middleware —— 复用实例会带上上一个场景的水位。
  const freshMw = () => createAuthMiddleware({
    auth: { enabled: true, mode: 'totp', passwordHash: stored, totpSecret: SECRET_GAP, maxFailPerMin: 50, lockMinutes: 5 },
    now: () => NOW * 1000,
  })
  const req = fakeReq({ headers: {}, socket: { remoteAddress: '203.0.113.9' } })
  const submit = (mw, at) => mw.judge(req, {
    pathname: '/api/dsh-butler/board',
    credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_GAP, at) },
  })

  // ① 首次 drift=-1：只该放行一次，第二次必须拒。
  {
    const mw = freshMw()
    const a = submit(mw, NOW - 30)
    const b = submit(mw, NOW - 30)
    const c = submit(mw, NOW - 30)
    check('⑫b 首次 drift=-1 第一次 → allow', a.verdict === 'allow', JSON.stringify(a))
    check('⑫b 首次 drift=-1 第二次 → deny（修前这里是 allow，放行 5/5）',
      b.verdict === 'deny', JSON.stringify(b))
    check('⑫b 首次 drift=-1 第三次 → 仍 deny（不是只防住第二次）',
      c.verdict === 'deny', JSON.stringify(c))
  }

  // ② 先 drift=-1 再用当前窗口的新码：不能被水位挡住（不能作废未来窗口）。
  {
    const mw = freshMw()
    const back = submit(mw, NOW - 30)
    const forward = submit(mw, NOW)
    check('⑫b drift=-1 之后用当前窗口的新码 → allow（回退不作废未来）',
      back.verdict === 'allow' && forward.verdict === 'allow',
      JSON.stringify({ back: back.verdict, forward: forward.verdict }))
  }

  // ③ 反复 drift=-1 之后，后续窗口正常。
  {
    const mw = freshMw()
    for (let i = 0; i < 3; i += 1) submit(mw, NOW - 30)
    const next = submit(mw, NOW + 30)
    check('⑫b 三次重复 drift=-1 之后，at+30 新码 → allow',
      next.verdict === 'allow', JSON.stringify(next))
  }

  // ④ drift<0 与 drift=0 两分支对「同码第二次」结论必须一致。
  //
  // 这条是这次漏洞的本质：两个分支的状态转移不一致。
  // 判据不写「各自对不对」，而写「两者必须一致」—— 它自动适配任何修法。
  {
    const mwBack = freshMw()
    const backFirst = submit(mwBack, NOW - 30)
    const backSecond = submit(mwBack, NOW - 30)

    const mwNow = freshMw()
    const nowFirst = submit(mwNow, NOW)
    const nowSecond = submit(mwNow, NOW)

    check('⑫b drift<0 与 drift=0 对「同码第二次」给同一结论（两分支状态转移一致）',
      backFirst.verdict === nowFirst.verdict && backSecond.verdict === nowSecond.verdict,
      JSON.stringify({
        driftNegative: [backFirst.verdict, backSecond.verdict],
        driftZero: [nowFirst.verdict, nowSecond.verdict],
      }))
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑫c 重放水位的**隔离**：A 的登录不许堵死 B 的合法漂移码
// ═════════════════════════════════════════════════════════════════════════════
//
// ## 这是第三个真漏洞（已实测，不是构造）
//
// 早先 `lastUsedCounter` 与 `usedCounters` 是**全局单值**，不按来源隔离：
//
//   A 用准时钟登录              → allow
//   B 的时钟慢 30s，用漂移码登录 → deny bad-credential   ← 被 A 堵死
//
// 而那段代码的注释写的是「不会误拒『码填晚了』的合法用户」——
// 注释与实现矛盾，因为「合法用户」在跨来源时不止一个人。
//
// 本机是单管理员场景所以不炸；但只要多一个持有 TOTP 的人（或同一个人换设备），
// 先登录的那个就会把另一个挡住，表现是「突然说我的码不对」，
// 而真实原因是别人刚刚登录过 —— 这种故障最难查，因为它不报错，只是拒绝。
//
// ## 判据为什么不写「A 和 B 都 allow」
//
// 单写「都 allow」会被「根本不判重放」蒙混过关（那就都 allow 了）。
// 所以同时要求：**同一个人连续两次仍然拒**（证明重放防护还在），
// **不同人各自第一次都放行**（证明隔离生效）。两条一起才既防漏又防过。

section('⑫c 重放水位按来源隔离（一个人登录不挡另一个人）')

{
  const SECRET_ISO = 'JBSWY3DPEHPK3PXP'
  const stored = hashPassword(FAKE_PASSWORD)
  const NOW_ISO = 1700000060
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'totp', passwordHash: stored, totpSecret: SECRET_ISO, maxFailPerMin: 50, lockMinutes: 5 },
    now: () => NOW_ISO * 1000,
  })

  const reqOf = (ip) => fakeReq({ headers: {}, socket: { remoteAddress: ip } })
  const submitAs = (ip, at) => mw.judge(reqOf(ip), {
    pathname: '/api/dsh-butler/board',
    credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_ISO, at) },
  })

  // 判据一：不同来源各自第一次都放行（隔离生效）。
  const aFirst = submitAs('198.51.100.21', NOW_ISO)
  const bFirst = submitAs('198.51.100.22', NOW_ISO - 30)
  check('⑫c 不同来源：A 用准时钟码 → allow', aFirst.verdict === 'allow', JSON.stringify(aFirst))
  check('⑫c 不同来源：B 用慢 30s 的漂移码 → allow（修前这里被 A 的水位堵死）',
    bFirst.verdict === 'allow', JSON.stringify(bFirst))

  // 判据二：同一来源连续两次仍然拒（重放防护没被隔离改坏）。
  const aSecond = submitAs('198.51.100.21', NOW_ISO)
  check('⑫c 同一来源第二次 → 仍 deny（隔离不能把重放防护一起放掉）',
    aSecond.verdict === 'deny', JSON.stringify(aSecond))

  // 判据三：B 自己的重放也拒（B 也有独立水位，不是「B 永远放行」）。
  const bSecond = submitAs('198.51.100.22', NOW_ISO - 30)
  check('⑫c 同一来源 B 第二次 → deny（B 有自己的水位，不是恒放行）',
    bSecond.verdict === 'deny', JSON.stringify(bSecond))

  // 判据四：拿不到来源时的退路必须写明。
  //
  // 缺 source 会退化成单个共享桶（与修前行为一致）。这是**刻意**的：
  // 假装隔离等于给一个不存在的保证。这条断言把那个决定钉住，
  // 免得后来人以为「没来源也天然隔离」。
  const noSrc = createAuthMiddleware({
    auth: { enabled: true, mode: 'totp', passwordHash: stored, totpSecret: SECRET_ISO, maxFailPerMin: 50, lockMinutes: 5 },
    now: () => NOW_ISO * 1000,
  })
  const bare = { headers: {}, socket: {} }
  const n1 = noSrc.judge(bare, { pathname: '/x', credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_ISO, NOW_ISO) } })
  const n2 = noSrc.judge(bare, { pathname: '/x', credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_ISO, NOW_ISO) } })
  check('⑫c 拿不到来源时退化成共享桶（第二次仍拒，不假装隔离）',
    n1.verdict === 'allow' && n2.verdict === 'deny',
    JSON.stringify({ first: n1.verdict, second: n2.verdict }))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑫d 按来源隔离的**已知代价**：同一个码可以被两个来源各用一次
// ═════════════════════════════════════════════════════════════════════════════
//
// ## 为什么要把代价也写成断言
//
// ⑫c 证明隔离生效（A 登录不挡 B），读起来像纯收益。但它有代价：
// **同一个 TOTP 码在两个不同来源各能放行一次**。
//
//   A 首次用码 → allow
//   A 再次用码 → deny        ← 同源重放守住了
//   B 首次用同一个码 → allow  ← 同一码被用了第二次
//
// 这不是缺陷，是设计的必然结果，理由有三条：
//   ① TOTP 码本身不含来源信息，谁有 secret 谁能算，跨来源无法区分「同一个人换设备」
//      与「另一个人」；
//   ② 若不隔离，A 的水位会堵死 B 的合法漂移码（这是已实测的第二个漏洞）；
//   ③ 真正防得住的是**同源重放**——截获者要跨来源重放，前提是已经拿到了码，
//      而那时他本来就能用。
//
// 但「有理由」不等于「没代价」。不写这条断言，将来有人读到 ⑫c 会以为隔离是纯收益，
// 而不知道它放宽了跨来源重放。**已知取舍必须显式写下来，否则它会被当成不存在。**
//
// 若将来要收紧（比如「一个码全局只能成功一次」），这条断言会红 —— 那时应当
// 有意识地改它，而不是让它在无人知晓的情况下被改掉。

section('⑫d 已知取舍：同一码跨来源各放行一次（不是缺陷，但要写明）')

{
  const SECRET_X = 'JBSWY3DPEHPK3PXP'
  const stored = hashPassword(FAKE_PASSWORD)
  const NOW_X = 1700000060
  const mw = createAuthMiddleware({
    auth: { enabled: true, mode: 'totp', passwordHash: stored, totpSecret: SECRET_X, maxFailPerMin: 50, lockMinutes: 5 },
    now: () => NOW_X * 1000,
  })
  const submitAs = (ip) => mw.judge(
    fakeReq({ headers: {}, socket: { remoteAddress: ip } }),
    { pathname: '/api/dsh-butler/board', credential: { password: FAKE_PASSWORD, totp: totpAt(SECRET_X, NOW_X) } },
  )

  const a1 = submitAs('198.51.100.41')
  const a2 = submitAs('198.51.100.41')
  const b1 = submitAs('198.51.100.42')

  check('⑫d 同一来源重放被拒（这是真正守住的那一层）',
    a1.verdict === 'allow' && a2.verdict === 'deny',
    JSON.stringify({ first: a1.verdict, second: a2.verdict }))
  check('⑫d 已知取舍：同一码在另一来源首次仍放行（跨来源重放未防，是隔离的代价）',
    b1.verdict === 'allow',
    JSON.stringify({ bFirst: b1.verdict, note: '若要收紧，改这条断言即代表有意识地改了取舍' }))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑬ disabled 的可观测信号（passthrough）
// ═════════════════════════════════════════════════════════════════════════════

section('⑬ disabled 必须可区分（响应层看不出来，只能看返回值）')

{
  const off = createAuthMiddleware({ auth: { enabled: false } })
  const decision = off.judge(fakeReq(), { pathname: '/api/dsh-butler/board' })

  check('passthrough：disabled 时返回 passthrough:true',
    decision.verdict === 'disabled' && decision.passthrough === true,
    JSON.stringify(decision))

  // 关键：**disabled 与 allow 在响应层完全同形**。这条把坑写死 ——
  // 调用方若只看「writeDecision 有没有写响应」，两者分辨不出来。
  {
    const allowDecision = { verdict: 'allow', via: 'password' }
    check('passthrough：disabled 与 allow 的 statusFor 都是 null（响应层确实分不开）',
      off.statusFor(decision) === null && off.statusFor(allowDecision) === null,
      'disabled=' + String(off.statusFor(decision)) + ' allow=' + String(off.statusFor(allowDecision)))
    check('passthrough：因此调用方必须看 verdict 或 passthrough，不能只看有没有写响应',
      decision.verdict !== allowDecision.verdict && decision.passthrough === true)
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑭ recordSuccess 清零失败计数（顺序语义）
// ═════════════════════════════════════════════════════════════════════════════

section('⑭ 成功清计数但不破锁（顺序语义）')

{
  const limiter = createRateLimiter({ maxFailPerMin: 3, lockMinutes: 5, now: () => 1700000000000 })
  const SOURCE = '198.51.100.9'

  const f1 = limiter.recordFailure(SOURCE)
  const f2 = limiter.recordFailure(SOURCE)
  check('顺序：两次失败后 remainingAttempts 应为 1',
    f2.locked === false && f2.remainingAttempts === 1,
    JSON.stringify(f2))

  // recordSuccess 不返回值（它只是清桶）。要观察「计数被清零」，
  // 只能看下一次 recordFailure 的 remainingAttempts —— 那才是可断言的事实。
  limiter.recordSuccess(SOURCE)

  // 关键：成功之后重新从 2 开始递减，而不是从 0 继续掉下去。
  const f3 = limiter.recordFailure(SOURCE)
  const f4 = limiter.recordFailure(SOURCE)
  check('顺序：成功后再两次失败，第三次与第四次 recordFailure 的 locked 均为 false',
    f3.locked === false && f4.locked === false,
    'f3=' + JSON.stringify(f3) + ' f4=' + JSON.stringify(f4))
  check('顺序：成功清空前一次计数（f3 的 remainingAttempts 是 2 而不是 0）',
    f3.remainingAttempts === 2 && f4.remainingAttempts === 1,
    'f3=' + f3.remainingAttempts + ' f4=' + f4.remainingAttempts)
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑮ 默认窗口恰为 ±1
// ═════════════════════════════════════════════════════════════════════════════

section('⑮ 默认窗口恰为 ±1（放宽 = 两步验证静默降级）')

{
  const SECRET_W = 'JBSWY3DPEHPK3PXP'
  const at = 1700000060
  const base = counterFor(at)

  const prev = verifyTotp(SECRET_W, totpAt(SECRET_W, (base - 1) * 30), { at })
  const next = verifyTotp(SECRET_W, totpAt(SECRET_W, (base + 1) * 30), { at })
  const twoBack = verifyTotp(SECRET_W, totpAt(SECRET_W, (base - 2) * 30), { at })
  const twoAhead = verifyTotp(SECRET_W, totpAt(SECRET_W, (base + 2) * 30), { at })

  check('默认窗口：at+30 的上一步码通过（不传 window）',
    prev.ok === true && prev.drift === -1, JSON.stringify(prev))
  check('默认窗口：at+60 的两步前码被拒（不传 window）',
    twoBack.ok === false, JSON.stringify(twoBack))
  check('默认窗口：下一步码通过（对称边界）',
    next.ok === true && next.drift === 1, JSON.stringify(next))
  check('默认窗口：两步之后的码被拒（对称边界）',
    twoAhead.ok === false, JSON.stringify(twoAhead))
}

// ═════════════════════════════════════════════════════════════════════════════
// ⑯ 过期失效不依赖 sweep
// ═════════════════════════════════════════════════════════════════════════════

section('⑯ 会话过期不依赖 sweep（只读路径也必须失效）')

{
  // 造一个「只有 verify、没有 sweep 机会」的 store：
  // 构造后直接把 now 推到 TTL 之后，只调 verify —— 期间一次 size()/sweep 都不调。
  let NOW = 1700000000000
  const only = createSessionStore({ now: () => NOW })
  // issue(token, ttlMin)：token 由调用方生成，store 只记台账。
  // ttl 用 1 分钟，然后把 now 推到 2 分钟之后。
  const token = 'test-session-token-only'
  only.issue(token, 1)
  check('过期：刚签发时 verify 通过', only.verify(token).ok === true)

  NOW += 2 * 60 * 1000
  const afterExpiry = only.verify(token)
  check('过期：只调 verify（不 sweep）也会失效 —— 不是靠 size() 顺手清掉',
    afterExpiry.ok === false, JSON.stringify(afterExpiry))
}

// ─────────────────────────────────────────────────────────────────────────────
// 汇总
// ─────────────────────────────────────────────────────────────────────────────

console.log('')
console.log(`${passed}/${passed + failed} 通过`)
if (failed > 0) {
  console.log('失败项：')
  for (const name of failures) console.log('  - ' + name)
}
process.exit(failed === 0 ? 0 : 1)
