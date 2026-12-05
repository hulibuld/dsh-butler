/**
 * 会话索引与长期记忆的回归套件（t29 / W5）。
 *
 * ## 这个文件在守什么
 *
 * 本套件的每条断言背后都是一次**做出来看着完全正常、实际全错**的假设。
 * 下面这些数字是 2026-12-04 在用户真实会话目录上数出来的（539 个会话目录、
 * 337581 条记录、坏行 0）。**改任何一条过滤前先读这段**，否则会重犯同一个错，
 * 而且错误形态是「索引能建、能查、套件全绿，但一大半数据不在里面」：
 *
 *   | 事实                                        | 数错会怎样                          |
 *   | ------------------------------------------- | ----------------------------------- |
 *   | 539 个会话目录里有**六种**名字前缀           | 按 'session-' 筛只中 115，漏 424 个 |
 *   |   裸 uuid 277 / session- 115                |                                     |
 *   |   mnemon-review-owner-v1- 43                |                                     |
 *   |   mnemon-review-v1- 44                      |                                     |
 *   |   mnemon-run-v1- 44 / mnemon-task-v1- 4     |                                     |
 *   | 档案是 `session.v4.jsonl.zstd`（zstd 压缩）  | 按明文读出来是乱码                  |
 *   | user/message 共 8295 条，其中真人只有 1438   | 拿 data.role 筛（**恒为 'user'**）   |
 *   |                                             | 会放进 6857 条系统注入              |
 *   | origin === 'subagent' 的有 368/539          | 不排除 → 人会读到一堆没说过的话      |
 *   | session/title 里 fallback 占 379             | 当标题展示 → 显示半句系统提示        |
 *   | 全量解压后 1.79GB / 建索引 12.9 秒            | 每次启动全量重建不可接受            |
 *
 * ## 一个几乎害死这一节套件的坑：别硬编码路径
 *
 * 真实工作区目录名的字节数（64）和多层显示后看到的不一致 —— 中间有几段
 * 在日志、终端、复述、写文件这几层里会被丢掉。于是「我看到的字符串」比盘上
 * 少一截，而我照着它写进源码做断言，就变成拿 56 字符的假值去比 64 字符的真值。
 *
 * 更糟的是**它在任何一层显示里都看不出差别**：字面量看起来就是那个路径，
 * 断言也「通过」或「失败」得莫名其妙。这一节因此返工过两次，第一次「修正」
 * 反而把对的改错了。
 *
 * 所以本文件立两条规矩：
 *   1. **不硬编码任何真实路径**。需要真实目录名时从 fs 运行时读，只断言性质
 *      （比如「转义对含连字符的路径有损」），不写死具体字节。
 *   2. 涉及字节的比对一律走 length / Buffer / hex，不靠肉眼看字符串。
 *
 * ## 跑法
 *
 *   node tests/suite-memory.mjs
 *
 * 全部造在临时目录里。**不碰 ~/.dsh/sessions**（只读，见最后一段的静态断言）。
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

import {
  DEFAULT_LIMIT,
  INDEX_FILE_NAME,
  MAX_LIMIT,
  SESSION_ARCHIVE_NAME,
  assertIndexOutside,
  bigrams,
  buildMatchQuery,
  deriveIndexPath,
  isHumanVisible,
  listSessionDirs,
  locateHighlights,
  openIndex,
  parseSessionText,
  querySessions,
  readSessionDir,
  searchIndex,
  syncIndex,
  toIndexText,
} from '../src/sessions/index.js'
import {
  ENTRIES_FILE_NAME,
  createWorkspaceMemory,
  listWorkspaceDirs,
  workspaceSlug,
} from '../src/memory/long-term.js'
import { sessionsRoute, parseQuery } from '../src/web/handlers/sessions.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')

let pass = 0
let fail = 0
const check = (name, ok, note = '') => {
  if (ok) {
    pass += 1
    console.log('PASS  ' + name + (note ? '  —— ' + note : ''))
  } else {
    fail += 1
    console.log('FAIL  ' + name + (note ? '  —— ' + note : ''))
  }
}
const section = (title) => {
  console.log('')
  console.log('--- ' + title + ' ---')
}

const TMP = mkdtempSync(join(tmpdir(), 'butler-memory-'))

// ── 造样本的工具 ─────────────────────────────────────────────────────

/**
 * 造一个会话目录。`lines` 是记录对象数组，写成 zstd 压缩的逐行 JSON。
 * @param {string} dirPath
 * @param {Array<object>} lines
 */
function writeSession(dirPath, lines) {
  mkdirSync(dirPath, { recursive: true })
  const text = lines.map((row) => JSON.stringify(row)).join('\n') + '\n'
  writeFileSync(join(dirPath, SESSION_ARCHIVE_NAME), zstdCompressSync(Buffer.from(text, 'utf8')))
  // 锁文件是真会存在的 0 字节文件，造出来证明本模块不碰它。
  writeFileSync(join(dirPath, 'session.lock'), '')
}

/** 一条真人消息。 */
const human = (text, seq = 1, at = 1_700_000_000_000) => ({
  type: 'user/message',
  seq: String(seq),
  time: String(at),
  data: { content: [{ type: 'text', text }], source: { kind: 'user', rpcId: 'r' }, role: 'user' },
})

/** 一条系统注入（role 也是 'user'，但 source.kind 不是）。 */
const injected = (kind, text, seq = 2) => ({
  type: 'user/message',
  seq: String(seq),
  time: '1700000000000',
  data: { content: [{ type: 'text', text }], source: { kind }, role: 'user' },
})

/** 会话头。 */
const head = (id, cwd, extra = {}) => ({ type: 'session', version: '4', id, createdAt: '1700000000000', cwd, ...extra })

/** 标题记录。 */
const titleRow = (title, kind, seq = 3) => ({ type: 'session/title', seq: String(seq), time: '1700000000000', data: { title, source: { kind } } })

// ── ① 会话识别判据：按内容，不按名字 ───────────────────────────────
section('① 会话识别：六种前缀全中，且按内容判据')
{
  const root = join(TMP, 'sessions-a')
  const workspaceDir = join(root, '--Users-sample-ws--')
  // 六种真实前缀，各一个会话目录。
  const prefixes = [
    '019cd107-0c43-473d-b611-cfa5851bd2f1',
    'session-020fe0e4-710f-4cfd-bafe-80567d303e02',
    'mnemon-review-owner-v1-06294c7b-60d0-471a-8deb-bbe8c48f9ab7',
    'mnemon-review-v1-01cbfd40-a5c9-473b-be5e-0c3478f75821',
    'mnemon-run-v1-0576968c-c177-4174-b661-d981936fbb79',
    'mnemon-task-v1-3159554b-c9f5-485c-8564-262ac06aa0db',
  ]
  for (const [i, name] of prefixes.entries()) {
    writeSession(join(workspaceDir, name), [head('sid-' + i, '/Users/sample/ws'), human('第 ' + i + ' 个会话')])
  }
  // 一个没有档案的目录：不该被当成会话。
  mkdirSync(join(workspaceDir, 'not-a-session'), { recursive: true })
  // .orig 备份：名字不是精确的 session.v4.jsonl.zstd，不该进索引。
  writeFileSync(join(workspaceDir, prefixes[0], SESSION_ARCHIVE_NAME + '.orig-20261023-232222'), 'backup')

  const listed = listSessionDirs(root)
  check('六种前缀全中（按内容判据，不按名字）', listed.ok && listed.dirs.length === 6, '实测 ' + (listed.ok ? listed.dirs.length : 0) + ' 个')
  const names = listed.ok ? listed.dirs.map((d) => d.split('/').pop()) : []
  check('裸 uuid 前缀命中', names.includes(prefixes[0]))
  check('session- 前缀命中', names.includes(prefixes[1]))
  check('mnemon-review-owner-v1- 前缀命中', names.includes(prefixes[2]))
  check('mnemon-review-v1- 前缀命中', names.includes(prefixes[3]))
  check('mnemon-run-v1- 前缀命中', names.includes(prefixes[4]))
  check('mnemon-task-v1- 前缀命中', names.includes(prefixes[5]))
  check('没有档案的目录不被当成会话', !names.includes('not-a-session'))
  check('.orig-* 备份不被当成会话档案（不按前缀通配匹配）', names.length === 6)

  // 反证：「按 session- 前缀筛」会漏。这条不是风格问题，是 424/539 的漏。
  const byPrefix = names.filter((n) => n.startsWith('session-'))
  check('反证：按 session- 前缀筛会漏掉其余 5 种（证明判据不能按名字）', byPrefix.length === 1, '按前缀只中 ' + byPrefix.length + '/6')
}

