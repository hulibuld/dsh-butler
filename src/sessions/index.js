/**
 * 跨会话索引 —— `GET /sessions` 的取数层。
 *
 * ## 它和 src/core/memory.js 不是一回事
 *
 * `src/core/memory.js` 是**单任务内**的短记忆：按 taskKind 存 must_hold / not_doing
 * 两条，20 条 / 单条 80 字 / 整份 8KB 三道上限，`MEMORY_FORBIDDEN` 命中即拒
 * （连「喜欢」「习惯」「风格」「偏好」都算往记忆里塞画像）。那套闸门是对的，别改它。
 *
 * 本模块是**跨会话**的检索索引：原文必须留着才能搜、才能给高亮，所以**不套**那套
 * 白名单。复用它的后果是每一条真实用户消息都被拒（实测一条含「我喜欢」的消息就会
 * 命中 forbidden）。两者唯一的共同点是都叫「记忆」。
 *
 * ## 为什么这里到处都在用实测数字
 *
 * 下面每个过滤条件都对应一次「做出来看着正常、其实全错」的假设。数字是当时在
 * 真实会话目录上数出来的，改任何一条过滤前先看它，否则会重犯同一个错：
 *
 *   - 539 个会话目录，337581 条记录，坏行 0
 *   - `user/message` 共 8295 条，其中 `data.source.kind === 'user'` 只有 1438 条
 *     （其余 6857 条是 time-context / dsh-mnemon / runtime-context / skill-catalog
 *     这类系统注入。**`data.role` 一律是 'user'**，拿它筛会把这 8295 条全当成真人说话）
 *   - 539 个会话里 `origin === 'subagent'` 有 368 个；这批会话的「任务书」也是
 *     以 `source.kind === 'user'` 写进来的，不剔掉的话人会看到一堆自己没说过的话
 *     冒充自己的历史
 *   - 目录名前缀有六种（裸 uuid 277 / session- 115 / mnemon-review-owner-v1- 43 /
 *     mnemon-review-v1- 44 / mnemon-run-v1- 44 / mnemon-task-v1- 4）。按 'session-'
 *     匹配只覆盖 115 个，漏 424 个 —— 索引能建、能查、全绿，但一大半会话不在里面
 *   - 工作区目录名**不可反转义**：'default-workspace' 本身含连字符，按 '-' 还原会
 *     多切一刀得到不存在的路径。真实工作区只认 session 头记录里的 `cwd`
 *   - `session/title` 的 source.kind 是 fallback 379 / provider 104 / user 105。
 *     fallback 是截取首条消息前 N 字，展示出来是「[dsh-mnemon:delegated write] Execute thi」
 *     这种半句，不能当标题
 *   - 压缩后总体积 566MB，解压后约 1.79GB 字符；纯解压 14ms/会话，全量重建 ~13s
 *
 * ## 中文检索为什么不用 unicode61 直接查
 *
 * 实测：unicode61 把一整句连续 CJK 当成**一个 token**（fts5vocab 里 term 就是
 * 「今天讨论地质灾害监测方案」整串），所以 '地质' / '地质灾害' 全部 MATCH 空。
 * trigram 只命中恰好 3 字。因此入库前自己做 bigram 切分，查询时按语种分段：
 *
 *   - 连续 CJK 段 → 短语查询 `"地质 质灾 灾害"`（引号内空格 = 要求位置相邻）。
 *     用 AND 不加引号会假阳：「改一次…改两下」里 '改一' 和 '一下' 都在但不相邻，
 *     实测「改一下」用 AND 会错误命中那一条
 *   - 非 CJK 段 → 前缀 `"ppt"*` / `"skill"*`。纯 ASCII 走 bigram 永远得 0
 *     （实测 PPT 漏 8 条、skill 漏 5 条）
 *   - 混合查询 → 两段各自成型再用 AND 连接
 *
 * ## 只读纪律
 *
 * 会话数据源目录**只 readFileSync / statSync / readdirSync**。本文件不出现对源目录
 * 的任何写调用，suite-memory 有静态断言扫本文件源码守着这一条。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

/** 会话档案的固定文件名。判「这是不是一个会话目录」只认它，不认目录名前缀。 */
export const SESSION_ARCHIVE_NAME = 'session.v4.jsonl.zstd'

/** 锁文件，只读不碰（存在即说明有进程在写，与本模块无关）。 */
export const SESSION_LOCK_NAME = 'session.lock'

