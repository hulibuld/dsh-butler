/**
 * skills 索引 —— 本插件唯一一处读 `~/.dsh/skills` 的 IO。
 *
 * 为什么要单独一格：`src/services/router.js` 是纯函数（无状态、无 IO），
 * 五个判定层全部接收 skillsIndex 作为参数。读盘只发生在这里，于是路由逻辑
 * 仍然可以 `node tests/suite-router.mjs` 直接单测。
 *
 * 物理形状（本机实测，两棵树、四层深）：
 *   <skills 根>/<A-文学|B-非文学>/<Ax|Bx-类别>/<skill-name>/SKILL.md
 * 只认这一种。`find -maxdepth 3 -name SKILL.md` 返回空就是这个原因。
 *
 * 三条纪律：
 *   1. 只抽 frontmatter 的 name / description（外加 displayName），**不读正文**。
 *      正文按需加载，catalog 里出现一个字都是违约。
 *   2. 带缓存：同一进程 60 秒内不重扫；目录 mtime 变了立即失效。
 *   3. 扫不到、读不动、目录不在——返回空结构 + 一句人话，**绝不抛**。
 *      上层（Butler 第一次开口）不能因为没装 skills 就整条链路挂掉。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 索引结构版本。字段增删时加一，下游可据此判断。 */
export const SKILLS_INDEX_VERSION = 1

/** 缓存有效期：60 秒内的重复调用直接吃缓存。 */
export const CACHE_TTL_MS = 60_000

const SKILL_FILE = 'SKILL.md'

/**
 * 缓存。key 是 skills 根目录，附带根目录 mtime 与扫描时刻。
 * @type {{ root: string, stamp: number, at: number, value: object } | null}
 */
let cache = null

/** 清缓存（测试用，也给「用户刚加了 skill 想立刻看到」的场景留一个出口）。 */
export function clearSkillsIndexCache() {
  cache = null
}

/**
 * 定位 skills 根目录：先 `$DSH_HOME/skills`，其次 `~/.dsh/skills`。
 *
 * @param {{ env?: Record<string, string | undefined>, home?: string }} [options]
 * @returns {{ ok: true, root: string, source: 'dsh-home' | 'home' }
 *          | { ok: false, root: '', source: 'none', tried: string[], message: string }}
 */
export function resolveSkillsRoot(options = {}) {
  const env = options.env ?? process.env ?? {}
  const home = options.home ?? homedir()
  const tried = []
  const candidates = []

  if (typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== '') {
    candidates.push({ dir: join(env.DSH_HOME.trim(), 'skills'), source: 'dsh-home' })
  }
  candidates.push({ dir: join(home, '.dsh', 'skills'), source: 'home' })

  for (const candidate of candidates) {
    tried.push(candidate.dir)
    try {
      if (statSync(candidate.dir).isDirectory()) {
        return { ok: true, root: candidate.dir, source: candidate.source }
      }
    } catch {
      // 不存在 / 无权限：换下一个候选，不抛。
    }
  }

  return {
    ok: false,
    root: '',
    source: 'none',
    tried,
    message: `没找到 skills 目录（找过 ${tried.join('、')}）。这一步先空着，不影响别的判定。`,
  }
}

/**
 * 解析 SKILL.md 的 frontmatter。
 *
 * 只认 `key: value` 与折行标量（`description: >-` 后面缩进的续行，
 * taste-skill 那种写法）。嵌套 map / 列表只收成一行文本，不解释结构——
 * 这里要的是「一行摘要」，不是完整的 YAML 解析器。
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseFrontmatter(text) {
  const src = String(text ?? '')
  const matched = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(src)
  if (!matched) return {}

  /** @type {Record<string, string>} */
  const out = {}
  let key = ''

  for (const rawLine of matched[1].split(/\r?\n/)) {
    if (/^\s+\S/.test(rawLine)) {
      if (key === '') continue
      const more = rawLine.trim()
      out[key] = out[key] === '' ? more : `${out[key]} ${more}`
      continue
    }
    const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine)
    if (!pair) continue
    key = pair[1]
    let value = pair[2].trim()
    if (value === '>-' || value === '>' || value === '|' || value === '|-') value = ''
    else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }

  return out
}

/**
 * 从 description 里取第一句，作为「什么时候用」那一行摘要。
 *
 * @param {string} description
 * @param {number} [max]
 * @returns {string}
 */
export function firstSentence(description, max = 72) {
  const src = String(description ?? '').replace(/\s+/g, ' ').trim()
  if (src === '') return ''
  const cut = /^[^。！？；]*[。！？；]?/.exec(src)
  const sentence = (cut ? cut[0] : src).trim()
  return sentence.length > max ? `${sentence.slice(0, max)}…` : sentence
}

/**
 * `B5-编程与DSH` → `编程与DSH`；没有前缀就原样返回。
 *
 * @param {string} name
 * @returns {string}
 */
function labelOf(name) {
  const matched = /^[A-Za-z]\d*-(.+)$/.exec(name)
  return matched ? matched[1] : name
}

/**
 * @param {import('node:fs').Dirent} entry
 * @returns {boolean}
 */
