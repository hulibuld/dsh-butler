/**
 * 门禁规则表的变异探针（t27 交付的六条反向插桩，可复跑）。
 *
 * 跑法：node scripts/verify/gate-mutation-probe.mjs
 * 退出码：0 = 六条变异全部「该红的红了、不该红的还绿着」；1 = 有变异没被抓住。
 *
 * ── 为什么要有这个脚本 ──────────────────────────────────────────────
 *
 * 一个测试套件全绿，只能证明「在当前实现下断言成立」。它不能证明**这些断言
 * 有证伪能力** —— 一条恒真的断言（比如判了个永远为 true 的条件）在全绿里
 * 和一条好断言长得一模一样。变异测试就是把这个差别逼出来：故意把实现改坏，
 * 看断言会不会红。不红 = 这条断言是装饰。
 *
 * t27 的六条变异针对的是六种「门禁形同虚设」的具体形态，它们共同的特点是
 * **不会报错**：
 *   ① 短路挪到 judge 之后 —— 规则表的 deny 被 judge 的三处 allow 吃掉；
 *   ② verdict 恒 null —— 规则表装了、跑了、什么都不拦；
 *   ③ 配额恒放行 —— autoApprove 变成静默的全放行开关；
 *   ④ 脱敏短路 —— 凭据原文进审计文件；
 *   ⑤ 顺手写 settings.json —— 两条写入路径并存，没人知道哪份生效；
 *   ⑥ 往 options 加 audit 键 —— 越出「adjudicate-gate.js 只许两处改动」的边界。
 *
 * ── 为什么在副本上做，不在真仓上做 ──────────────────────────────────
 *
 * 变异测试的本质是「把代码改坏再跑」。在真仓上做，任何一次中途崩溃（断言写错、
 * 进程被杀、磁盘满）都会把仓库留在**被改坏的状态**，而那个状态看起来完全正常
 * —— 源码多了或少了一行，git status 会显示，但没人保证有人去看。
 *
 * 所以这里把 `src/` 与 `suite-gate.mjs` 复制到临时目录，在副本上改、在副本上跑。
 * 真仓一个字节都不参与，脚本崩了也不留痕迹。代价是每条变异要重新复制一棵树
 * （约几 MB），换来的是「这个脚本无论怎么失败都不会破坏仓库」。
 *
 * ── 判据为什么要「一条红 + 一条绿」两边都看 ────────────────────────
 *
 * 只断言「目标断言红了」是不够的：如果替换把文件改出了语法错误，**所有**断言
 * 都会红 —— 那也满足「目标红了」，但什么都没证明（它只证明了 JS 解析器工作）。
 * 所以每条变异都同时要求：① 指定的那几条断言红；② 一条与本次变异无关的断言
 * 仍然绿。后者证明副本还能正常跑，前面的红是真的由这条变异引起的。
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const PKG = join(here, '..', '..')

/** 与本次变异无关、用来证明「副本还能正常跑」的那条断言。 */
const CONTROL_ASSERTION = '判定表第 1 行'

/**
 * 六条变异。
 *
 * 每条的字段：
 *   file      相对 PKG 的路径
 *   find/repl 字面替换（find 必须恰好出现一次，否则脚本自己报错）
 *   moveBlock 可选：把一段从 A 挪到 B（m1 专用，字面替换表达不了「挪动」）
 *   expectRed 必须变红的断言名子串（至少一条命中即可，全部列出便于阅读）
 */