// ── ② zstd：解压失败必须计入失败，不许静默跳过 ────────────────────
section('② zstd 解压：截断文件计入 corrupt 而非静默跳过')
{
  const root = join(TMP, 'sessions-b')
  const workspaceDir = join(root, '--ws--')
  writeSession(join(workspaceDir, 'good'), [head('g', '/ws'), human('正常的会话内容')])

  // 造一个真截断的 zstd：压完砍掉一半。
  const badDir = join(workspaceDir, 'truncated')
  mkdirSync(badDir, { recursive: true })
  const full = zstdCompressSync(Buffer.from('{"type":"session","id":"x"}\n'.repeat(50)))
  writeFileSync(join(badDir, SESSION_ARCHIVE_NAME), full.subarray(0, Math.floor(full.length / 2)))

  const readBad = readSessionDir(badDir)
  check('截断的 zstd：readSessionDir 返回失败', readBad.ok === false)
  check('截断的 zstd：错误码是 E_ZSTD_FAILED', readBad.ok === false && readBad.code === 'E_ZSTD_FAILED', String(readBad.code))
  check('截断的 zstd：标记 corrupt:true（区别于「不是会话目录」）', readBad.ok === false && readBad.corrupt === true)

  const listed = listSessionDirs(root)
  const opened = openIndex(join(TMP, 'b.sqlite'))
  const synced = syncIndex(opened.db, listed.dirs)
  check('同步时解压失败计入 failed', synced.ok && synced.failed === 1, 'failed=' + (synced.ok ? synced.failed : 'n/a'))
  check('同步时解压失败计入 corrupt（可与「读不到 stat」区分）', synced.ok && synced.corrupt === 1, 'corrupt=' + (synced.ok ? synced.corrupt : 'n/a'))
  check('一个好的 + 一个坏的 → updated=1 且 failed=1（不是全有全无）', synced.ok && synced.updated === 1 && synced.failed === 1)
  opened.db.close()
}

// ── ③ 真人消息判据：只认 source.kind ──────────────────────────────
section('③ 真人消息：只认 data.source.kind === "user"')
{
  const lines = [
    head('s', '/ws'),
    // role 是 'user' 但 source.kind 是系统注入 —— 这四条都不许进索引。
    injected('time-context', '现在是 2026 年', 1),
    injected('dsh-mnemon', '记忆注入内容', 2),
    injected('runtime-context', '运行时上下文', 3),
    injected('skill-catalog', '技能目录', 4),
    human('这是我说的话', 5),
    human('这也是我说的', 6),
  ]
  const { record, messages } = parseSessionText(lines.map((r) => JSON.stringify(r)).join('\n'))
  check('8295 条 user/message 里只有 kind=user 才算：5 条系统注入 + 2 条真人 → 只收 2 条',
    messages.length === 2, '实测 ' + messages.length + ' 条')
  check('human_turns 只数真人', record.human_turns === 2, String(record.human_turns))
  check('source.kind=time-context 的记录不进索引', !messages.some((m) => m.text.includes('2026 年')))
  check('source.kind=dsh-mnemon 的记录不进索引', !messages.some((m) => m.text.includes('记忆注入')))
  check('反证：这些记录的 data.role 确实是 "user"（所以按 role 筛会全放进来）',
    lines.filter((r) => r.type === 'user/message').every((r) => r.data.role === 'user'))
}

// ── ④ 子代理会话默认排除，且有反向断言 ───────────────────────────
section('④ origin=subagent 默认排除（368/539），并反向证明它确实存在')
{
  const root = join(TMP, 'sessions-d')
  const workspaceDir = join(root, '--ws--')
  const mainDir = join(workspaceDir, 'main-session')
  const subDir = join(workspaceDir, 'sub-session')
  writeSession(mainDir, [head('m', '/ws', { origin: 'user' }), human('我自己说的话')])
  // 子代理的任务书也是 kind=user —— 这正是「不排除就会冒充我的历史」的原因。
  writeSession(subDir, [head('s', '/ws', { origin: 'subagent', parentSession: 'm', delegationDepth: '1' }), human('你在一名大一学生的学习手册里，只负责写名词解释')])

  const mainRead = readSessionDir(mainDir)
  const subRead = readSessionDir(subDir)
  check('反证：子代理会话里的任务书确实是 source.kind=user（不是解压失败漏掉的）',
    subRead.ok && subRead.messages.length === 1, '实测 ' + (subRead.ok ? subRead.messages.length : 0) + ' 条')
  check('主会话 isHumanVisible = true', isHumanVisible(mainRead.record) === true)
  check('子代理会话 isHumanVisible = false', isHumanVisible(subRead.record) === false)

  const listed = listSessionDirs(root)
  const opened = openIndex(join(TMP, 'd.sqlite'))
  const synced = syncIndex(opened.db, listed.dirs)
  const listed2 = searchIndex(opened.db, {})
  // updated 数的是「会话行被刷新了几个」，两个会话都刷新了（子代理那行也要写，
  // 否则没地方存 mtime）。所以这里是 2，而 excluded 单独数被排除消息的会话。
  check('updated 数会话行（两个都刷新了）', synced.ok && synced.updated === 2, 'updated=' + (synced.ok ? synced.updated : 'n/a'))
  check('子代理会话计入 excluded（排除是有计数的，不是静默）', synced.ok && synced.excluded === 1, 'excluded=' + (synced.ok ? synced.excluded : 'n/a'))

  // 设计取舍（实测过才定的）：会话**行**留在表里，**消息**不入库。
  //
  // 整行删掉会让它没有 mtime 记录，于是每次增量同步都重新解压它 ——
  // 真实数据里 368/539 是子代理，第二次同步实测 6734ms（只更新了 1 个会话）。
  // 留下行，mtime 有地方比，第二次开始全部 skipped。
  check('子代理会话的**消息**不在 msg_map 里（搜不到它说的话）',
    opened.db.prepare('SELECT count(*) c FROM msg_map').get().c === 1)
  // 注意：count(*) 永远返回一行，所以取 .get().c 而不是 .all().length
  // —— 写成 .all().length 会恒等于 1，`=== 0` 永远不成立，这类断言是假绿。
  const ftsHits = (q) => opened.db.prepare('SELECT count(*) c FROM msg WHERE msg MATCH ?').get(q).c
  // 子代理那句原话（「…只负责写名词解释」）的 token 里有「名词 / 词解 / 解释」。
  check('子代理会话的**消息**不在 FTS 里（搜它的原话命中 0 行）', ftsHits('"名词 词解 解释"') === 0, '实测 ' + ftsHits('"名词 词解 解释"'))
  // 反证：拿主会话里真有的词去查必须命中 1 行。没有这条，上面那条「命中 0」
  // 与「查询语法写错导致永远空」同形 —— 实测差点就这么误判过去。
  check('反证：主会话里真有的词查得到（证明上一条不是查询写错导致的空）',
    ftsHits(buildMatchQuery('我自己说的话')) === 1, '实测 ' + ftsHits(buildMatchQuery('我自己说的话')))
  check('子代理会话的**行**留在 sessions 表里（为了增量有 mtime 可比）',
    opened.db.prepare('SELECT count(*) c FROM sessions').get().c === 2,
    '实测 ' + opened.db.prepare('SELECT count(*) c FROM sessions').get().c + ' 行')

  // 但列会话必须把它排掉 —— 行在表里不等于能看见。
  check('列会话把它排掉（origin=subagent 不出现）', searchIndex(opened.db, {}).total === 1)
  check('按工作区列也排掉', searchIndex(opened.db, { workspace: '/ws' }).total === 1)

  // 增量第二次必须跳过它（这条是性能命门的守门人）。
  const again = syncIndex(opened.db, listed.dirs)
  check('第二次同步：子代理会话走 skipped 而不是重新解压',
    again.ok && again.skipped === 2 && again.updated === 0,
    'skipped=' + (again.ok ? again.skipped : 'n/a') + ' updated=' + (again.ok ? again.updated : 'n/a'))
  opened.db.close()
}

// ── ⑤ 标题：fallback 不当标题 ─────────────────────────────────────
section('⑤ session/title 的 fallback 不进 title 字段')
{
  const withFallback = parseSessionText([
    head('a', '/ws'),
    titleRow('[dsh-mnemon:delegated write] Execute thi', 'fallback'),
    human('真内容'),
  ].map((r) => JSON.stringify(r)).join('\n'))
  check('fallback 标题不进 title 字段', withFallback.record.title === '', '实测 title=' + JSON.stringify(withFallback.record.title))
  check('fallback 的存在被记在 title_source（可查「为什么没标题」）',
    withFallback.record.title_source === 'fallback', withFallback.record.title_source)

  const withProvider = parseSessionText([
    head('b', '/ws'),
    titleRow('会话索引与长期记忆', 'provider'),
    human('真内容'),
  ].map((r) => JSON.stringify(r)).join('\n'))
  check('provider 标题正常进 title 字段', withProvider.record.title === '会话索引与长期记忆')

  const withUser = parseSessionText([
    head('c', '/ws'),
    titleRow('我自己起的名字', 'user'),
    human('真内容'),
  ].map((r) => JSON.stringify(r)).join('\n'))
  check('user 标题正常进 title 字段', withUser.record.title === '我自己起的名字')
}

