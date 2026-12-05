/**
 * 链清单的**渲染器** —— 帮助文本与 README 共用同一份，这是「三处逐字一致」的机制。
 * 为什么不是"到处抄一遍表再靠人对齐"：那张表以前抄过三份（帮助、README、src/index.js 文件头），
 * 每加一条链就有三处要改，而漏改一处不会报错 —— 用户看到的帮助里没有这条链，
 * 于是他会以为插件不支持。这类偏差只要靠人记，就一定会漂。
 * 现在只有一份数据（src/services/router.js 的 ALL_ROUTES），两处渲染（本文件的两个函数），
 * 而 `tests/suite-im.mjs` 会把 README 里那几行**逐字**比回 `renderReadmeChainTable()`。
 * 于是"README 没跟着改"这件事会红，而不是等用户来报。
 * 两个函数各有各的形状，但都从 `chainRows()` 取数：
 *   - `renderHelpChainSection()`：给人读的命令行帮助（缩进 + 说明行）
 *   - `renderReadmeChainTable()`：Markdown 表格（README 用）
 */

import { ALL_ROUTES } from './router.js'

/**
 * 规范化的链清单。**顺序即优先级**，与判定函数看表的顺序是同一个。
 * @returns {Array<{chain: string, skill: string, produce: string, sideEffect: string, examples: string[]}>}
 */
export function chainRows() {
  return ALL_ROUTES.map((route) => ({
    chain: route.chain,
    skill: route.skill,
    produce: route.produce,
    sideEffect: route.sideEffect,
    examples: Array.isArray(route.examples) ? [...route.examples] : [],
  }))
}

/** 副作用的中文说法。README 与帮助都从这里取，不各自翻译一遍。 */
export const SIDE_EFFECT_LABELS = Object.freeze({
  none: '无',
  draft: '草稿',
  irreversible: '不可逆',
})

/**
 * 命令行帮助里那一段。行形状与 renderHelp 里原来那段逐字相同，
 * 所以把它换出来不会改变任何既有断言看到的字符串。
 * @returns {string[]}
 */
export function renderHelpChainSection() {
  const lines = []
  for (const route of ALL_ROUTES) {
    lines.push('')
    lines.push(`  ${route.chain}   [${route.sideEffect}]`)
    lines.push(`    你说：${(route.examples || []).join(' / ') || route.keywords.slice(0, 3).join(' / ')}`)
    // skill 为空串的链不写"走："那一段 —— 空名字的 skill 不存在，
    // 写上去只会让人去找一个加载不了的东西。
    lines.push(route.skill === ''
      ? '    走：（不加载 skill）    产出：' + route.produce
      : `    走：${route.skill}    产出：${route.produce}`)
  }
  return lines
}

/**
 * README 里那张表（只含表体，不含表头 —— 表头是固定的四列名）。
 * 单元格里的 `|` 会被转义，否则一行表格会在管道符处断开。
 * @returns {string[]}
 */
export function renderReadmeChainTable() {
  return ALL_ROUTES.map((route) => {
    const cell = (value) => String(value ?? '').replace(/\|/g, '\\|')
    const what = (route.examples || [])[0] || route.keywords.slice(0, 2).join(' / ')
    const where = route.skill === '' ? '（不加载 skill，当场判）' : `\`${route.skill}\``
    return `| ${cell(what)} | \`${route.chain}\` | ${cell(route.produce)} | ${SIDE_EFFECT_LABELS[route.sideEffect] ?? route.sideEffect} | ${where} |`
  })
}

/** README 那张表的表头。与上一条函数配套。 */
export const README_CHAIN_HEADER = Object.freeze([
  '| 你说什么 | 走哪条 | 产出 | 副作用 | 加载 |',
  '| --- | --- | --- | --- | --- |',
])
