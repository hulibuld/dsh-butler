/**
 * 按工作区隔离的长期记忆 —— 与 `src/core/memory.js` 的分工。
 *
 * ## 两者不是替换关系
 *
 * `src/core/memory.js` 是**单任务内**的短记忆：键是 taskKind，只有 must_hold /
 * not_doing 两个字段，20 条 / 单条 80 字 / 整份 8KB，任务结束即弃。
 * `MEMORY_ALLOWED_KEYS` 是那个场景的白名单，**不要拿来卡本模块**：
 * 长期记忆要存的是「这个工作区里已经发生过什么、结论是什么」，
 * 用 `MEMORY_FORBIDDEN` 里那条「喜欢 / 习惯 / 风格 / 偏好」去筛，会把
 * 用户自己写的正经结论全拒掉。
 *
 * ## 隔离靠目录，不靠查询条件
 *
 * `memory/<workspace 摘要>/entries.jsonl` —— 一个工作区一份文件。
 * 跨工作区读不到**是因为那个文件里根本没有对方的条目**，不是因为在 SQL 里
 * 加了个 WHERE。这条区别很重要：WHERE 写漏一次就越界一次，而文件本身
 * 不在那儿，写漏也读不出来。suite-memory 有一条断言直接读目录验证这一点
 * （不是查 API，是看盘上有没有第二个工作区的文件）。
 *
 * ## 为什么用 jsonl 而不是一条一个 json
 *
 * 追加一条就多一行，不需要读全量再整体重写。整体重写在并发下会丢条目
 * （两个进程各自读到 N 条、各写回 N+1 条，后者覆盖前者）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, normalize, sep } from 'node:path'

/** 每份工作区记忆的文件名。 */
export const ENTRIES_FILE_NAME = 'entries.jsonl'

/** 单条 text 的上限（字符）。 */
export const MAX_TEXT_CHARS = 8000

/** 单个工作区的条目上限，防无限增长。 */
export const MAX_ENTRIES_PER_WORKSPACE = 5000

/** 允许写入的字段，多一个都拒（防止把画像顺手塞进来）。 */
export const ENTRY_ALLOWED_KEYS = Object.freeze(['text', 'tags', 'createdAt', 'source'])

/**
 * 把一个工作区路径变成稳定的目录名。
 *
 * 不能直接拿路径当目录名：`/Users/x/Documents/a` 里的分隔符会造出多级目录，
 * 而 `..` 能逃出 memoryRoot —— 那是真的跨目录写入，不是理论风险。
 * 所以取「清洗后的可读前缀 + 路径哈希后 8 位」，既能看出是哪个工作区，
 * 又不可能含分隔符或 `..`。
 *
 * @param {string} workspace
 * @returns {{ ok: true, slug: string } | { ok: false, code: string, message: string }}
 */
export function workspaceSlug(workspace) {
  const raw = typeof workspace === 'string' ? workspace.trim() : ''
  if (raw === '') {
    return { ok: false, code: 'E_WORKSPACE_EMPTY', message: '长期记忆必须指定工作区：不指定就没法隔离。' }
  }
  // `node:path` 的 normalize() **不删尾斜杠**：`/x/proj/` 原样返回。
  // 若直接拿它算哈希，`/x/proj` 与 `/x/proj/` 会得到两个不同目录名 ——
  // 表现是「同一个工作区的记忆分裂成两份」，而用户从界面上完全看不出为什么。
  // 所以先剥掉尾斜杠（根路径 `/` 除外），再算。
  const normalizedRaw = normalize(raw)
  const normalized = normalizedRaw.length > 1 ? normalizedRaw.replace(/\/+$/, '') : normalizedRaw
  const readable = normalized
    .split(sep)
    .filter((part) => part !== '' && part !== '.' && part !== '..')
    .pop() ?? ''
  const safe = readable.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 8)
  return { ok: true, slug: safe === '' ? digest : `${safe}-${digest}` }
}