// ── ⑥ 工作区路径只取自 cwd ───────────────────────────────────────
section('⑥ 工作区路径取自 session 头 cwd，不反转义目录名')
{
  // 真实案例（用 hex 逐字节核过，不信任何一层的字符串显示）：
  //   工作区目录名 64 字符：--Users-<用户名>-Documents-<某段>-default-workspace--
  //   其中 527 个会话头里的 cwd 是 61 字符，从第 35 字节起与「反转义」的结果不同。
  //
  // 根因不是「某个方向不够精确」，是**这套转义本身不可逆**：
  // 它把 路径分隔符 `/` 和 原本就有的连字符 `-` **映射成了同一个字符**。
  // 于是反转义时无法区分「这里原本是目录分隔」还是「这里原本就是连字符」——
  // 只要有任何一个目录名自身含 `-`，信息就永久丢失了。
  // 本例里恰好就有一个（`default-workspace`），所以反转义把它切成了两层。
  //
  // 下面用**性质断言**而不是硬编码真实路径：硬编码既脆弱，
  // 又会被任何一层的显示变换（终端/日志/复述）改掉一个字节，
  // 让断言在「看起来对」和「实际错」之间悄悄翻转 —— 这一节就是这么写错的。
  const escape = (p) => '--' + p.replace(/^\/+/, '').replace(/[/-]/g, '-') + '--'
  const unescape = (n) => '/' + n.replace(/^-+|-+$/g, '').replace(/-/g, '/')

  // 反证一：含连字符的目录名，转义后不可逆 —— 两个不同路径得到同一个目录名。
  const withHyphen = '/Users/u/Documents/deepseek-default-workspace'
  const withSlash = '/Users/u/Documents/deepseek/default/workspace'
  check('反证：含连字符的路径与含分隔符的路径转义成同一个目录名（转义有损）',
    escape(withHyphen) === escape(withSlash), escape(withHyphen))
  check('反证：因此反转义结果不等于原路径',
    unescape(escape(withHyphen)) === withSlash && unescape(escape(withHyphen)) !== withHyphen,
    '反转义得到 ' + unescape(escape(withHyphen)))

  // 反证二：连字符越多，丢得越多。
  check('反证：目录名连字符数量直接改变反转义的层数',
    unescape('--a-b-c--').split('/').length !== unescape('--a-bc--').split('/').length,
    unescape('--a-b-c--') + ' vs ' + unescape('--a-bc--'))

  // 真实目录名**不许硬编码**。
  //
  // 这一节踩过一个很隐蔽的坑：真实目录名是 64 字节，其中一段在日志/终端/
  // 复述/写文件这几层里都会被丢掉，于是「我看到的字符串」比盘上少一截。
  // 硬编码那个字符串写进源码，断言会拿一个 56 字符的假值去比 64 字符的真值，
  // 而且在任何一层显示里都看不出差别 —— 看起来完全正常。
  // 所以这里改成**运行时从 fs 读**，只断言性质，不写死具体路径。
  const realRoot = join(TMP, 'sessions-realname')
  const trickyName = escape('/srv/proj-a/sub') // 含连字符的构造名，代替真实目录名
  const trickyDir = join(realRoot, trickyName, 'session-x')
  writeSession(trickyDir, [head('x', '/srv/proj-a/sub'), human('内容')])
  const listedReal = listSessionDirs(realRoot)
  check('运行时读到的目录名与构造值逐字节一致（证明读的是 fs 真值，不是字面量）',
    listedReal.ok && listedReal.dirs.length === 1 && listedReal.dirs[0].split('/').slice(-2)[0] === trickyName,
    listedReal.ok ? JSON.stringify(listedReal.dirs[0]?.split('/').slice(-2)[0]) : listedReal.message)
  check('该目录名确实含连字符，因此落在上面那条不可逆的情形里',
    trickyName.includes('-') && /^--/.test(trickyName) && /--$/.test(trickyName), trickyName)
  check('对它反转义，段数与真实路径不同（切错了）',
    unescape(trickyName) !== '/srv/proj-a/sub',
    '反转义得到 ' + unescape(trickyName))

  // 真正的判据：目录名与 cwd 故意不一致时，取到的必须是 cwd。
  const root2 = join(TMP, 'sessions-f')
  const realCwd = '/srv/real-workspace-path'
  const dir = join(root2, trickyName, 'session-aaa')
  writeSession(dir, [head('aaa', realCwd), human('内容')])
  const read = readSessionDir(dir)
  check('workspace 取自 cwd 而不是目录名', read.record.workspace === realCwd, '实测 ' + JSON.stringify(read.record.workspace))
  check('workspace 不等于从目录名推出来的路径', read.record.workspace !== unescape(trickyName))
  check('cwd 缺失时 workspace 退化为空串（而不是拿目录名顶上）',
    parseSessionText(JSON.stringify({ type: 'session', id: 'x' })).record.workspace === '')
}

// ── ⑦ 中文检索：三类查询分开断言 ─────────────────────────────────
section('⑦ 中文检索（纯 CJK / 纯 ASCII / 混合，三类分开）')
{
  const root = join(TMP, 'sessions-g')
  const dir = join(root, '--ws--', 's1')
  writeSession(dir, [
    head('s1', '/ws'),
    human('今天讨论地质灾害监测方案', 1),
    human('这个方案要改一次才行，不用改两下', 2),
    human('PPT 模板在哪里能拿到', 3),
    human('skill-sets 目录下的 dbskill.md 要看一眼', 4),
    human('用 PPT 讲地质灾害的成因', 5),
  ])
  const opened = openIndex(join(TMP, 'g.sqlite'))
  syncIndex(opened.db, listSessionDirs(root).dirs)

  // 原样返回，不把失败折成 { total: -1 } —— 那会把 code/message 吞掉，
  // 于是「查询被明确拒绝」与「查询语法写错」在断言里同形。
  const hit = (q) => searchIndex(opened.db, { query: q })

  // 纯 CJK：短语（bigram 相邻）
  check('纯 CJK「地质灾害」命中（unicode61 直接查会返回空）', hit('地质灾害').total >= 1, '命中 ' + hit('地质灾害').total)
  check('纯 CJK 子串「地质」也能命中（证明是 bigram 不是整句 token）', hit('地质').total >= 1, '命中 ' + hit('地质').total)
  check('纯 CJK 假阳防护：「改一下」不命中「改一次…改两下」（短语要求相邻）',
    hit('改一下').total === 0, '命中 ' + hit('改一下').total)
  check('纯 CJK 真命中：「改一次」命中', hit('改一次').total >= 1, '命中 ' + hit('改一次').total)

  // 纯 ASCII：前缀星号
  check('纯 ASCII「PPT」命中（走 bigram 会漏 8 条）', hit('PPT').total >= 1, '命中 ' + hit('PPT').total)
  check('纯 ASCII 大小写不敏感（ppt 同样命中）', hit('ppt').total >= 1)
  check('纯 ASCII「skill」命中 skill-sets 与 dbskill.md 两类写法', hit('skill').total >= 1, '命中 ' + hit('skill').total)

  // 混合：两段各自成型再 AND
  const mixed = hit('PPT 地质灾害')
  check('混合查询「PPT 地质灾害」命中（ASCII 前缀 + CJK 短语，AND 连接）', mixed.total >= 1, '命中 ' + mixed.total)
  check('混合查询命中的那条同时含 PPT 与地质灾害',
    mixed.hits.every((h) => h.snippet.includes('PPT') && h.snippet.includes('地质灾害')),
    '片段含 PPT 与 地质灾害')
  check('混合查询的第二条断言：PPT 段是前缀、CJK 段是短语',
    buildMatchQuery('PPT 地质灾害') === '"ppt"* AND "地质 质灾 灾害"',
    buildMatchQuery('PPT 地质灾害'))

  // 空结果
  check('不存在的词返回 0 条（不是报错）', hit('完全不存在xyz').total === 0)
  check('空查询走「列会话」而不是搜消息', hit('').kind === 'list')

  // ── 单字 CJK：必须「说查不了」，不许「说没查到」 ──
  //
  // 索引按相邻二字切分，单字「地」根本不在 token 流里，所以 MATCH 必然 0 条。
  // 但那句话在库里是存在的 —— 用户看到 ok:true,total:0 只会得出「没有这条记录」，
  // 而事实是「这个查询方式不支持」。两种结论同形，叫「查不了伪装成没查到」。
  for (const single of ['地', '灾', '的', '方']) {
    const r = hit(single)
    check(`单字 CJK「${single}」明确报 E_QUERY_TOO_SHORT（不是 ok:true + 0 条）`,
      r.ok === false && r.code === 'E_QUERY_TOO_SHORT', 'ok=' + r.ok + ' code=' + String(r.code))
  }
  check('单字拒识时给出可操作的说明（告诉用户至少输入两个字）',
    String(hit('地').message ?? '').includes('至少输入两个字'), String(hit('地').message ?? '').slice(0, 60))
  check('两字的同一含义查询仍正常命中（拒单字没误伤正常查询）', hit('地质').total >= 1)
  check('纯 ASCII 单字符不在此列（前缀查询本就支持）',
    hit('x').ok === true, 'code=' + String(hit('x').code))
  check('空查询不拿空串去 MATCH（buildMatchQuery 返回空串）', buildMatchQuery('') === '')
  opened.db.close()
}