const MUTATIONS = [
  {
    id: 'm1',
    name: '把规则表短路挪到 judge() 之后（接错位置）',
    file: 'src/effects/adjudicate-gate.js',
    moveBlock: {
      from: '      // ── 规则表硬闸（在 judge() 之前）',
      to: '      let decision\n',
      before: '      const mapped = toPreToolDecision(decision)\n',
    },
    expectRed: [
      '投毒指纹：规则表命中时不出现 judge 抛错的专属文案',
      '静态防回退：规则表的 deny 返回行在 judge 调用行之前',
      '边界：规则表短路在 judge 之前',
    ],
  },
  {
    id: 'm2',
    name: '规则表结论恒为 null（装了、跑了、什么都不拦）',
    file: 'src/effects/adjudicate-gate.js',
    find: 'if (gateTable !== null) verdict = gateTable.check({ name: input.action, arguments: input.context }, exec)',
    repl: 'if (gateTable !== null) verdict = null',
    expectRed: [
      '投毒指纹：规则表命中时不出现 judge 抛错的专属文案',
      '硬闸：deny 的 reason 等于规则表原文',
    ],
  },
  {
    id: 'm3',
    name: '配额恒放行（autoApprove 变成静默全放行开关）',
    file: 'src/gate/quota.js',
    find: 'return { allowed: bucket.count <= limit, used: bucket.count, limit, resetAt: bucket.resetAt }',
    repl: 'return { allowed: true, used: bucket.count, limit, resetAt: bucket.resetAt }',
    expectRed: [
      '配额：前 N 次放行，第 N+1 次拒绝',
      '配额端到端：autoApprove 命中时前 N 次 allow、第 N+1 次转 ask',
    ],
  },
  {
    id: 'm4',
    name: '审计脱敏短路（凭据原文进盘）',
    file: 'src/gate/audit.js',
    find: '  const redacted = redact(text)',
    repl: '  const redacted = text',
    expectRed: [
      '脱敏端到端：参数摘要里原文不出现',
      '审计真实现：落盘内容里凭据原文不出现',
    ],
  },
  {
    id: 'm5',
    name: '落盘时顺手写 settings.json（两条写入路径并存）',
    file: 'src/gate/store.js',
    find: '      withLock(dirname(path), () => atomicWriteJson(path, payload))',
    repl: '      withLock(dirname(path), () => atomicWriteJson(path, payload))\n      writeFileSync(join(dirname(path), \'settings.json\'), JSON.stringify({ gate: config }), \'utf8\')',
    alsoFind: "import { mkdirSync, readFileSync } from 'node:fs'",
    alsoRepl: "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'",
    expectRed: [
      '落盘：settings.json 的字节一个都没变',
      '落盘：store.js 的**代码**（不含注释）不引用 writeSettings',
    ],
  },
  {
    id: 'm6',
    name: '往 createAdjudicateGate 的 options 里加 audit 键（越出「只许两处」）',
    file: 'src/effects/adjudicate-gate.js',
    find: '  const judgeFn = options && typeof options.judge === \'function\' ? options.judge : judge',
    repl: '  const judgeFn = options && typeof options.judge === \'function\' ? options.judge : judge\n  const _audit = options && options.audit\n  const _root = options && options.workOrderRoot',
    expectRed: [
      '边界（验收4）：没有新增 options.workOrderRoot / options.audit',
    ],
  },
]

/**
 * 造一个干净的副本：只复制 src/ 与 tests/suite-gate.mjs，够 suite-gate 跑起来。
 *
 * 目录层级必须与真仓一致（副本/tests/suite-gate.mjs + 副本/src/…）：
 * 套件内部全是 `../src/xxx.js` 这种相对路径，把套件平铺到根目录会让所有 import
 * 解析到副本之外，报 ERR_MODULE_NOT_FOUND —— 而那会被误读成「变异把树改崩了」。
 * 这一条实测踩过：平铺时基线直接崩，七项全红。
 */
function makeCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'gate-probe-'))
  cpSync(join(PKG, 'src'), join(dir, 'src'), { recursive: true })
  cpSync(join(PKG, 'tests', 'suite-gate.mjs'), join(dir, 'tests', 'suite-gate.mjs'))
  return dir
}