/** 索引库文件名。 */
export const INDEX_FILE_NAME = 'sessions.sqlite'

/** 索引库所在目录名，与 work_orders 同级（都在 $DSH_HOME/butler 下）。 */
export const INDEX_DIR_NAME = 'butler'

/** 单条消息入库的字符上限。超长消息截断入库，避免一条 5MB 的粘贴把库撑爆。 */
export const MSG_TEXT_LIMIT = 20000

/** first_user / last_user 摘要长度。 */
export const SUMMARY_LIMIT = 200

/** 默认返回条数。 */
export const DEFAULT_LIMIT = 20

/** 硬上限，防止调用方传个 100000 把整库拉出来。 */
export const MAX_LIMIT = 200

/**
 * 派生索引库路径。
 *
 * 规则（`sessions.root` 是**数据源**目录，不是库目录）：
 *   - root 为空 → `<$DSH_HOME>/butler/sessions.sqlite`
 *   - root 非空 → `<root 的父目录>/butler/sessions.sqlite`
 *
 * 索引库**绝不**落进 root 内部：配置一旦指到用户的会话目录，往里面建库就等于
 * 破坏只读纪律。`assertIndexOutside` 在运行期真查一次（含软链），不靠读代码。
 *
 * @param {{ configuredRoot?: string, env?: Record<string, string | undefined> }} [input]
 * @returns {{ ok: true, path: string, source: 'config' | 'dsh_home', sessionsRoot: string }
 *   | { ok: false, code: string, message: string }}
 */
export function deriveIndexPath(input = {}) {
  const env = input.env ?? process.env
  const configured = typeof input.configuredRoot === 'string' ? input.configuredRoot.trim() : ''
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''

  if (configured !== '') {
    const sessionsRoot = resolve(normalize(configured))
    // dirname 而不是 join(root, '..')：root 末尾带斜杠时 join 会多留一层。
    const base = dirname(sessionsRoot)
    return { ok: true, path: join(base, INDEX_DIR_NAME, INDEX_FILE_NAME), source: 'config', sessionsRoot }
  }

  if (home === '') {
    return {
      ok: false,
      code: 'E_DSH_HOME_MISSING',
      message: '派生不出索引库位置：既没配 sessions.root，也没有 $DSH_HOME。会话索引无法落盘。',
    }
  }
  if (!isAbsolute(home)) {
    return { ok: false, code: 'E_DSH_HOME_INVALID', message: `$DSH_HOME 必须是绝对路径，收到「${home}」。` }
  }
  const base = normalize(home)
  return { ok: true, path: join(base, INDEX_DIR_NAME, INDEX_FILE_NAME), source: 'dsh_home', sessionsRoot: join(base, 'sessions') }
}

/**
 * 把路径规整成比较用的绝对形式：存在就走 realpath（解开软链），不存在就走 resolve。
 * 索引库文件通常还不存在，所以不能一律 realpath 它 —— 那会直接抛 ENOENT。
 * @param {string} p
 * @returns {string}
 */
function canonical(p) {
  const absolute = resolve(normalize(p))
  try {
    return realpathSync(absolute)
  } catch {
    // 不存在：退到对父目录 realpath 再拼回去，这样父级软链仍然解得开。
    try {
      const parent = realpathSync(dirname(absolute))
      return join(parent, absolute.slice(dirname(absolute).length + 1))
    } catch {
      return absolute
    }
  }
}

/**
 * 索引库是否落在会话数据源目录的子树内。是的话必须拒绝落盘。
 *
 * 软链要解：`sessions.root` 指向一个软链时，`dirname` 拿到的是软链的父目录，
 * 而软链本体可能落在软链目标的内部 —— 只比字符串会放过这种情况。
 *
 * @param {string} indexPath
 * @param {string} sessionsRoot
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
export function assertIndexOutside(indexPath, sessionsRoot) {
  if (typeof indexPath !== 'string' || indexPath === '') {
    return { ok: false, code: 'E_INDEX_PATH_EMPTY', message: '索引库路径为空。' }
  }
  if (typeof sessionsRoot !== 'string' || sessionsRoot === '') return { ok: true }
  const a = canonical(indexPath)
  const b = canonical(sessionsRoot)
  if (a === b) {
    return { ok: false, code: 'E_INDEX_INSIDE_SOURCE', message: `索引库不能就是会话数据源目录本身（${b}）。` }
  }
  if (a.startsWith(b + sep)) {
    return {
      ok: false,
      code: 'E_INDEX_INSIDE_SOURCE',
      message: `索引库会写进会话数据源目录内部（${a} 在 ${b} 之下）。会话目录只读，把 sessions.root 指到别处。`,
    }
  }
  return { ok: true }
}

/** @param {unknown} error */
function errText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把一个会话目录读成结构化记录。**只读**。
 * @param {string} dirPath
 * @returns {{ ok: true, record: object, messages: Array<object> }
 *   | { ok: false, code: string, message: string, corrupt: boolean }}
 */