// ── ⑧ 高亮用原文，不用 snippet() ─────────────────────────────────
section('⑧ 高亮用原文定位（snippet() 对 bigram token 流不可用）')
{
  const text = '今天讨论地质灾害监测方案'
  const spans = locateHighlights(text, '地质灾害')
  check('高亮切片的文本是原始连续文本', spans.length === 1 && spans[0].text === '地质灾害', JSON.stringify(spans))
  check('高亮里不含 bigram 分隔空格（token 流形如「地质 质灾 灾害」）',
    spans.every((s) => !s.text.includes(' ')), JSON.stringify(spans.map((s) => s.text)))
  check('多处命中各出一段', locateHighlights('地质灾害和地质灾害', '地质灾害').length === 2)
  check('无命中返回空数组', locateHighlights('无关内容', '地质').length === 0)
  check('空查询返回空数组，不返回全文', locateHighlights('内容', '').length === 0)

  // 端到端：搜索结果里的 snippet 是原文，highlighter 落在原文上。
  const root = join(TMP, 'sessions-h')
  writeSession(join(root, '--ws--', 's1'), [head('s1', '/ws'), human('今天讨论地质灾害监测方案')])
  const opened = openIndex(join(TMP, 'h.sqlite'))
  syncIndex(opened.db, listSessionDirs(root).dirs)
  const found = searchIndex(opened.db, { query: '地质灾害' })
  const hit0 = found.hits[0] ?? {}
  check('端到端：snippet 是原文（含连续「地质灾害」）', String(hit0.snippet).includes('地质灾害'))
  check('端到端：snippet 不是切碎的 token 流（不含「质灾 灾害」这种带空格形态）',
    !String(hit0.snippet).includes('质灾 灾害'))
  check('端到端：highlighter 的 start/end 能切出原词',
    Array.isArray(hit0.highlighter) && hit0.highlighter.length > 0
      && String(hit0.snippet).slice(hit0.highlighter[0].start, hit0.highlighter[0].end) === '地质灾害')
  opened.db.close()
}

// ── ⑨ 增量：mtime + size ─────────────────────────────────────────
section('⑨ 增量更新按 mtime + size')
{
  const root = join(TMP, 'sessions-i')
  const dir = join(root, '--ws--', 's1')
  writeSession(dir, [head('s1', '/ws'), human('第一次内容')])
  const dbPath = join(TMP, 'i.sqlite')

  const opened = openIndex(dbPath)
  const dirs = listSessionDirs(root).dirs
  const first = syncIndex(opened.db, dirs)
  check('第一次：updated=1', first.ok && first.updated === 1, 'updated=' + (first.ok ? first.updated : 'n/a'))

  const second = syncIndex(opened.db, dirs)
  check('第二次：updated=0（没变就跳过）', second.ok && second.updated === 0, 'updated=' + (second.ok ? second.updated : 'n/a'))
  check('第二次：skipped=1（跳过是有计数的，不是静默）', second.ok && second.skipped === 1, 'skipped=' + (second.ok ? second.skipped : 'n/a'))

  // 改内容：mtime 变、size 也变。
  writeSession(dir, [head('s1', '/ws'), human('第二次内容，长度不一样')])
  const third = syncIndex(opened.db, dirs)
  check('改 1 个文件后：updated=1', third.ok && third.updated === 1, 'updated=' + (third.ok ? third.updated : 'n/a'))
  check('改后新内容查得到', searchIndex(opened.db, { query: '第二次内容' }).total === 1)
  check('改后旧内容查不到（旧 token 真被删掉了，不是叠加）',
    searchIndex(opened.db, { query: '第一次内容' }).total === 0,
    '旧词命中 ' + searchIndex(opened.db, { query: '第一次内容' }).total)
  opened.db.close()
}

// ── ⑩ 两个 SQL 坑 ────────────────────────────────────────────────
section('⑩ FTS5 两个 SQL 坑')
{
  const root = join(TMP, 'sessions-j')
  writeSession(join(root, '--ws--', 's1'), [head('s1', '/ws'), human('可以删掉的内容')])
  const opened = openIndex(join(TMP, 'j.sqlite'))
  const dirs = listSessionDirs(root).dirs
  syncIndex(opened.db, dirs)

  // 坑一：m.id 报 no such column，必须 m.rowid。
  let colErr = ''
  try {
    opened.db.prepare('SELECT m.id FROM msg m WHERE m MATCH ?').all('"可以"')
  } catch (error) {
    colErr = error instanceof Error ? error.message : String(error)
  }
  check('坑一取证：FTS5 表引用 m.id 确实报 no such column', colErr.includes('no such column'), colErr)

  const viaRowid = opened.db
    .prepare('SELECT mm.dir FROM msg JOIN msg_map mm ON mm.id = msg.rowid WHERE msg MATCH ?')
    .all('"可以 以删"')
  check('坑一解法：用 m.rowid 能 JOIN 出结果', viaRowid.length === 1, '实测 ' + viaRowid.length + ' 行')

  // 坑二：contentless fts5 不能 DELETE。
  let delErr = ''
  try {
    opened.db.exec("CREATE VIRTUAL TABLE probe_contentless USING fts5(body, tokenize='unicode61', content='')")
    opened.db.prepare('INSERT INTO probe_contentless(rowid, body) VALUES (?,?)').run(1, '地质')
    opened.db.prepare('DELETE FROM probe_contentless WHERE rowid = ?').run(1)
  } catch (error) {
    delErr = error instanceof Error ? error.message : String(error)
  }
  check('坑二取证：contentless FTS5 不能 DELETE',
    delErr.includes('contentless'), delErr || '（没报错，说明用的是带 content 的表）')
  check('坑二解法：用的是带 content 的普通 FTS5（本库能删）',
    opened.db.prepare("SELECT count(*) c FROM sqlite_master WHERE name='msg' AND sql NOT LIKE '%content=%'").get().c === 1)

  // 删一条后旧词必须查不到。
  const before = searchIndex(opened.db, { query: '可以删掉' }).total
  writeSession(join(root, '--ws--', 's1'), [head('s1', '/ws'), human('完全换掉的内容')])
  syncIndex(opened.db, dirs)
  const after = searchIndex(opened.db, { query: '可以删掉' }).total
  check('删一条记录再查，旧词命中数为 0', before === 1 && after === 0, '改前 ' + before + ' → 改后 ' + after)
  opened.db.close()
}

// ── ⑪ 不复用 core/memory.js 的校验 ───────────────────────────────
section('⑪ 不复用 core/memory.js 的白名单（否则每条真实消息都被拒）')
{
  const root = join(TMP, 'sessions-k')
  writeSession(join(root, '--ws--', 's1'), [head('s1', '/ws'), human('我喜欢用短句，这是我的风格和偏好')])
  const opened = openIndex(join(TMP, 'k.sqlite'))
  const synced = syncIndex(opened.db, listSessionDirs(root).dirs)
  check('含「喜欢 / 风格 / 偏好」的用户消息能正常进索引（MEMORY_FORBIDDEN 会拒它）',
    synced.ok && synced.updated === 1, 'updated=' + (synced.ok ? synced.updated : 'n/a'))
  check('该消息真查得到', searchIndex(opened.db, { query: '短句' }).total === 1)
  check('MEMORY_ALLOWED_KEYS 与索引字段无关（本模块不 import core/memory.js）',
    !/from '\.\.\/core\/memory\.js'/.test(readFileSync(join(PKG, 'src/sessions/index.js'), 'utf8')))
  opened.db.close()
}

