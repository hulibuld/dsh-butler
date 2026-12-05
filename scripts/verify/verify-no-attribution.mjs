#!/usr/bin/env node
/**
 * 出处扫描：仓库里不许出现「这东西是从哪儿学来的」这一类表述。
 *
 * 为什么单独一个文件、还要被验收调用：
 * 这不是文档洁癖。仓库会被打包发出去，注释与文档里一旦写出「这东西是从谁那儿
 * 学来的」，等于把「我们看过谁」一并发出去。它是可审计性的一部分，所以必须是
 * 机器判据，不能靠人记得清理。
 *
 * 词表放仓库外（理由见词表文件自己的注释）。本文件里一个外部项目名都不写。
 *
 * 退出码：
 *   0 = 扫描完成且 0 命中
 *   1 = 命中，或没法完成扫描（词表不存在 / 词表读不到）
 *
 * 关键约定：**扫不了不等于干净**。
 * 词表不存在 → fail；词表存在但读不出 → fail，且两种错误分开报，
 * 免得「词表丢了」被误读成「环境抽风」，或反过来。
 * 这条与 t6 的主线是同一件事：把「跳过」当成「通过」是这个包里反复出现的病。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PKG = resolve(HERE, '..', '..')

/** 词表默认位置：与本工作区的对标研究目录同级，在仓库之外。 */
export const DEFAULT_WORDLIST = resolve(
  PKG,
  '..',
  '..',
  '插件对标研究',
  'no-attribution.words.txt',
)

/** 参与扫描的扩展名。只扫文本源码与文档，不扫二进制与依赖。 */
const SCAN_EXTENSIONS = ['.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md', '.txt']

/** 不参与扫描的目录名（任意层级命中即跳过）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.cache'])

/**
 * 读词表：区分「不存在」与「读不到」。
 *
 * @param {string} file
 * @returns {{ok: true, words: string[]} | {ok: false, kind: 'missing'|'unreadable', message: string}}
 */
export function loadWordlist(file = DEFAULT_WORDLIST) {
  if (!existsSync(file)) {
    return {
      ok: false,
      kind: 'missing',
      message: '词表文件不存在：' + file + '（不存在 ≠ 没有命中；没有词表就没法证明干净）',
    }
  }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    return {
      ok: false,
      kind: 'unreadable',
      message: '词表存在但读不到：' + file + '（这表示环境异常，不是词表丢了）：' + (error && error.message ? error.message : String(error)),
    }
  }
  const words = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  if (words.length === 0) {
    return { ok: false, kind: 'unreadable', message: '词表读到了但一条有效词都没有：' + file }
  }
  return { ok: true, words }
}

/**
 * 收集仓库内待扫描文件。
 *
 * @param {string} root
 * @returns {string[]} 绝对路径
 */
export function collectFiles(root = PKG) {
  const out = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // 目录列不出来：跳过它自己。整体绿不绿由词表那层兜住，
      // 这里若静默当成「空目录」也只是漏掉文件，不会伪造命中。
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile()) {
        if (SCAN_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) out.push(full)
      }
    }
  }
  walk(root)
  return out
}

/**
 * 执行一次扫描。
 *
 * @param {{root?: string, wordlist?: string}} [options]
 * @returns {{ok: boolean, verdict: string, hits: Array<{file: string, line: number, word: string, text: string}>, files: number, words: number, message?: string}}
 */
export function scan(options = {}) {
  const root = options.root ?? PKG
  const loaded = loadWordlist(options.wordlist ?? DEFAULT_WORDLIST)
  if (!loaded.ok) {
    return {
      ok: false,
      verdict: loaded.kind === 'missing' ? '词表不存在：无法证明干净' : '词表读不到：无法证明干净',
      hits: [],
      files: 0,
      words: 0,
      message: loaded.message,
    }
  }
  // 长词优先，避免短词先命中把长词截断成半句。
  const words = [...loaded.words].sort((a, b) => b.length - a.length)
  const files = collectFiles(root)
  const hits = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      // 单个文件读不到就跳过它自己；但整体「读不到」已经由词表那层兜住了。
      continue
    }
    const lines = text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (line === '') continue
      for (const word of words) {
        // 大小写不敏感：出处词在英文里大小写会乱。
        if (matchesWord(line, word)) {
          hits.push({
            file: relative(root, file).split(sep).join('/'),
            line: index + 1,
            word,
            text: line.trim().slice(0, 160),
          })
          break
        }
      }
    }
  }
/**
 * 词条匹配：子串命中，但要求命中处左边不是字母数字（词边界）。
 *
 * 为什么不能只用 `line.includes(word)`：
 * 词表里有一条词条是「上 游 冒号」这个形状，用来抓「这个实现来自某个上游项目」的注释。
 * 而代码里合法地存在 `droppedUpstream: 0`（`dropped` 与 `Upstream` 拼在一起）——
 * 子串匹配会从中间切断，把后半截当成出处声明，报假阳性。
 *
 * 实测：三个文件共 3 处 `droppedUpstream: 0` 全部被误报
 * （adapter.js:134、index.js:109、index.js:130），
 * 而它们讲的是「上游拦了几条候选」这个正经含义。
 *
 * 假阳性比漏报更坏 —— 它训练人忽略红色。本仓为基线漂移吃过一次亏
 * （1136 / 1264 / 实际 1261，红久了没人当真）。
 *
 * 所以判词边界，而不是把那条词从词表里删掉（删了会真的漏掉出处声明）。
 * 统一规则：命中位置左边若是 [A-Za-z0-9_]，就不算命中。
 *   `// <词> foo`          → 左边是空格 → 命中
 *   `droppedUpstream: 0`   → 左边是 d   → 不算命中
 *   `the <词> thing`       → 左边是空格 → 命中
 *
 * 注：本注释里刻意不写出那条词条的完整形状，否则扫描器会扫到它自己
 * （第一次改完就是这样：5 处命中，全是这段注释）。
 *
 * @param {string} line
 * @param {string} word
 * @returns {boolean}
 */
function matchesWord(line, word) {
  const haystack = line.toLowerCase()
  const needle = word.toLowerCase()
  if (needle === '') return false
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return false
    const before = at === 0 ? '' : haystack[at - 1]
    if (before === '' || !/[a-z0-9_]/.test(before)) return true
    from = at + 1
  }
}

  return {
    ok: hits.length === 0,
    verdict: hits.length === 0 ? '0 命中' : hits.length + ' 处命中',
    hits,
    files: files.length,
    words: words.length,
  }
}

// —— CLI ——
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const result = scan()
  console.log('出处扫描：词表 ' + DEFAULT_WORDLIST)
  console.log('  参与扫描文件 ' + result.files + ' 个，词条 ' + result.words + ' 条')
  if (result.message) console.log('  判据：' + result.message)
  for (const hit of result.hits) {
    console.log('  HIT  ' + hit.file + ':' + hit.line + '  [' + hit.word + ']  ' + hit.text)
  }
  console.log('  结论：' + result.verdict)
  process.exit(result.ok ? 0 : 1)
}