export function readSessionDir(dirPath) {
  const archive = join(dirPath, SESSION_ARCHIVE_NAME)
  if (!existsSync(archive)) {
    return { ok: false, code: 'E_NO_ARCHIVE', corrupt: false, message: `不是会话目录（没有 ${SESSION_ARCHIVE_NAME}）：${dirPath}` }
  }
  let stat
  try {
    stat = statSync(archive)
  } catch (error) {
    return { ok: false, code: 'E_STAT_FAILED', corrupt: false, message: `读不到会话档案的 stat：${errText(error)}` }
  }
  let raw
  try {
    raw = readFileSync(archive)
  } catch (error) {
    return { ok: false, code: 'E_READ_FAILED', corrupt: false, message: `读不出会话档案：${errText(error)}` }
  }
  let text
  try {
    text = zstdDecompressSync(raw).toString('utf8')
  } catch (error) {
    // 截断的 zstd 落在这里。必须**计入解压失败**并报出来，不能静默跳过 ——
    // 静默跳过与「这个会话没有内容」在结果上同形，事后查不出来。
    return {
      ok: false,
      code: 'E_ZSTD_FAILED',
      corrupt: true,
      message: `会话档案不是可解的 zstd（截断或非 zstd）：${errText(error)}`,
    }
  }
  return { ok: true, ...parseSessionText(text, { mtimeMs: stat.mtimeMs, sizeBytes: stat.size }) }
}

/**
 * 解析已解压的会话文本。纯函数，方便单测直接喂字符串。
 * @param {string} text
 * @param {{ mtimeMs?: number, sizeBytes?: number }} [meta]
 * @returns {{ record: object, messages: Array<object> }}
 */
export function parseSessionText(text, meta = {}) {
  const record = {
    session_id: '',
    workspace: '',
    origin: '',
    parent_session: '',
    created_at: 0,
    title: '',
    title_source: '',
    first_user: '',
    last_user: '',
    human_turns: 0,
    turn_count: 0,
    mtime_ms: meta.mtimeMs ?? 0,
    size_bytes: meta.sizeBytes ?? 0,
  }
  const messages = []

  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      // 坏行跳过而不是整体失败：一个会话里坏一行不该让 500 条历史读不出来。
      continue
    }
    if (!row || typeof row !== 'object') continue

    if (row.type === 'session') {
      record.session_id = typeof row.id === 'string' ? row.id : ''
      // 工作区路径只认这里。目录名不可反转义，见文件头。
      record.workspace = typeof row.cwd === 'string' ? row.cwd : ''
      record.origin = typeof row.origin === 'string' ? row.origin : ''
      record.parent_session = typeof row.parentSession === 'string' ? row.parentSession : ''
      record.created_at = Number(row.createdAt ?? 0) || 0
      continue
    }

    if (row.type === 'session/title') {
      const title = row.data && typeof row.data.title === 'string' ? row.data.title.trim() : ''
      const kind = row.data?.source?.kind ?? ''
      // fallback 是截取首条消息的前 N 字，不是真标题。也记下它的存在，
      // 这样「为什么会话没标题」在库里查得到原因，而不是一片空白。
      if (title !== '') {
        record.title_source = kind
        if (kind !== 'fallback') record.title = title
      }
      continue
    }

    if (row.type === 'turn/start') {
      record.turn_count += 1
      continue
    }

    if (row.type !== 'user/message') continue
    // 唯一可靠的真人判据。data.role 恒为 'user'，用它会放进 6857 条系统注入。
    if (row.data?.source?.kind !== 'user') continue

    const body = joinTextParts(row.data?.content)
    if (body === '') continue
    record.human_turns += 1
    if (record.first_user === '') record.first_user = body.slice(0, SUMMARY_LIMIT)
    record.last_user = body.slice(-SUMMARY_LIMIT)
    messages.push({
      seq: Number(row.seq ?? 0) || 0,
      ts: Number(row.time ?? 0) || 0,
      text: body,
    })
  }

  return { record, messages }
}