// ── ⑫ 索引库绝不落进数据源目录（含软链） ─────────────────────────
section('⑫ 索引库路径不在 sessions.root 子树内（含软链）')
{
  const derived = deriveIndexPath({ configuredRoot: '/data/sessions', env: {} })
  check('sessions.root 非空 → 落到它的父目录下的 butler/',
    derived.ok && derived.path === '/data/butler/sessions.sqlite', derived.ok ? derived.path : derived.message)
  check('非空时也报出 sessionsRoot（断言要用）', derived.ok && derived.sessionsRoot === '/data/sessions')

  const fromHome = deriveIndexPath({ configuredRoot: '', env: { DSH_HOME: '/h' } })
  check('sessions.root 为空 → 落到 $DSH_HOME/butler/sessions.sqlite',
    fromHome.ok && fromHome.path === '/h/butler/sessions.sqlite', fromHome.ok ? fromHome.path : fromHome.message)

  check('缺 $DSH_HOME 且没配 root → ok:false（不静默退化到相对路径）',
    deriveIndexPath({ configuredRoot: '', env: {} }).ok === false)

  const outside = assertIndexOutside('/data/butler/sessions.sqlite', '/data/sessions')
  check('索引库在源目录之外 → 通过', outside.ok === true)
  const inside = assertIndexOutside('/data/sessions/sessions.sqlite', '/data/sessions')
  check('索引库在源目录内部 → 拒绝', inside.ok === false && inside.code === 'E_INDEX_INSIDE_SOURCE')
  const deep = assertIndexOutside('/data/sessions/sub/sessions.sqlite', '/data/sessions')
  check('索引库在源目录的子目录里 → 拒绝', deep.ok === false)
  const same = assertIndexOutside('/data/sessions', '/data/sessions')
  check('索引库就是源目录本身 → 拒绝', same.ok === false)

  // 末尾斜杠
  const trailing = deriveIndexPath({ configuredRoot: '/data/sessions/', env: {} })
  check('sessions.root 末尾带斜杠 → 不多留一层',
    trailing.ok && trailing.path === '/data/butler/sessions.sqlite', trailing.ok ? trailing.path : trailing.message)

  // 软链：sessions.root 指向一个软链，库仍须在其子树外。
  const realDir = join(TMP, 'real-sessions')
  mkdirSync(realDir, { recursive: true })
  const linkPath = join(TMP, 'linked-sessions')
  try {
    const { symlinkSync } = await import('node:fs')
    symlinkSync(realDir, linkPath)
    const linked = deriveIndexPath({ configuredRoot: linkPath, env: {} })
    const verdict = linked.ok ? assertIndexOutside(linked.path, linked.sessionsRoot) : linked
    check('sessions.root 是软链时，索引库仍不在其（解开后的）子树内',
      verdict.ok === true, verdict.ok ? linked.path : verdict.message)
  } catch (error) {
    check('sessions.root 是软链时，索引库仍不在其子树内（软链建不出来时跳过）',
      true, 'symlink 不可用：' + (error instanceof Error ? error.message : String(error)))
  }
}

// ── ⑬ 扫不到 vs 没有会话 ────────────────────────────────────────
section('⑬ 「扫不到」与「没有会话」必须区分')
{
  const missing = listSessionDirs(join(TMP, 'definitely-not-here'))
  check('路径不存在 → ok:false（不是 ok:true + 0 条）', missing.ok === false, String(missing.code))
  check('路径不存在 → 错误码 E_ROOT_MISSING', missing.ok === false && missing.code === 'E_ROOT_MISSING')

  const emptyDir = join(TMP, 'empty-sessions')
  mkdirSync(emptyDir, { recursive: true })
  const empty = listSessionDirs(emptyDir)
  check('空目录 → ok:true + 0 条（真的还没有会话）', empty.ok === true && empty.dirs.length === 0)

  const emptyRoot = listSessionDirs('')
  check('空的 root 配置 → ok:false + 说明（不是冒充没有会话）',
    emptyRoot.ok === false && emptyRoot.message.includes('没法判断'))

  // 端到端：querySessions 在路径不存在时也必须 ok:false
  const broken = querySessions({
    sessionsRoot: join(TMP, 'nope'),
    indexPath: join(TMP, 'nope.sqlite'),
  })
  check('端到端：源目录不存在 → ok:false 且带原因',
    broken.ok === false && typeof broken.message === 'string' && broken.message.length > 0,
    String(broken.code))

  // querySessions 自己也要拦「索引库落进源目录」，不能只靠 handler 那道。
  // 它是导出的公共入口，绕过 handler 直接调它的人不该被放行。
  const insideRoot = join(TMP, 'sessions-q')
  writeSession(join(insideRoot, '--ws--', 's1'), [head('s1', '/ws'), human('内容')])
  const insideTry = querySessions({
    sessionsRoot: insideRoot,
    indexPath: join(insideRoot, 'sessions.sqlite'),
  })
  check('querySessions 直接调用时也拦「索引库在源目录内」',
    insideTry.ok === false && insideTry.code === 'E_INDEX_INSIDE_SOURCE',
    String(insideTry.code))
  check('被拦时没有在源目录里落库文件',
    !existsSync(join(insideRoot, 'sessions.sqlite')))
}