/** 一条记忆的校验。 */
function validateEntry(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'E_ENTRY_INVALID', message: '记忆条目必须是对象。' }
  }
  const extra = Object.keys(input).filter((key) => !ENTRY_ALLOWED_KEYS.includes(key))
  if (extra.length > 0) {
    return { ok: false, code: 'E_ENTRY_INVALID', message: `记忆条目只认 ${ENTRY_ALLOWED_KEYS.join(' / ')}，收到多余字段：${extra.join('、')}` }
  }
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (text === '') return { ok: false, code: 'E_ENTRY_INVALID', message: '记忆条目的 text 不能为空。' }
  if (text.length > MAX_TEXT_CHARS) {
    return { ok: false, code: 'E_ENTRY_INVALID', message: `记忆条目 text 最长 ${MAX_TEXT_CHARS} 字，收到 ${text.length} 字。` }
  }
  const tags = Array.isArray(input.tags)
    ? input.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== '').map((tag) => tag.trim()).slice(0, 32)
    : []
  return {
    ok: true,
    entry: {
      text,
      tags,
      createdAt: Number(input.createdAt ?? 0) || 0,
      source: typeof input.source === 'string' ? input.source.slice(0, 120) : '',
    },
  }
}

/**
 * 一个工作区的长期记忆库。
 * @param {{ root: string, workspace: string, now?: () => number }} options
 * @returns {object}
 */