/**
 * 这条会话该不该进人可见索引。
 *
 * `origin === 'subagent'` 的会话是团队成员的执行现场，它们的「任务书」也是
 * `source.kind === 'user'` 写进来的。实测 368/539 属于这一类 —— 放进来就是
 * 让人在自己的历史里读到一堆没说过的话。
 * @param {{ origin?: string }} record
 * @returns {boolean}
 */
export function isHumanVisible(record) {
  return record?.origin !== 'subagent'
}

/** content 数组里 type === 'text' 的部分拼起来。 */
function joinTextParts(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim()
}

/**
 * 列出会话数据源里的候选目录。
 *
 * 判据是「目录内有 session.v4.jsonl.zstd」，**不看目录名前缀**。
 * 实测六种前缀混在同一个工作区目录下，按 'session-' 匹配会漏 424/539。
 * `.orig-*` 备份文件不被当成档案（它名字多一段后缀，existsSync 对精确文件名自然失败），
 * 但仍显式断言一次，因为改名成 session.v4.jsonl.zstd 就会污染索引。
 *
 * @param {string} root
 * @returns {{ ok: true, dirs: string[] } | { ok: false, code: string, message: string }}
 */
export function listSessionDirs(root) {
  if (typeof root !== 'string' || root === '') {
    return { ok: false, code: 'E_ROOT_EMPTY', message: '会话数据源目录为空：没法判断「没有会话」还是「没配置」。' }
  }
  if (!existsSync(root)) {
    // 不存在 ≠ 没有会话。空目录才是「还没有会话」，路径不对是配置错。
    return { ok: false, code: 'E_ROOT_MISSING', message: `会话数据源目录不存在：${root}` }
  }
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return { ok: false, code: 'E_ROOT_UNREADABLE', message: `读不出会话数据源目录：${errText(error)}` }
  }
  const dirs = []
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const workspacePath = join(root, workspace.name)
    let entries
    try {
      entries = readdirSync(workspacePath, { withFileTypes: true })
    } catch {
      // 单个工作区读不出来不影响其它工作区，跳过即可。
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (existsSync(join(workspacePath, entry.name, SESSION_ARCHIVE_NAME))) {
        dirs.push(join(workspacePath, entry.name))
      }
    }
  }
  return { ok: true, dirs }
}

// ── 中文分词与查询成型 ────────────────────────────────────────────────

const CJK_ONLY = /^[\u4e00-\u9fff]+$/

/**
 * 相邻二字切分。单字退化为它自己。
 * @param {string} s
 * @returns {string[]}
 */
export function bigrams(s) {
  const chars = [...String(s)]
  const out = []
  for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1])
  if (chars.length === 1) out.push(chars[0])
  return out
}

/**
 * 入库文本的 token 流：CJK 段切 bigram，非 CJK 段按词切并转小写。
 * @param {string} s
 * @returns {string}
 */
export function toIndexText(s) {
  const parts = []
  for (const seg of String(s).split(/([\u4e00-\u9fff]+)/)) {
    if (seg === '') continue
    if (CJK_ONLY.test(seg)) {
      parts.push(...bigrams(seg))
    } else {
      for (const token of seg.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) {
        if (token !== '') parts.push(token)
      }
    }
  }
  return parts.join(' ')
}