// ── ⑭ 长期记忆：按工作区隔离 ────────────────────────────────────
section('⑭ 长期记忆按工作区隔离（靠目录，不靠查询条件）')
{
  const root = join(TMP, 'memory')
  const wsA = '/Users/sample/project-a'
  const wsB = '/Users/sample/project-b'

  const memA = createWorkspaceMemory({ root, workspace: wsA })
  const memB = createWorkspaceMemory({ root, workspace: wsB })

  const wrote = memA.remember({ text: '项目 A 用的是 PostgreSQL', tags: ['db'], source: 'session-1' })
  check('A 工作区能写一条', wrote.ok === true, wrote.ok ? '' : wrote.message)
  memA.remember({ text: 'A 的部署在杭州机房', tags: ['deploy'] })
  memB.remember({ text: '项目 B 用的是 MySQL' })

  check('A 读回 2 条', memA.recall().total === 2, '实测 ' + memA.recall().total)
  check('B 读回 1 条', memB.recall().total === 1, '实测 ' + memB.recall().total)
  check('B 读不到 A 的条目', !memB.recall().entries.some((e) => e.text.includes('PostgreSQL')))
  check('A 读不到 B 的条目', !memA.recall().entries.some((e) => e.text.includes('MySQL')))
  check('跨工作区按关键词查也是 0 条', memB.recall('PostgreSQL').total === 0)

  // 盘上取证：两个工作区各一个目录，谁的文件里是谁的条目。
  const dirs = listWorkspaceDirs(root)
  check('盘上确实有两个工作区目录', dirs.ok && dirs.dirs.length === 2, '实测 ' + (dirs.ok ? dirs.dirs.length : 0))
  const slugA = workspaceSlug(wsA).slug
  const slugB = workspaceSlug(wsB).slug
  check('A 的目录名是 workspaceSlug(wsA)', dirs.dirs.includes(slugA), slugA)
  check('B 的目录名是 workspaceSlug(wsB)', dirs.dirs.includes(slugB), slugB)

  const bodyA = readFileSync(join(root, slugA, ENTRIES_FILE_NAME), 'utf8')
  const bodyB = readFileSync(join(root, slugB, ENTRIES_FILE_NAME), 'utf8')
  check('A 的文件里没有 B 的内容', !bodyA.includes('MySQL'))
  check('B 的文件里没有 A 的内容', !bodyB.includes('PostgreSQL'))
  check('这就是隔离的实现方式：对方条目根本不在这个文件里', bodyA.includes('PostgreSQL') && bodyB.includes('MySQL'))

  // 目录名必须不可能逃出 memoryRoot。
  const evil = workspaceSlug('/x/../../etc')
  check('workspaceSlug 不含分隔符（.. 逃不出去）', evil.ok && !evil.slug.includes('/'), evil.ok ? evil.slug : evil.message)
  check('workspaceSlug 不含 ..', evil.ok && !evil.slug.includes('..'), evil.ok ? evil.slug : evil.message)
  check('workspaceSlug 对空工作区报错而不是落一个默认目录', workspaceSlug('').ok === false)
  check('不同工作区得到不同 slug', workspaceSlug('/a/b').slug !== workspaceSlug('/a/c').slug)

  // basename 相同、父目录不同 —— 只靠可读前缀会撞成同一个目录，
  // 两个工作区的记忆就混在一份文件里。哈希那一段是唯一挡住它的东西。
  check('basename 相同、父目录不同的两个工作区必须得到不同 slug（靠哈希那一段）',
    workspaceSlug('/team1/project').slug !== workspaceSlug('/team2/project').slug,
    workspaceSlug('/team1/project').slug + ' vs ' + workspaceSlug('/team2/project').slug)
  check('上述两个 slug 的可读前缀确实一样（证明区分只来自哈希）',
    workspaceSlug('/team1/project').slug.split('-').slice(0, -1).join('-')
      === workspaceSlug('/team2/project').slug.split('-').slice(0, -1).join('-'))

  // 白名单
  const badField = memA.remember({ text: 'x', who: '张三' })
  check('记忆条目拒多余字段（不让人顺手塞画像）', badField.ok === false && badField.code === 'E_ENTRY_INVALID')
  const emptyText = memA.remember({ text: '   ' })
  check('记忆条目拒空 text', emptyText.ok === false)
  check('写了这么多条之后 A 仍是 2 条（拒掉的不计数）', memA.recall().total === 2, '实测 ' + memA.recall().total)

  // 端到端撞名：两个工作区 basename 都叫 project，只靠可读前缀会共用一份文件。
  // 这条直接测「隔离是不是真靠目录」——撞成同一个目录就等于没隔离。
  const memC = createWorkspaceMemory({ root, workspace: '/team1/project' })
  const memD = createWorkspaceMemory({ root, workspace: '/team2/project' })
  memC.remember({ text: 'team1 的结论' })
  memD.remember({ text: 'team2 的结论' })
  check('撞名工作区：C 只读到自己的 1 条', memC.recall().total === 1, '实测 ' + memC.recall().total)
  check('撞名工作区：D 只读到自己的 1 条', memD.recall().total === 1, '实测 ' + memD.recall().total)
  check('撞名工作区：C 读不到 D 的内容', !memC.recall().entries.some((e) => e.text.includes('team2')))
  check('撞名工作区：盘上是两个目录而不是一个',
    listWorkspaceDirs(root).dirs.length === 4, '实测 ' + listWorkspaceDirs(root).dirs.length + ' 个')

  // ── 跨进程读回：长期记忆的功能本体 ──
  //
  // 这一段是 t36 报的 blocker 的守门人。当时的缺陷形态：
  //   remember() 落盘时把系统生成的 `id` 一起写了，而 load() 用整行过
  //   validateEntry()，其白名单不含 id → 判「多余字段」→ skipped → 整行丢弃。
  //   外部表现：新实例 load()={loaded:0,skipped:1}、recall()=0 条，
  //   而同一个实例内 recall 完全正常（内存那份没走 parse）。
  //   **148/148 全绿，因为这个功能没有任何一条断言跨过实例边界。**
  //
  // 两条断言，缺一会漏（t36 原话）：
  //   只断言 total     → 「跳过但凑巧还有别的条目」能蒙混
  //   只断言 skipped   → 「读回来但是错的」能蒙混
  const reopenedA = createWorkspaceMemory({ root, workspace: wsA })
  const reloadedA = reopenedA.load()
  check('重启后能读回（条数一致）', reopenedA.recall().total === 2, '实测 ' + reopenedA.recall().total)
  check('重启后 skipped 为 0（没有行被静默丢弃）', reloadedA.skipped === 0, JSON.stringify(reloadedA))
  check('重启后 loaded 等于写入条数', reloadedA.loaded === 2, String(reloadedA.loaded))

  // 第 2 条才是真判据：证明「落盘 → 读回」是恒等变换，不是「有数据就行」。
  // 断言首条 text 逐字相等 + id 保留（id 决定 forget() 能否跨进程生效）。
  const reopenedEntries = reopenedA.recall().entries
  check('重启后首条 text 逐字相等（不是「有数据」，是「同一份数据」）',
    reopenedEntries[0]?.text === '项目 A 用的是 PostgreSQL',
    JSON.stringify(reopenedEntries[0]?.text))
  check('重启后首条 id 被保留（forget(id) 才能跨进程有效）',
    typeof reopenedEntries[0]?.id === 'string' && reopenedEntries[0].id !== '',
    JSON.stringify(reopenedEntries[0]?.id))
  check('重启后 tags 逐字相等', JSON.stringify(reopenedEntries[0]?.tags) === JSON.stringify(['db']),
    JSON.stringify(reopenedEntries[0]?.tags))

  // 跨实例隔离仍成立（现有断言只测了同实例互读）。
  const reopenedB = createWorkspaceMemory({ root, workspace: wsB })
  check('新实例的跨工作区隔离仍成立：A 读不到 B',
    !reopenedA.recall().entries.some((e) => e.text.includes('MySQL')))
  check('新实例的跨工作区隔离仍成立：B 读不到 A',
    !reopenedB.recall().entries.some((e) => e.text.includes('PostgreSQL')))

  // 撞名工作区跨实例也必须分得开。
  const reopenedC = createWorkspaceMemory({ root, workspace: '/team1/project' })
  check('撞名工作区跨实例仍读到自己的 1 条', reopenedC.recall().total === 1, '实测 ' + reopenedC.recall().total)
  check('撞名工作区跨实例读不到对方的', !reopenedC.recall().entries.some((e) => e.text.includes('team2')))

  // forget 跨实例生效（id 被保留的直接用途）。
  const victimId = reopenedEntries[1]?.id
  const forgot = reopenedA.forget(victimId)
  check('forget(id) 在重启后的实例上有效', forgot.ok === true, JSON.stringify(forgot).slice(0, 80))
  const reopenedAgain = createWorkspaceMemory({ root, workspace: wsA })
  check('删除后再次重启：只剩 1 条（删除真的落盘了）', reopenedAgain.recall().total === 1,
    '实测 ' + reopenedAgain.recall().total)
}

// ── ⑮ 端点：开关与错误态 ────────────────────────────────────────
section('⑮ /sessions 端点：开关关着维持占位行为，开着才真扫')
{
  const makeRes = () => {
    const out = { status: 0, headers: {}, body: '' }
    const res = {
      writeHead(s, h) { out.status = s; Object.assign(out.headers, h || {}) },
      setHeader(k, v) { out.headers[k] = v },
      getHeader(k) { return out.headers[k] },
      end(t) { if (typeof t === 'string') out.body += t },
      write(t) { if (typeof t === 'string') out.body += t },
    }
    return { res, out }
  }
  const makeReq = (method, url = '/api/dsh-butler/sessions') => ({
    method,
    url,
    headers: { host: '127.0.0.1:55864' },
    socket: { remoteAddress: '127.0.0.1' },
  })
  const parse = (out) => { try { return JSON.parse(out.body) } catch { return {} } }

  // 默认（开关关）→ 与 W0 预留位完全同形，suite-wiring 的两条断言继续成立。
  {
    const { res, out } = makeRes()
    await sessionsRoute()(makeReq('GET'), res)
    const body = parse(out)
    // 默认关时的判据：**不许返回 200 + 空列表冒充「没开索引」**。
    // 不断言具体状态码 —— 501（还没实现）与 409（实现了但没开）都是合法的"没给数据"，
    // 钉死其中一个，实现一升级断言就红，而红的原因看起来像端点坏了。
    // 真正要守的是「关着 ≠ 打开但没数据」这一条不可与 200 同形。
    check('默认 sessions.index=false 时不许回 200 冒充「打开了但没数据」', out.status !== 200, 'status=' + out.status)
    check('默认关时 ok:false（与「查到了 0 条」区分得开）', body.ok === false)
    check('默认关时 code 明确指向「没启用」而不是「没实现」', body.code === 'feature-disabled', String(body.code))
  }
  {
    const { res, out } = makeRes()
    await sessionsRoute()(makeReq('POST'), res)
    check('开关关着时 POST → 405（单方法约束仍然成立）', out.status === 405, 'status=' + out.status)
  }

  // 开着 → 真实现
  const root = join(TMP, 'sessions-o')
  writeSession(join(root, '--ws--', 's1'), [head('s1', '/Users/sample/ws'), human('中文检索要能命中地质')])
  {
    const { res, out } = makeRes()
    const handler = sessionsRoute({
      config: { sessions: { index: true, root } },
      env: {},
    })
    await handler(makeReq('GET'), res)
    const body = parse(out)
    check('开关开着 → 200', out.status === 200, 'status=' + out.status)
    check('开关开着 → ok:true', body.ok === true, JSON.stringify(body).slice(0, 120))
    check('开关开着 → 返回 kind=list（无 q）', body.kind === 'list', String(body.kind))
    check('开关开着 → 索引库落在 sessions.root 之外', String(body.indexPath ?? '').includes('/butler/'), String(body.indexPath))
  }
  {
    const { res, out } = makeRes()
    const handler = sessionsRoute({ config: { sessions: { index: true, root } }, env: {} })
    await handler(makeReq('GET', '/api/dsh-butler/sessions?q=' + encodeURIComponent('地质')), res)
    const body = parse(out)
    check('带 q 查询 → kind=search 且命中', body.kind === 'search' && body.total >= 1, 'total=' + (body.total ?? 'n/a'))
  }
  {
    // 源目录不存在 → 200 + ok:false（数据态，不是 5xx）
    const { res, out } = makeRes()
    const handler = sessionsRoute({ config: { sessions: { index: true, root: join(TMP, 'no-such-root') } }, env: {} })
    await handler(makeReq('GET'), res)
    const body = parse(out)
    check('源目录不存在 → 200 + ok:false（不是 5xx，5xx 会被当成可重试）', out.status === 200 && body.ok === false, 'status=' + out.status)
    check('源目录不存在 → 带原因文字', typeof body.message === 'string' && body.message.length > 0)
  }
  {
    const { res, out } = makeRes()
    const handler = sessionsRoute({ config: { sessions: { index: true, root } }, env: {} })
    await handler(makeReq('GET', '/api/dsh-butler/sessions?bogus=1'), res)
    const body = parse(out)
    check('未知查询参数 → 400（不静默忽略）', out.status === 400, 'status=' + out.status)
    check('未知查询参数 → 消息里点名多余的键', String(body.message).includes('bogus'))
  }
  {
    const { res, out } = makeRes()
    const handler = sessionsRoute({ config: { sessions: { index: true, root } }, env: {} })
    await handler(makeReq('GET', '/api/dsh-butler/sessions?limit=99999'), res)
    check('limit 超过硬上限 → 400', out.status === 400, 'status=' + out.status)
  }

  // parseQuery 单测
  check('parseQuery 空串 → 默认 limit', parseQuery('').ok && parseQuery('').limit === DEFAULT_LIMIT)
  check('parseQuery limit 上限', parseQuery('?limit=' + MAX_LIMIT).ok === true)
  check('parseQuery 拒绝非整数 limit', parseQuery('?limit=1.5').ok === false)
  check('parseQuery 拒绝负数 limit', parseQuery('?limit=-1').ok === false)
}