/** 跑副本里的套件，返回 { passed, total, failedNames }。 */
function runSuite(dir) {
  let out = ''
  try {
    out = execFileSync(process.execPath, [join(dir, 'tests', 'suite-gate.mjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    })
  } catch (error) {
    // 套件有失败时退出码非 0，输出在 stdout 里
    out = `${error && error.stdout ? error.stdout : ''}${error && error.stderr ? error.stderr : ''}`
  }
  const failedNames = out
    .split('\n')
    .filter((line) => line.startsWith('FAIL  '))
    .map((line) => line.slice('FAIL  '.length).split(' — ')[0].trim())
  const summary = out.match(/(\d+)\/(\d+) 通过/)
  return {
    passed: summary ? Number(summary[1]) : 0,
    total: summary ? Number(summary[2]) : 0,
    failedNames,
    crashed: out.includes('SMOKE CRASH') || !summary,
  }
}

/** 施加一条变异。返回 null 表示成功，否则返回错误文案（find 没命中、命中多次等）。 */
function applyMutation(dir, mutation) {
  const path = join(dir, mutation.file)
  let source
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    return `读不到 ${mutation.file}：${error instanceof Error ? error.message : String(error)}`
  }

  if (mutation.moveBlock) {
    const { from, to, before } = mutation.moveBlock
    const start = source.indexOf(from)
    const end = source.indexOf(to)
    if (start < 0) return `找不到起始锚点：${from}`
    if (end < 0) return `找不到结束锚点：${to}`
    if (source.indexOf(before) < 0) return `找不到落点：${before}`
    const block = source.slice(start, end)
    const without = source.slice(0, start) + source.slice(end)
    writeFileSync(path, without.replace(before, block + before), 'utf8')
    return null
  }

  const count = source.split(mutation.find).length - 1
  if (count !== 1) return `find 命中 ${count} 次（必须恰好 1 次）：${mutation.find.slice(0, 60)}`
  let next = source.replace(mutation.find, mutation.repl)
  if (mutation.alsoFind) {
    const alsoCount = next.split(mutation.alsoFind).length - 1
    if (alsoCount !== 1) return `alsoFind 命中 ${alsoCount} 次：${mutation.alsoFind}`
    next = next.replace(mutation.alsoFind, mutation.alsoRepl)
  }
  writeFileSync(path, next, 'utf8')
  return null
}

function main() {
  const results = []
  let failed = 0

  // ── 基线：未经插桩的副本必须全绿 ──
  // 这一步不能省：如果「干净副本」本身就跑不过，后面所有「变红了」都无意义
  // （红的可能是环境问题，不是变异）。
  const baselineDir = makeCopy()
  let baseline
  try {
    baseline = runSuite(baselineDir)
  } finally {
    rmSync(baselineDir, { recursive: true, force: true })
  }
  const baselineOk = !baseline.crashed && baseline.failedNames.length === 0 && baseline.passed > 0
  results.push({
    ok: baselineOk,
    line: baselineOk
      ? `[基线] ${baseline.total} 条全绿 —— 干净副本可跑（后续「变红」才有意义）`
      : `[基线] 干净副本就没跑通：${baseline.crashed ? '崩溃' : `${baseline.failedNames.length} 条红`} —— 后面所有结论作废`,
  })
  if (!baselineOk) failed += 1

  // ── 逐条变异 ──
  for (const mutation of MUTATIONS) {
    const dir = makeCopy()
    let outcome
    try {
      const applyError = applyMutation(dir, mutation)
      if (applyError !== null) {
        outcome = { ok: false, line: `[${mutation.id}] ${mutation.name}\n       ✗ 变异没打上：${applyError}` }
      } else {
        const result = runSuite(dir)
        const caught = mutation.expectRed.filter((needle) => result.failedNames.some((name) => name.includes(needle)))
        const controlGreen = !result.failedNames.some((name) => name.includes(CONTROL_ASSERTION))
        const crashedClean = !result.crashed
        const line = [
          `[${mutation.id}] ${mutation.name}`,
          `       实测：${result.total - result.failedNames.length}/${result.total} 通过，${result.failedNames.length} 条红`,
          `       抓住 ${caught.length}/${mutation.expectRed.length} 条目标断言${caught.length > 0 ? `：${caught.map((item) => `「${item}」`).join('、')}` : ''}`,
          `       对照断言「${CONTROL_ASSERTION}」仍绿 = ${controlGreen ? '是' : '**否**'}`,
        ]
        const ok = caught.length > 0 && controlGreen && crashedClean
        if (!crashedClean) line.push('       ✗ 变异把副本改崩了（语法错？）—— 这样的「红」不算抓住')
        else if (!controlGreen) line.push('       ✗ 对照断言也红了 —— 说明整棵树都坏了，不是这条变异引起的')
        else if (caught.length === 0) line.push('       ✗ 没有一条目标断言变红：这条变异是**活的**（说明对应断言挡不住它）')
        else line.push('       ✓ 该红的红了，不该红的还绿着')
        outcome = { ok, line: line.join('\n') }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    if (!outcome.ok) failed += 1
    results.push(outcome)
  }

  for (const item of results) console.log(item.line)
  const caught = results.length - failed
  console.log(`\n${caught}/${results.length} 项通过${failed ? `，${failed} 项失败（有变异没被断言挡住）` : '：六条变异全部被抓住'}`)
  process.exit(failed === 0 ? 0 : 1)
}

main()