/** FTS5 字符串字面量里的引号要翻倍。 */
function quote(token) {
  return '"' + String(token).replace(/"/g, '""') + '"'
}

/**
 * 把用户输入拼成 FTS5 MATCH 表达式。
 *
 * 分段规则见文件头。空查询返回空串，调用方据此直接回空结果
 * （不能拿空串去 MATCH，FTS5 会报语法错）。
 * @param {string} query
 * @returns {string}
 */
export function buildMatchQuery(query) {
  const text = String(query ?? '').trim()
  if (text === '') return ''
  const clauses = []
  for (const seg of text.toLowerCase().split(/([\u4e00-\u9fff]+)/)) {
    if (seg === '') continue
    if (CJK_ONLY.test(seg)) {
      // 短语：引号内空格分隔 = 要求这些 bigram 位置相邻。
      // 不加引号用 AND 会假阳（「改一」和「一下」都在但中间隔着字）。
      clauses.push(quote(bigrams(seg).join(' ')))
    } else {
      for (const token of seg.split(/[^\p{L}\p{N}_]+/u)) {
        if (token !== '') clauses.push(quote(token) + '*')
      }
    }
  }
  return clauses.join(' AND ')
}

/** 单字 CJK 查询的稳定错误码。 */
export const QUERY_TOO_SHORT = 'E_QUERY_TOO_SHORT'

/**
 * 查询是否「技术上查不了」—— 现在只有一种情况：纯 CJK 单字。
 *
 * 为什么要把「查不到」和「查不了」分开（这是本仓库一贯的纪律）：
 *
 * 索引侧存的是 **bigram**（相邻二字），单字「地」根本不在 token 流里，
 * 所以 `MATCH "地"` 必然 0 条。但那句话在库里是存在的 —— 用户看到
 * `ok:true, total:0` 只会得出「没有这条记录」，而事实是「这个查询方式不支持」。
 * 两种完全不同的结论同形，这叫「查不了伪装成没查到」。
 *
 * 为什么选「拒单字」而不是「索引侧加 unigram」：
 *   - 加 unigram 会让索引膨胀约一倍；
 *   - 更要紧的是 bm25 的 idf 会被单字 token 稀释，把已经用断言钉住的
 *     前缀 / 后缀 / 整串三类命中重新排序 —— 那是为一个边角能力动主干。
 * 单字检索在中文里本来也没什么用（「的」「了」这类更该被停用）。
 *
 * @param {string} query
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
export function checkQuerySupport(query) {
  const text = String(query ?? '').trim()
  if (text === '') return { ok: true }
  // 只要有一段 CJK 是单字，就拒。纯 ASCII 单字符不在此列（前缀查询本就支持）。
  for (const seg of text.split(/([\u4e00-\u9fff]+)/)) {
    if (seg === '') continue
    if (CJK_ONLY.test(seg) && [...seg].length < 2) {
      return {
        ok: false,
        code: QUERY_TOO_SHORT,
        message: `中文单字检索不支持（收到「${seg}」）：索引按相邻二字切分，单字不在其中。请至少输入两个字。`,
      }
    }
  }
  return { ok: true }
}

/**
 * 在原文里定位查询词，供高亮使用。
 *
 * 不能用 FTS5 的 snippet()：库里存的是 bigram token 流，snippet 返回的是
 * 「[地质] 质灾 灾害」这种切碎的东西。**检索用 token 流，展示用原文**，
 * 两种表示不能混用。
 *
 * @param {string} text
 * @param {string} query
 * @returns {Array<{ start: number, end: number, text: string }>}
 */
export function locateHighlights(text, query) {
  const haystack = String(text ?? '')
  const needle = String(query ?? '').trim()
  if (haystack === '' || needle === '') return []
  const spans = []
  const lowered = haystack.toLowerCase()
  const target = needle.toLowerCase()
  let from = 0
  for (;;) {
    const at = lowered.indexOf(target, from)
    if (at < 0) break
    spans.push({ start: at, end: at + target.length, text: haystack.slice(at, at + target.length) })
    from = at + target.length
  }
  return spans
}

// ── SQLite 索引库 ────────────────────────────────────────────────────

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (
     dir TEXT PRIMARY KEY,
     session_id TEXT NOT NULL DEFAULT '',
     workspace TEXT NOT NULL DEFAULT '',
     origin TEXT NOT NULL DEFAULT '',
     parent_session TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL DEFAULT 0,
     mtime_ms REAL NOT NULL DEFAULT 0,
     size_bytes INTEGER NOT NULL DEFAULT 0,
     title TEXT NOT NULL DEFAULT '',
     title_source TEXT NOT NULL DEFAULT '',
     first_user TEXT NOT NULL DEFAULT '',
     last_user TEXT NOT NULL DEFAULT '',
     human_turns INTEGER NOT NULL DEFAULT 0,
     turn_count INTEGER NOT NULL DEFAULT 0,
     indexed_at INTEGER NOT NULL DEFAULT 0
   )`,
  'CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_origin ON sessions(origin)',
  // 普通 fts5（带 content 存储）。content='' 的无内容表省空间但**不能 DELETE**
  // （实测：cannot DELETE from contentless fts5 table），增量重扫时旧 token
  // 删不掉，会一直答旧内容 —— 这是「查出来是空的但库里有数据」那一族的来源。
  `CREATE VIRTUAL TABLE IF NOT EXISTS msg USING fts5(body, tokenize='unicode61')`,
  `CREATE TABLE IF NOT EXISTS msg_map (
     id INTEGER PRIMARY KEY,
     dir TEXT NOT NULL,
     seq INTEGER NOT NULL DEFAULT 0,
     ts INTEGER NOT NULL DEFAULT 0,
     text TEXT NOT NULL DEFAULT ''
   )`,
  'CREATE INDEX IF NOT EXISTS idx_msg_map_dir ON msg_map(dir)',
]

/**
 * 载入 sqlite 能力。按**能力探测**而不是按版本号猜：node:sqlite 在不同小版本上
 * 是否需要 flag 不一致，猜错会在 import 期直接崩掉整个插件。
 * @returns {{ ok: true, DatabaseSync: Function } | { ok: false, code: string, message: string }}
 */
export function loadSqlite() {
  try {
    const mod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
    if (mod && typeof mod.DatabaseSync === 'function') return { ok: true, DatabaseSync: mod.DatabaseSync }
  } catch {
    // 落到下面统一报错
  }
  return {
    ok: false,
    code: 'E_SQLITE_UNAVAILABLE',
    message: '这个 Node 拿不到 node:sqlite（需要 Node 22.5+，部分小版本要 --experimental-sqlite）。会话索引无法启用。',
  }
}

/**
 * 打开（并按需建）索引库。父目录不存在时建一次 —— 只建索引库自己的目录，
 * 与会话数据源目录无关。
 * @param {string} dbPath
 * @param {{ DatabaseSync?: Function }} [deps]
 * @returns {{ ok: true, db: object } | { ok: false, code: string, message: string }}
 */
export function openIndex(dbPath, deps = {}) {
  let DatabaseSync = deps.DatabaseSync
  if (!DatabaseSync) {
    const loaded = loadSqlite()
    if (!loaded.ok) return loaded
    DatabaseSync = loaded.DatabaseSync
  }
  let db
  try {
    mkdirSync(dirname(dbPath), { recursive: true })
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    for (const statement of SCHEMA) db.exec(statement)
  } catch (error) {
    try {
      db?.close()
    } catch {
      // 打不开本来就没什么可关的
    }
    return { ok: false, code: 'E_INDEX_OPEN_FAILED', message: `索引库打不开：${errText(error)}` }
  }
  return { ok: true, db }
}

/**
 * 把一批会话目录同步进索引库。按 (mtime_ms, size_bytes) 增量，没变就跳过。
 *
 * 返回里 updated / skipped / removed / failed 四个数**分开报**：
 * 「没有更新」与「全都失败」在只看一个数字时同形。
 *
 * @param {object} db
 * @param {string[]} dirs
 * @param {{ now?: number, logger?: { warn: (m: string) => void } }} [options]
 * @returns {{ ok: true, scanned: number, updated: number, skipped: number, removed: number, failed: number, corrupt: number }}
 */
export function syncIndex(db, dirs, options = {}) {
  const now = options.now ?? Date.now()
  const logger = options.logger
  let updated = 0
  let skipped = 0
  let removed = 0
  let excluded = 0
  let failed = 0
  let corrupt = 0

  const known = new Map()
  for (const row of db.prepare('SELECT dir, mtime_ms, size_bytes FROM sessions').all()) {
    known.set(row.dir, row)
  }

  const insertSession = db.prepare(`INSERT OR REPLACE INTO sessions
    (dir, session_id, workspace, origin, parent_session, created_at, mtime_ms, size_bytes,
     title, title_source, first_user, last_user, human_turns, turn_count, indexed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const deleteSession = db.prepare('DELETE FROM sessions WHERE dir = ?')
  const selectIds = db.prepare('SELECT id FROM msg_map WHERE dir = ?')
  const deleteMsg = db.prepare('DELETE FROM msg WHERE rowid = ?')
  const deleteMap = db.prepare('DELETE FROM msg_map WHERE dir = ?')
  // 显式给 id = FTS 的 rowid，让 msg_map 与 msg 一一对齐，查询直接 JOIN。
  // 早先想靠 last_insert_rowid 回读再 UPDATE 对齐，两个自增序列会打架。
  const insertMsg = db.prepare('INSERT INTO msg(rowid, body) VALUES (?, ?)')
  const insertMap = db.prepare('INSERT INTO msg_map(id, dir, seq, ts, text) VALUES (?,?,?,?,?)')
  const nextId = db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM msg_map')

  const dropMessages = (dir) => {
    for (const row of selectIds.all(dir)) deleteMsg.run(row.id)
    deleteMap.run(dir)
  }

  const seen = new Set()

  db.exec('BEGIN')
  try {
    for (const dir of dirs) {
      seen.add(dir)
      let stat
      try {
        stat = statSync(join(dir, SESSION_ARCHIVE_NAME))
      } catch {
        failed += 1
        continue
      }
      const before = known.get(dir)
      if (before && before.mtime_ms === stat.mtimeMs && before.size_bytes === stat.size) {
        skipped += 1
        continue
      }
      const read = readSessionDir(dir)
      if (!read.ok) {
        failed += 1
        if (read.corrupt) corrupt += 1
        if (typeof logger?.warn === 'function') logger.warn(`会话 ${dir} 跳过：${read.message}`)
        continue
      }
      const { record, messages } = read
      // 子代理会话不给人看：**消息**不入库，但**会话行要留下**。
      //
      // 这条是性能命门，实测过：早先把它整行删掉，于是它没有 mtime 记录，
      // 每次增量同步都会重新解压它 —— 368/539 是子代理，等于 68% 的会话
      // 每次同步都白解压一遍。实测第二次同步 6734ms（只更新了 1 个会话）。
      // 留下会话行，mtime 就有地方比，这些会话第二次开始全部走 skipped。
      //
      // 同时不插它的消息：msg 表里就不存在这些句子，搜不到 —— 这条不能靠
      // 查询端过滤，因为那样「查得到但看不到」会变成 JOIN 层的隐形状态。
      const visible = isHumanVisible(record)
      dropMessages(dir)
      if (visible) {
        for (const message of messages) {
          const body = message.text.slice(0, MSG_TEXT_LIMIT)
          const id = Number(nextId.get().id)
          insertMsg.run(id, toIndexText(body))
          insertMap.run(id, dir, message.seq, message.ts, body)
        }
      } else {
        excluded += 1
      }
      insertSession.run(
        dir,
        record.session_id,
        record.workspace,
        record.origin,
        record.parent_session,
        record.created_at,
        record.mtime_ms,
        record.size_bytes,
        record.title,
        record.title_source,
        record.first_user,
        record.last_user,
        record.human_turns,
        record.turn_count,
        now,
      )
      updated += 1
    }

    // 源里已经不存在的会话从库里摘掉，否则搜索结果会指向读不到的目录。
    for (const dir of known.keys()) {
      if (seen.has(dir)) continue
      dropMessages(dir)
      deleteSession.run(dir)
      removed += 1
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 回滚失败就没什么可做的了
    }
    return { ok: false, code: 'E_INDEX_SYNC_FAILED', message: `索引同步失败：${errText(error)}` }
  }

  return { ok: true, scanned: dirs.length, updated, skipped, removed, excluded, failed, corrupt }
}

/**
 * 查索引。
 *
 * 不给 query 就是「列会话」（按 mtime 倒序），给 query 就是搜消息。
 * 这两种结果形状不同，但都走一条端点；`kind` 字段告诉调用方是哪一种。
 *
 * @param {object} db
 * @param {{ query?: string, workspace?: string, limit?: number }} [options]
 * @returns {{ ok: true, kind: 'list' | 'search', total: number, hits: Array<object> }
 *   | { ok: false, code: string, message: string }}
 */
export function searchIndex(db, options = {}) {
  const query = String(options.query ?? '').trim()
  const workspace = typeof options.workspace === 'string' ? options.workspace.trim() : ''
  const rawLimit = Number(options.limit ?? DEFAULT_LIMIT)
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_LIMIT) : DEFAULT_LIMIT

  // 查不了就明说查不了。放在最前面：单字 CJK 走到底只会得到 0 条，
  // 而 0 条与「库里确实没有」同形 —— 那是本仓库最忌讳的那一类。
  const supported = checkQuerySupport(query)
  if (!supported.ok) return supported

  // 子代理会话的行留在表里（为了增量有 mtime 可比，见 syncIndex 的注释），
  // 所以两条查询都必须显式排掉它们。这里不能图省事用 origin !== 'subagent' 之外
  // 的判据：origin 缺失（早期会话，实测 171 个）是**人可见**的，不能一起排掉。
  if (query === '') {
    const conditions = ["(origin IS NULL OR origin <> 'subagent')"]
    const params = []
    if (workspace !== '') {
      conditions.push('workspace = ?')
      params.push(workspace)
    }
    const rows = db
      .prepare(`SELECT dir, session_id, workspace, origin, created_at, mtime_ms, title, title_source,
                       first_user, last_user, human_turns, turn_count
                FROM sessions WHERE ${conditions.join(' AND ')}
                ORDER BY mtime_ms DESC LIMIT ?`)
      .all(...params, limit)
    return {
      ok: true,
      kind: 'list',
      total: rows.length,
      hits: rows.map((row) => ({
        dir: row.dir,
        sessionId: row.session_id,
        workspace: row.workspace,
        title: row.title,
        titleSource: row.title_source,
        firstUser: row.first_user,
        lastUser: row.last_user,
        humanTurns: row.human_turns,
        turnCount: row.turn_count,
        createdAt: row.created_at,
        updatedAt: row.mtime_ms,
        highlighter: [],
        snippet: row.title || row.first_user,
      })),
    }
  }

  const match = buildMatchQuery(query)
  if (match === '') return { ok: true, kind: 'search', total: 0, hits: [] }

  // 搜索这条**天然**排掉子代理会话：它们的消息从来没被插进 msg_map
  // （见 syncIndex），所以 JOIN 不上去。这里不需要再加 origin 条件 ——
  // 加了反而会掩盖「消息到底有没有入库」这个更要紧的事实。
  const where = workspace === '' ? '' : ' AND s.workspace = ?'
  let rows
  try {
    rows = db
      .prepare(`SELECT mm.dir, mm.seq, mm.ts, mm.text, s.title, s.workspace, s.session_id
                FROM msg JOIN msg_map mm ON mm.id = msg.rowid
                JOIN sessions s ON s.dir = mm.dir
                WHERE msg MATCH ?${where}
                ORDER BY rank LIMIT ?`)
      .all(...(workspace === '' ? [match, limit] : [match, workspace, limit]))
  } catch (error) {
    return { ok: false, code: 'E_INDEX_QUERY_FAILED', message: `查询失败：${errText(error)}` }
  }

  return {
    ok: true,
    kind: 'search',
    total: rows.length,
    hits: rows.map((row) => ({
      dir: row.dir,
      sessionId: row.session_id,
      workspace: row.workspace,
      title: row.title,
      seq: row.seq,
      ts: row.ts,
      // 展示用原文，高亮按原文定位（token 流只负责检索）。
      snippet: row.text,
      highlighter: locateHighlights(row.text, query),
    })),
  }
}