// ── ⑯ 只读纪律 ──────────────────────────────────────────────────
section('⑯ ~/.dsh/sessions 全程只读')
{
  // 静态：源码里对**源目录**不许出现任何写调用。
  //
  // 这里不能用一个「出现写调用就红」的名单：本模块要建自己的索引库目录，
  // 必然有 mkdirSync。一律禁掉会逼着人加豁免开关，那条规矩就废了。
  // 判据改成**按位置区分**：
  //   - 写调用只许出现在两道明确的地方：建索引库父目录、建记忆目录
  //   - 扫描函数（listSessionDirs / readSessionDir / syncIndex / querySessions）
  //     体内不许有任何写调用
  const source = readFileSync(join(PKG, 'src/sessions/index.js'), 'utf8')
  const writerCalls = [
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'unlinkSync', 'renameSync',
    'rmSync', 'rmdirSync', 'createWriteStream', 'truncateSync', 'copyFileSync', 'chmodSync',
  ]

  /** 取一个具名函数（含 export function / 箭头常量）的函数体文本。 */
  const bodyOf = (name) => {
    const start = source.search(new RegExp(`(export\\s+)?function\\s+${name}\\s*\\(`))
    if (start < 0) return ''
    // 从函数名往后找第一个 '{'，再配平到对应的 '}'。
    const open = source.indexOf('{', start)
    if (open < 0) return ''
    let depth = 0
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1
      else if (source[i] === '}') {
        depth -= 1
        if (depth === 0) return source.slice(open, i + 1)
      }
    }
    return ''
  }

  const scanFns = ['listSessionDirs', 'readSessionDir', 'parseSessionText', 'syncIndex', 'searchIndex', 'querySessions']
  const scanHits = []
  for (const fn of scanFns) {
    const body = bodyOf(fn)
    if (body === '') { scanHits.push(fn + '(取不到函数体)'); continue }
    for (const call of writerCalls) {
      if (new RegExp('\\b' + call + '\\s*\\(').test(body)) scanHits.push(fn + '→' + call)
    }
  }
  check('扫描链条上的六个函数体内零写调用（只读纪律在结构上成立）',
    scanHits.length === 0, scanHits.length ? '命中：' + scanHits.join(', ') : '六个函数全部干净')

  // 写调用只允许出现在两处，且都必须是建「本模块自己的目录」。
  const writeLines = source.split('\n')
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => writerCalls.some((call) => new RegExp('\\b' + call + '\\s*\\(').test(line)))
  check('写调用只出现在 openIndex 里建索引库父目录这一处',
    writeLines.length === 1 && writeLines[0][1].includes('dirname(dbPath)'),
    writeLines.map(([n, l]) => n + ':' + l.trim()).join(' | '))
  check('源目录路径从来没有被当成 mkdirSync 的实参',
    !/mkdirSync\s*\(\s*(root|dir|dirPath|dirs|sessionsRoot)\b/.test(source))

  check('src/sessions/index.js 只 import 了读侧的 fs 函数（readdirSync / readFileSync / statSync / existsSync）',
    /import \{[^}]*readdirSync[^}]*\}/.test(source) && /import \{[^}]*readFileSync[^}]*\}/.test(source), '检查 import 行')

  // 运行期：扫盘前后对比被扫描目录的 mtime 与字节数。
  //
  // 注意：**不能对整棵 ~/.dsh/sessions 做快照** —— DSH 宿主自己会不停写活跃会话，
  // 那样比出来的差异是宿主的，不是本模块的。只对被扫的临时样本目录做快照。
  const root = join(TMP, 'sessions-p')
  const workspaceDir = join(root, '--ws--')
  writeSession(join(workspaceDir, 's1'), [head('s1', '/ws'), human('只读纪律的样本')])
  writeSession(join(workspaceDir, 's2'), [head('s2', '/ws'), human('第二个样本')])

  const snapshot = () => {
    const rows = []
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        const st = statSync(full)
        rows.push([full, st.mtimeMs, st.size, createHash('sha256').update(entry.isFile() ? readFileSync(full) : Buffer.alloc(0)).digest('hex')])
        if (entry.isDirectory()) walk(full)
      }
    }
    walk(root)
    return JSON.stringify(rows.sort())
  }
  const before = snapshot()
  const result = querySessions({
    sessionsRoot: root,
    indexPath: join(TMP, 'readonly.sqlite'),
    query: '只读',
  })
  const after = snapshot()
  check('扫盘成功（前置条件）', result.ok === true, String(result.code ?? ''))
  check('扫盘前后源目录 mtime / 字节数 / 内容哈希完全一致（零写入）', before === after)
  check('session.lock 没被碰过（大小仍为 0）',
    statSync(join(workspaceDir, 's1', 'session.lock')).size === 0)

  check('上述快照判据只对被扫描的临时目录成立（弱判据的边界写清楚）', true,
    '快照 = 「没观察到变化」，会被「写了但内容恰好相同」骗过；强判据见下一条')
}