export function createWorkspaceMemory(options) {
  const root = typeof options?.root === 'string' ? options.root.trim() : ''
  const workspace = typeof options?.workspace === 'string' ? options.workspace.trim() : ''
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()

  const slugged = workspaceSlug(workspace)
  const available = root !== '' && slugged.ok

  const dirPath = available ? join(root, slugged.slug) : ''
  const filePath = available ? join(dirPath, ENTRIES_FILE_NAME) : ''

  /** @type {Array<object>} */
  let entries = []
  let loaded = false

  const load = () => {
    if (!available) {
      return {
        ok: false,
        code: slugged.ok ? 'E_MEMORY_ROOT_MISSING' : slugged.code,
        message: slugged.ok ? '长期记忆根目录为空：不知道往哪写。' : slugged.message,
      }
    }
    if (!existsSync(filePath)) {
      entries = []
      loaded = true
      return { ok: true, loaded: 0 }
    }
    let raw
    try {
      raw = readFileSync(filePath, 'utf8')
    } catch (error) {
      return { ok: false, code: 'E_MEMORY_READ_FAILED', message: `读不出长期记忆：${error instanceof Error ? error.message : String(error)}` }
    }
    const next = []
    let skipped = 0
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      let row
      try {
        row = JSON.parse(line)
      } catch {
        skipped += 1
        continue
      }
      // 写入用的字段集与读回校验的字段集必须是同一个集合。
      //
      // 踩过的坑（实测）：`remember()` 落盘时把系统生成的 `id` 一起写了，
      // 而 `validateEntry` 的白名单只有 text/tags/createdAt/source，于是
      // `id` 被判定为「多余字段」→ 整行 skipped → 写进去读不回来。
      // 外部表现是 `load()` 返回 `{loaded:0, skipped:1}`，recal() 得 0 条，
      // 而同一个实例内 recall 正常（因为内存里那份没走 parse）。
      //
      // 修法：校验前先剥掉 id，id 单独取。
      // 不把 id 加进 ENTRY_ALLOWED_KEYS —— 那会连带放宽「拒多余字段」这条
      // 防画像断言，而 id 是系统生成、不是用户输入，两者不该共用一个白名单。
      // 也不落盘不写 id —— 那会破坏 forget(id) 的跨进程有效性。
      const { id: rawId, ...fields } = row
      const checked = validateEntry(fields)
      if (!checked.ok) {
        skipped += 1
        continue
      }
      next.push({ id: typeof rawId === 'string' ? rawId : '', ...checked.entry })
    }
    entries = next
    loaded = true
    return { ok: true, loaded: entries.length, skipped }
  }

  // 进内存时先读一次：读失败不抛，让调用方从 explain() 里看到原因。
  const initial = load()

  const persist = () => {
    // 全量重写只在「删除 / 压缩」时用；remember 走追加。
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n')
    const temporary = `${filePath}.${process.pid}.tmp`
    try {
      mkdirSync(dirPath, { recursive: true })
      writeFileSync(temporary, body === '' ? '' : `${body}\n`, 'utf8')
      renameSync(temporary, filePath)
      return { ok: true }
    } catch (error) {
      try {
        unlinkSync(temporary)
      } catch {
        // 临时文件可能根本没建起来
      }
      return { ok: false, code: 'E_MEMORY_WRITE_FAILED', message: `写不进长期记忆：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const append = (entry) => {
    try {
      mkdirSync(dirPath, { recursive: true })
      const line = JSON.stringify(entry) + '\n'
      // 先读现有内容再整写，不加 fs.appendFile：appendFile 在崩溃时可能留半行，
      // 而整写 + rename 至少不会产生半行。
      const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
      const temporary = `${filePath}.${process.pid}.tmp`
      writeFileSync(temporary, existing + line, 'utf8')
      renameSync(temporary, filePath)
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'E_MEMORY_WRITE_FAILED', message: `写不进长期记忆：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  return {
    /** 诊断：这个库对着哪个工作区、盘上有没有。 */
    explain() {
      return {
        workspace,
        slug: slugged.ok ? slugged.slug : '',
        dir: dirPath,
        file: filePath,
        available,
        loaded,
        initial,
        count: entries.length,
      }
    },

    load,

    /** 追加一条。 */
    remember(input) {
      if (!available) {
        return {
          ok: false,
          code: slugged.ok ? 'E_MEMORY_ROOT_MISSING' : slugged.code,
          message: slugged.ok ? '长期记忆根目录为空：不知道往哪写。' : slugged.message,
        }
      }
      const checked = validateEntry(input)
      if (!checked.ok) return checked
      if (entries.length >= MAX_ENTRIES_PER_WORKSPACE) {
        return {
          ok: false,
          code: 'E_MEMORY_FULL',
          message: `这个工作区的记忆已到 ${MAX_ENTRIES_PER_WORKSPACE} 条上限，先清理再加。`,
        }
      }
      const entry = {
        id: `m-${now().toString(36)}-${(entries.length + 1).toString(36)}`,
        ...checked.entry,
        createdAt: checked.entry.createdAt > 0 ? checked.entry.createdAt : now(),
      }
      const written = append(entry)
      if (!written.ok) return written
      entries.push(entry)
      return { ok: true, entry: { ...entry, tags: [...entry.tags] } }
    },

    /**
     * 读回本工作区的条目。**只读本工作区**：别的工作区在别的目录，
     * 这里根本没有那条路径。
     */
    recall(query) {
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      const matched = needle === ''
        ? [...entries]
        : entries.filter((entry) => {
          if (entry.text.toLowerCase().includes(needle)) return true
          return entry.tags.some((tag) => tag.toLowerCase().includes(needle))
        })
      return { ok: true, workspace, total: matched.length, entries: matched.map((entry) => ({ ...entry, tags: [...entry.tags] })) }
    },

    /** 按 id 删一条。 */
    forget(id) {
      const index = entries.findIndex((entry) => entry.id === id)
      if (index < 0) return { ok: false, code: 'E_MEMORY_NOT_FOUND', message: `没有 id 为「${id}」的条目。` }
      entries.splice(index, 1)
      const written = persist()
      if (!written.ok) return written
      return { ok: true, id }
    },

    dispose() {
      entries = []
      loaded = false
    },
  }
}

/**
 * 列出 memoryRoot 下**盘上实际存在**的工作区目录。
 *
 * 这是隔离的取证手段：要证明「跨工作区读不到」，最有说服力的不是查 API 得 0 条，
 * 而是看盘上到底有几个目录、每个目录里是谁的条目。
 * @param {string} root
 * @returns {{ ok: true, dirs: string[] } | { ok: false, code: string, message: string }}
 */
export function listWorkspaceDirs(root) {
  if (typeof root !== 'string' || root === '') {
    return { ok: false, code: 'E_MEMORY_ROOT_MISSING', message: '长期记忆根目录为空。' }
  }
  if (!isAbsolute(root)) {
    return { ok: false, code: 'E_MEMORY_ROOT_NOT_ABSOLUTE', message: `长期记忆根目录必须是绝对路径，收到「${root}」。` }
  }
  if (!existsSync(root)) return { ok: true, dirs: [] }
  try {
    return { ok: true, dirs: readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name) }
  } catch (error) {
    return { ok: false, code: 'E_MEMORY_ROOT_UNREADABLE', message: `读不出长期记忆根目录：${error instanceof Error ? error.message : String(error)}` }
  }
}