function usableDir(entry) {
  return entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.')
}

/**
 * 扫一棵树。任何一层读不动就跳过那一层，不打断整次扫描。
 *
 * @param {string} root
 * @returns {{ roots: object[], branches: object[], leaves: object[] }}
 */
function scanTree(root) {
  const roots = []
  const branches = []
  const leaves = []

  let domainDirs = []
  try {
    domainDirs = readdirSync(root, { withFileTypes: true }).filter(usableDir).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    return { roots, branches, leaves }
  }

  for (const domainDir of domainDirs) {
    const domainId = domainDir.name
    const domainPath = join(root, domainId)

    /** @type {object[]} */
    const children = []
    let branchDirs = []
    try {
      branchDirs = readdirSync(domainPath, { withFileTypes: true }).filter(usableDir).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      branchDirs = []
    }

    for (const branchDir of branchDirs) {
      const branchId = `${domainId}/${branchDir.name}`
      const branchPath = join(domainPath, branchDir.name)

      /** @type {object[]} */
      const skills = []
      let skillDirs = []
      try {
        skillDirs = readdirSync(branchPath, { withFileTypes: true }).filter(usableDir).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        skillDirs = []
      }

      for (const skillDir of skillDirs) {
        const skillPath = join(branchPath, skillDir.name)
        let raw = ''
        try {
          raw = readFileSync(join(skillPath, SKILL_FILE), 'utf8')
        } catch {
          continue // 这一层没有 SKILL.md：不是 skill，跳过。
        }
        const front = parseFrontmatter(raw)
        const name = typeof front.name === 'string' && front.name.trim() !== '' ? front.name.trim() : skillDir.name
        const description = typeof front.description === 'string' ? front.description.trim() : ''
        const leaf = {
          name,
          title: (typeof front.displayName === 'string' && front.displayName.trim() !== '') ? front.displayName.trim() : name,
          when: firstSentence(description),
          description,
          domain: domainId,
          branchId,
          path: `${branchId}/${skillDir.name}/${SKILL_FILE}`,
        }
        skills.push(leaf)
        leaves.push(leaf)
      }

      if (skills.length === 0) continue
      const branch = {
        id: branchId,
        label: labelOf(branchDir.name),
        domain: domainId,
        count: skills.length,
        skills,
      }
      children.push(branch)
      branches.push(branch)
    }

    if (children.length === 0) continue
    roots.push({
      id: domainId,
      label: labelOf(domainId),
      count: children.reduce((sum, branch) => sum + branch.count, 0),
      children,
    })
  }

  return { roots, branches, leaves }
}

/**
 * @param {{ tried?: string[], message?: string }} resolved
 * @returns {object}
 */
function emptyIndex(resolved) {
  return {
    ok: true,
    version: SKILLS_INDEX_VERSION,
    empty: true,
    root: '',
    source: 'none',
    scannedAt: 0,
    cached: false,
    tried: resolved.tried ?? [],
    roots: [],
    branches: [],
    leaves: [],
    message: resolved.message ?? 'skills 目录还是空的：先装几个 skill 再来选路。',
  }
}

/**
 * 读索引。默认吃缓存（60 秒 / 目录 mtime 变了就重扫）。
 *
 * @param {{ root?: string, env?: Record<string, string | undefined>, home?: string,
 *           now?: number, forceRefresh?: boolean }} [options]
 * @returns {object} 结构见文件头；扫不到时 ok:true + empty:true
 */
export function readSkillsIndex(options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const resolved = typeof options.root === 'string' && options.root !== ''
    ? { ok: true, root: options.root, source: 'explicit' }
    : resolveSkillsRoot({ env: options.env, home: options.home })

  if (!resolved.ok) return emptyIndex(resolved)

  let stamp = 0
  try {
    stamp = statSync(resolved.root).mtimeMs
  } catch {
    return emptyIndex({ tried: [resolved.root], message: `skills 目录读不动（${resolved.root}）。这一步先空着，不影响别的判定。` })
  }

  if (
    options.forceRefresh !== true
    && cache !== null
    && cache.root === resolved.root
    && cache.stamp === stamp
    && now - cache.at < CACHE_TTL_MS
  ) {
    return { ...cache.value, cached: true }
  }

  const scanned = scanTree(resolved.root)
  const skillCount = scanned.leaves.length
  const message = skillCount === 0
    ? `skills 目录在（${resolved.root}），但没扫到 SKILL.md：按 skills/<A|B>/<类别>/<skill>/SKILL.md 摆好再来选路。`
    : `skills 目录：${scanned.roots.map((root) => `${root.id} ${root.children.length} 个分支 / ${root.count} 个 skill`).join('；')}。先看目录，再决定走哪条。`

  const value = {
    ok: true,
    version: SKILLS_INDEX_VERSION,
    empty: skillCount === 0,
    root: resolved.root,
    source: resolved.source,
    scannedAt: now,
    cached: false,
    tried: [resolved.root],
    roots: scanned.roots,
    branches: scanned.branches,
    leaves: scanned.leaves,
    message,
  }

  cache = { root: resolved.root, stamp, at: now, value }
  return value
}