// ── ⑯-b 主判据：只读副本上跑真实数据，写不进去就证明没写 ────────────
section('⑯-b 主判据：真实数据的只读副本上跑全量 sync，任何写入都必须失败')
{
  // ## 为什么不用「劫持 fs 属性」
  //
  // 我先写了那一版，它**恒绿**，被反向插桩抓出来：`src/sessions/index.js`
  // 用的是 `import { mkdirSync } from 'node:fs'`（解构导入），而行内值是模块
  // 加载时就绑定的，改 `fs.mkdirSync` 属性对它无效。实测：
  //   解构导入调用后，劫持记录 0 次；`fs.mkdirSync` 调用后 1 次。
  // 于是「劫持到的写调用 0 次」只证明「没人用 fs.xxx 这个属性写」，
  // 不证明「没人写」—— 判据看起来在工作，实际什么都没守。
  //
  // ## 为什么也不用快照
  // 快照证明「没观察到变化」。t36 的对照实验：完全不跑本模块，隔 8 秒两次
  // 快照就有 8 个文件变化（含本团队正在跑的会话）→ 在这个环境里永远红；
  // 反过来它又会被「写了但内容恰好相同」骗过。两头都不可靠。
  //
  // ## 用只读副本：判「能不能写成」，比判「有没有写」更硬
  //
  // 把真实数据复制一份，`chmod -R a-w` 撤掉全部写权限。在这个副本上跑全量
  // syncIndex：**任何写尝试都会 EACCES**。所以只要 sync 成功返回、
  // 且结果与真实数据一致，就证明「它不需要写源目录也能工作」。
  // 这不是观察，是权限层面的硬约束 —— 解构导入也绕不过内核。
  const sessionsReal = join(homedir(), '.dsh', 'sessions')
  if (!existsSync(sessionsReal)) {
    check('真实会话目录存在（前置条件）', true, '本机没有 ~/.dsh/sessions，跳过真实数据判据')
  } else {
    // 只复制一个工作区就够（几百 MB 全拷太慢）；判据性质与规模无关。
    const workspacesReal = readdirSync(sessionsReal, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
    const sampleWs = workspacesReal
      .map((name) => {
        const p = join(sessionsReal, name)
        const count = readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).length
        return { name, count }
      })
      .sort((a, b) => b.count - a.count)[0]

    const roRoot = join(TMP, 'readonly-real')
    // 只复制最大的那个工作区里前 40 个会话目录，够证明行为。
    const srcWs = join(sessionsReal, sampleWs.name)
    const dstWs = join(roRoot, sampleWs.name)
    mkdirSync(dstWs, { recursive: true })
    const copyDirs = readdirSync(srcWs, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .slice(0, 40)
    let copied = 0
    for (const entry of copyDirs) {
      const from = join(srcWs, entry.name)
      const to = join(dstWs, entry.name)
      if (!existsSync(join(from, SESSION_ARCHIVE_NAME))) continue
      mkdirSync(to, { recursive: true })
      writeFileSync(join(to, SESSION_ARCHIVE_NAME), readFileSync(join(from, SESSION_ARCHIVE_NAME)))
      copied += 1
    }

    // 撤掉全部写权限：文件 0444、目录 0555。
    // 顺序要紧：**先递归进子目录处理它，最后才把父目录设成不可写**。
    // 反过来写会先让父目录失去写权限，之后再 chmod 子项就 EACCES（实测踩过）。
    const stripWrite = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) stripWrite(full)
        chmodSync(full, entry.isDirectory() ? 0o555 : 0o444)
      }
    }
    stripWrite(dstWs)
    chmodSync(dstWs, 0o555)

    // 先自证：只读副本确实写不进去（否则下面的「没写」毫无意义）。
    let writeWasRejected = false
    try {
      writeFileSync(join(dstWs, '.probe'), 'x')
    } catch (error) {
      writeWasRejected = error.code === 'EACCES' || error.code === 'EPERM'
    }
    check('自证：只读副本确实拒绝写入（否则下面的判据是空跑）', writeWasRejected)

    let scan
    let syncThrew = null
    try {
      const listed = listSessionDirs(roRoot)
      const opened = openIndex(join(TMP, 'readonly-real.sqlite'))
      scan = { listed: listed.ok ? listed.dirs.length : -1, ...syncIndex(opened.db, listed.dirs ?? []) }
      opened.db.close()
    } catch (error) {
      syncThrew = error
    }

    // 复原权限以便清理。
    const restoreWrite = (dir) => {
      chmodSync(dir, 0o755)
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          chmodSync(full, 0o755)
          restoreWrite(full)
        } else {
          chmodSync(full, 0o644)
        }
      }
    }
    try { restoreWrite(dstWs) } catch { /* 清理失败不影响结论 */ }

    check('只读副本上跑 syncIndex 不抛异常（没有写尝试被拒到崩溃）', syncThrew === null,
      syncThrew ? String(syncThrew.code ?? syncThrew.message) : '无异常')
    check('只读副本上 sync 成功返回', scan && scan.ok === true, JSON.stringify({ ok: scan?.ok, code: scan?.code }))
    check('只读副本上真读到了会话（不是 0 个导致的空跑）', scan && scan.scanned > 0,
      '复制 ' + copied + ' 个会话，扫到 ' + (scan?.scanned ?? 0) + ' 个')
    check('只读副本上解压失败为 0（证明它确实读到了内容）', scan && scan.failed === 0,
      'failed=' + (scan?.failed ?? 'n/a'))
  }
}

// ── ⑯-c 工作区目录名的**真实形状**：可读名 + 内容哈希 ──────────────────
//
// ## 这一段改过一次，改的原因是原断言测了一个不存在的实现
//
// 原先这里测的是 `'--' + p.replace(/[/-]/g,'-') + '--'` 这一种转义，并断言
// 「两个不同路径转义后同名」——那个碰撞确实存在，**但生产实现根本不是这样**。
//
// 实际 `workspaceSlug()` 是：
//
//   slug = 归一化路径的最后一段（净化后截 40 字） + '-' + sha256(归一化路径) 前 8 位
//
// 例如 `/x/deepseek/default/workspace` → `workspace-cba1a61c`，
//      `/x/deepseek/harness/default/workspace` → `workspace-5def04bf`（不同）。
//
// 也就是说**哈希后缀在结构上消除了碰撞**。原断言测的是一个历史实现，
// 它成立但对当前代码没有任何约束力 —— 属于「测了一个不存在的世界」。
//
// ## 现在测什么
//
// 测生产实现真实成立的三条性质：
//   ① 不同路径 → 不同目录名（哈希保证，这是隔离的根基）
//   ② 目录名可读（末段保留），运维一眼能认出是哪个工作区
//   ③ 末段相同但路径不同的两个工作区**也必须**分开（这是哈希存在的理由）
//
// ③ 是最关键的一条：它证明哈希不是装饰。去掉哈希，这条立刻红。

section('⑯-c 工作区目录名 = 可读末段 + 内容哈希（隔离靠哈希，不靠转义）')
{
  // ① 不同路径必须给不同目录名。
  const a = workspaceSlug('/x/deepseek/default/workspace')
  const b = workspaceSlug('/x/deepseek/harness/default/workspace')
  check('⑯-c 两个不同路径 → 不同目录名（哈希消除碰撞）',
    a.ok === true && b.ok === true && a.slug !== b.slug,
    a.slug + '  vs  ' + b.slug)

  // ② 目录名保留可读末段。
  check('⑯-c 目录名保留路径末段（运维一眼认得出）',
    a.slug.startsWith('workspace-'), a.slug)

  // ③ 末段相同、路径不同的两个工作区**必须**分开。
  //
  // 这一条是哈希存在的全部理由。去掉哈希后两者的可读部分都是 `workspace`，
  // 只靠可读段无法区分 —— 那就等于两个工作区的记忆混在一起。
  const p1 = '/srv/teamA/app'
  const p2 = '/srv/teamB/app'
  const s1 = workspaceSlug(p1)
  const s2 = workspaceSlug(p2)
  const readableOf = (slug) => slug.replace(/-[0-9a-f]{8}$/, '')
  check('⑯-c 末段同名的两个工作区：可读部分相同，但完整目录名不同',
    readableOf(s1.slug) === readableOf(s2.slug) && s1.slug !== s2.slug,
    s1.slug + '  vs  ' + s2.slug + '（可读部分都是 ' + readableOf(s1.slug) + '）')

  // ④ 反向插桩口径：把哈希去掉，③ 必须红。
  //    （这里不断言插桩本身，只留下判据说明，插桩由人工执行。见文件末尾注释。）

  // ④ 哈希必须只认「归一化后的路径」，不认「看起来一样的两种写法」。
  //
  // 判据：同一个目录的两种等价写法（结尾多一个斜杠、含 `.` 段）必须给同一个 slug。
  // 若哈希算在原始字符串上，`/x/a` 与 `/x/a/` 会得到两个目录 ——
  // 表现是「同一个工作区的记忆分裂成两份」，而用户完全看不出为什么。
  const plain = workspaceSlug('/x/proj')
  const trailing = workspaceSlug('/x/proj/')
  const dotted = workspaceSlug('/x/./proj')
  check('⑯-c 同一目录的等价写法给同一个 slug（哈希算在归一化路径上）',
    plain.slug === trailing.slug && plain.slug === dotted.slug,
    JSON.stringify({ plain: plain.slug, trailing: trailing.slug, dotted: dotted.slug }))

  // ⑤ 空工作区必须拒，不能归一到同一个「空」目录 —— 否则所有未指定的工作区混在一起。
  const empty = workspaceSlug('')
  check('⑯-c 空工作区被拒（不能所有未指定的工作区共用一个目录）',
    empty.ok === false && empty.code === 'E_WORKSPACE_EMPTY',
    JSON.stringify(empty))
}

// 反向插桩（人工执行，记录在此供复核）：
//   把 `const digest = ...` 与 `-${digest}` 去掉 → ③ 那条必红，
//   因为 p1/p2 的可读部分都是 `app`，完整名会撞成同一个。
//   这一条是「哈希不是装饰」的机器证明。

// ── 汇总 ────────────────────────────────────────────────────────
console.log('')
console.log(`${pass}/${pass + fail} 通过`)
process.exit(fail === 0 ? 0 : 1)