/**
 * 一次性把「扫盘 → 同步 → 查」串起来，供 handler 用。
 * @param {{ sessionsRoot: string, indexPath: string, query?: string, workspace?: string, limit?: number,
 *   DatabaseSync?: Function, logger?: { warn: (m: string) => void } }} options
 * @returns {{ ok: true, kind: string, total: number, hits: Array<object>, stats: object }
 *   | { ok: false, code: string, message: string }}
 */
export function querySessions(options) {
  const outside = assertIndexOutside(options.indexPath, options.sessionsRoot)
  if (!outside.ok) return outside

  const listed = listSessionDirs(options.sessionsRoot)
  if (!listed.ok) return listed

  const opened = openIndex(options.indexPath, { DatabaseSync: options.DatabaseSync })
  if (!opened.ok) return opened

  try {
    const synced = syncIndex(opened.db, listed.dirs, { logger: options.logger })
    if (!synced.ok) return synced
    const found = searchIndex(opened.db, {
      query: options.query,
      workspace: options.workspace,
      limit: options.limit,
    })
    if (!found.ok) return found
    return {
      ok: true,
      kind: found.kind,
      total: found.total,
      hits: found.hits,
      stats: {
        sessions: synced.scanned,
        updated: synced.updated,
        skipped: synced.skipped,
        removed: synced.removed,
        excluded: synced.excluded,
        failed: synced.failed,
        corrupt: synced.corrupt,
      },
    }
  } finally {
    try {
      opened.db.close()
    } catch {
      // 关闭失败不影响已经拿到的结果
    }
  }
}
