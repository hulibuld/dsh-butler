/**
 * 测试框架自身的回归套件 —— 验「验收体系可不可信」。
 *
 * 为什么要单独守这一层：本仓库出过三次「测试绿但东西是坏的」，
 * 三次都不是业务代码错，是**判据本身有缺陷**：
 *
 *   1. 冒烟基线在两个文件各写一份（1136 / 1264 / 实际 1261），永久红
 *   2. `exit 77 = 跳过` 被验收当「通过」，最关键的验证长期没跑
 *   3. `parseSummary` 取第一个 `N/N 通过`，套件输出里有多个时取错数字
 *
 * 第 3 条是批判者审计抓到的，主控复现：输出 "27/27 通过 ... 19/20 通过" 时
 * 解析成 27/27 判绿，实际那个套件是失败的。
 *
 * 跑法：node tests/suite-harness.mjs
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')
const SMOKE = readFileSync(join(PKG, 'tests', 'smoke.mjs'), 'utf8')
const ACCEPT = readFileSync(join(PKG, 'scripts', 'verify', 'run-acceptance.mjs'), 'utf8')

let pass = 0
let fail = 0
const check = (name, ok, note = '') => {
  if (ok) { pass += 1; console.log('PASS  ' + name + (note ? '  —— ' + note : '')) }
  else { fail += 1; console.log('FAIL  ' + name + (note ? '  —— ' + note : '')) }
}

// ── ① parseSummary 必须取最后一个匹配 ──────────────────────────────
//
// 直接从 smoke.mjs 里把函数体抠出来跑，不复制一份实现 ——
// 复制一份的话，哪天 smoke.mjs 改回去了，这里仍然绿。

const fnMatch = /function parseSummary\(out\) \{([\s\S]*?)\n\}/.exec(SMOKE)
check('能从 smoke.mjs 里抠出 parseSummary', fnMatch !== null)

if (fnMatch !== null) {
  // 用 Function 构造，不 import（smoke.mjs 是脚本，import 会执行整个冒烟）
  const parseSummary = new Function('out', fnMatch[1])

  const cases = [
    ['单段正常', 'PASS a\n20/20 通过', 20, 20],
    ['前面有别的 N/N（会取错）', '27/27 通过\n19/20 通过', 19, 20],
    ['多套件汇总', '16/16 通过\n1282/1282 通过', 1282, 1282],
    ['无总结行', 'PASS a\nFAIL b\n', 0, 0],
  ]
  for (const [name, out, wantP, wantT] of cases) {
    const got = parseSummary(out)
    check('parseSummary 取对数字：' + name,
      got.passed === wantP && got.total === wantT,
      `解析 ${got.passed}/${got.total}，期望 ${wantP}/${wantT}`)
  }
}

check('parseSummary 源码里用的是 matchAll（取全部）而不是单次 exec',
  /matchAll/.test(fnMatch ? fnMatch[1] : ''))
check('parseSummary 取的是最后一个（all.length - 1）',
  /all\[all\.length - 1\]/.test(fnMatch ? fnMatch[1] : ''))

// ── ② 失败原因必须分开记，不许合成一个 boolean ─────────────────────

check('smoke 把「退出码非 0」单独标出来',
  /退出码非 0/.test(SMOKE))
check('smoke 把「没有总结行」单独标出来（最常见静默失败）',
  /没有总结行/.test(SMOKE))

// ── ③ 验收不许把「跳过」当「通过」 ───────────────────────────────

check('run-acceptance 对退出码 77 不再 return ok:true',
  !/if \(code === 77\) \{\s*return \{ ok: true/.test(ACCEPT),
  /if \(code === 77\)/.test(ACCEPT) ? '仍保留 77 分支但不判通过' : '没有 77 分支')
check('run-acceptance 把 skipped 单独统计，不混进通过数',
  /skipped/.test(ACCEPT) && /realPass/.test(ACCEPT))

// ── ④ 验收读冒烟必须先判「未全绿」 ────────────────────────────────

// 判据不能用字符位置：文件里注释也提到「未全绿」，位置比对会被注释干扰。
// 直接找那两条正则的**定义行**（notGreen 与 totalLine），比较它们的先后。
const notGreenAt = ACCEPT.search(/const notGreen = \/合计/)
const totalLineAt = ACCEPT.search(/const totalLine = \/合计/)
check('run-acceptance 先判「未全绿」再判「通过」（顺序反了就会把失败读成通过）',
  notGreenAt > 0 && totalLineAt > 0 && notGreenAt < totalLineAt,
  `notGreen@${notGreenAt} totalLine@${totalLineAt}`)
check('run-acceptance 不再回退到「最后一个 N/N 通过」当总数',
  !/all\.length > 0 \? all\[all\.length - 1\]/.test(ACCEPT))

console.log('')
console.log(`${pass}/${pass + fail} 通过`)
process.exit(fail === 0 ? 0 : 1)
