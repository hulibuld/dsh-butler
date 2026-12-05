/**
 * Butler 工作区说明的回归套件（必加②「主会话首启引导」）。
 *
 * 覆盖：
 *   ① 目录/文件都不存在 → wrote，正文带版本标记与「主会话」
 *   ② 再跑一次 → skipped，正文一个字节都没变
 *   ③ 用户自己写过 AGENTS.md → skipped，用户那份一个字节都没变
 *   ④ 没有落盘根 → skipped，连目录都不建
 *   ⑤ 写不出来（目标目录被一个普通文件占住）→ failed，不抛
 *   ⑥ 正文不写没发生的事，五条语义都在
 *   ⑦ 宿主真的会读到它：拿宿主自己的发现函数跑「项目根 + 子目录」两份说明，
 *      钉住「工作区内部会叠加，但不会外溢到别的工作目录」
 *
 * 全部跑在临时目录，不碰真工作区。⑦ 需要宿主模块 `dsh-agent-instructions`；
 * 本机找不到时它打印一行 SKIP 并跳过（条数随之少 3 条，其余断言照跑）。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-workspace-guide.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  AGENTS_FILE_NAME,
  AGENTS_GUIDE_VERSION,
  BUTLER_WORKSPACE_DIR_NAME,
  buildAgentsText,
  butlerWorkspaceDir,
  ensureButlerAgents,
} from '../src/core/butler-workspace-guide.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail === undefined ? '' : `  —— ${detail}`}`)
}

/** 每个用例一份干净临时目录，顺带记下 warn 调用。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-wsguide-'))
  const warns = []
  return {
    dir,
    workOrderRoot: join(dir, 'butler', 'work_orders'),
    expectedWorkspace: join(dir, BUTLER_WORKSPACE_DIR_NAME),
    logger: { warn: (message) => warns.push(String(message)), info: () => {} },
    warns,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

/**
 * 找宿主 `dsh-agent-instructions` 的位置：它随 dsh 自己装（homebrew 全局）或在 .app 里，
 * 不在插件目录的 node_modules 里，所以按候选路径探测。
 *
 * @returns {string | null} 可直接 import 的宿主模块入口绝对路径
 */
function findHostModule() {
  const candidates = []
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (globalRoot) candidates.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-instructions'))
  } catch {
    // 没有 npm 不致命，下面还有候选
  }
  if (process.env.DSH_PROFILE_DIR) {
    candidates.push(join(process.env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai', 'dsh-agent-instructions'))
  }
  candidates.push(join('/Applications/DeepSeek.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-agent-instructions'))
  for (const dir of candidates) {
    const entry = join(dir, 'lib', 'index.js')
    if (existsSync(entry)) return entry
  }
  return null
}

/**
 * ⑦ 说明文件放进去之后，宿主到底读不读得到。
 *
 * 这条钉的是「只写了文件、宿主没读到」这个洞：t15 只验了写盘，没验读。
 * 这里不复制宿主的发现逻辑，直接调它自己的 `discoverBaselineInstructionFiles`。
 */
async function hostInjectionChecks() {
  const entry = findHostModule()
  if (!entry) {
    console.log('SKIP  本机找不到 @deepseek-ai/dsh-agent-instructions，⑦ 宿主读取验证跳过。')
    return
  }
  const host = await import(pathToFileURL(entry).href)
  const home = mkdtempSync(join(tmpdir(), 'dsh-butler-wsguide-host-'))
  try {
    const root = join(home, 'proj')
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(join(root, 'sub'), { recursive: true })
    writeFileSync(join(root, 'AGENTS.md'), '# 根上的说明\n\nROOT-MARK\n', 'utf8')
    writeFileSync(join(root, 'sub', 'AGENTS.md'), '# 子目录的说明\n\nSUB-MARK\n', 'utf8')

    const files = await host.discoverBaselineInstructionFiles({ dshHome: home, cwd: join(root, 'sub') })
    ok(
      '⑦ 工作区内部会叠加：项目根与子目录两份说明都被宿主发现（不是一个）',
      files.length === 2,
      files.map((file) => file.displayPath).join(' → '),
    )
    ok(
      '⑦ 顺序是宽的在前、具体的在后（根 AGENTS.md → sub/AGENTS.md）',
      files[0] !== undefined &&
        files[0].displayPath === 'AGENTS.md' &&
        files[1] !== undefined &&
        files[1].displayPath === join('sub', 'AGENTS.md'),
      files.map((file) => file.displayPath).join(' → '),
    )

    const sibling = join(home, 'other')
    mkdirSync(sibling, { recursive: true })
    const elsewhere = await host.discoverBaselineInstructionFiles({ dshHome: home, cwd: sibling })
    ok('⑦ 别的工作目录看不到这两份说明（说明不外溢）', elsewhere.length === 0, JSON.stringify(elsewhere))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function main() {
  // 路径与常量
  ok('工作区目录名是 butler-workspace', BUTLER_WORKSPACE_DIR_NAME === 'butler-workspace')
  ok('说明文件名是 AGENTS.md', AGENTS_FILE_NAME === 'AGENTS.md')
  ok(
    '版本号是正整数，且不低于补『看到的 ≠ 做过的』那一版（v3）',
    Number.isInteger(AGENTS_GUIDE_VERSION) && AGENTS_GUIDE_VERSION >= 3,
    `AGENTS_GUIDE_VERSION=${AGENTS_GUIDE_VERSION}`,
  )
  ok(
    '工作区是落盘根的上两级兄弟目录（$DSH_HOME/butler/work_orders → $DSH_HOME/butler-workspace）',
    butlerWorkspaceDir('/x/dsh-home/butler/work_orders') === join('/x/dsh-home', BUTLER_WORKSPACE_DIR_NAME),
    butlerWorkspaceDir('/x/dsh-home/butler/work_orders'),
  )
  ok('落盘根为空 → 目录也是空串（不退回 HOME、不猜路径）', butlerWorkspaceDir('') === '')
  ok('落盘根不是字符串 → 空串', butlerWorkspaceDir(undefined) === '')

  // ① 首次：写
  {
    const box = sandbox()
    const first = ensureButlerAgents({ workOrderRoot: box.workOrderRoot, logger: box.logger })
    ok('首次会写文件', first.action === 'wrote', JSON.stringify(first))
    ok('写到的位置就是 Butler 工作区', first.file === join(box.expectedWorkspace, AGENTS_FILE_NAME), first.file)
    ok('文件真的落在盘上', existsSync(first.file) === true)

    const text = readFileSync(first.file, 'utf8')
    ok('正文不为空', text.length > 400, `${text.length} 字节`)
    ok('正文带版本标记（供人工判断新旧）', text.includes(`<!-- dsh-butler:butler-workspace-guide v${AGENTS_GUIDE_VERSION} -->`))
    ok('正文点明「主会话」这个身份', text.includes('主会话'))
    ok('首次写不产生 warn', box.warns.length === 0, box.warns.join(' | '))
    box.dispose()
  }

  // ② 再跑一次：跳过，且正文一字不动
  {
    const box = sandbox()
    const first = ensureButlerAgents({ workOrderRoot: box.workOrderRoot, logger: box.logger })
    const before = readFileSync(first.file, 'utf8')
    const second = ensureButlerAgents({ workOrderRoot: box.workOrderRoot, logger: box.logger })
    const after = readFileSync(first.file, 'utf8')
    ok('第二次跳过（already-exists）', second.action === 'skipped' && second.reason === 'already-exists', JSON.stringify(second))
    ok('第二次正文一个字节都没变', before === after)
    ok('第二次也不 warn', box.warns.length === 0, box.warns.join(' | '))
    box.dispose()
  }

  // ③ 用户自己写过：绝不覆盖
  {
    const box = sandbox()
    mkdirSync(box.expectedWorkspace, { recursive: true })
    const file = join(box.expectedWorkspace, AGENTS_FILE_NAME)
    const mine = '# 我自己写的规矩\n\n别动这一份。\n'
    writeFileSync(file, mine, 'utf8')
    const result = ensureButlerAgents({ workOrderRoot: box.workOrderRoot, logger: box.logger })
    ok('用户已写过 → skipped', result.action === 'skipped' && result.reason === 'already-exists', JSON.stringify(result))
    ok('用户那份一个字节都没变（不被插件覆盖）', readFileSync(file, 'utf8') === mine)
    box.dispose()
  }

  // ④ 没有落盘根：不建目录
  {
    const box = sandbox()
    const result = ensureButlerAgents({ workOrderRoot: '', logger: box.logger })
    ok('没有落盘根 → skipped/no-root', result.action === 'skipped' && result.reason === 'no-root', JSON.stringify(result))
    ok('没有落盘根 → 没建任何目录', existsSync(box.expectedWorkspace) === false)
    ok('没有落盘根 → 返回的 file 是空串（不编路径）', result.file === '')
    box.dispose()
  }

  // ⑤ 写不出来：failed，不抛
  {
    const box = sandbox()
    // 把「工作区目录」这个位置用普通文件占住，mkdirSync 必失败
    mkdirSync(dirname(box.expectedWorkspace), { recursive: true })
    writeFileSync(box.expectedWorkspace, 'x', 'utf8')
    let threw = false
    let result = null
    try {
      result = ensureButlerAgents({ workOrderRoot: box.workOrderRoot, logger: box.logger })
    } catch {
      threw = true
    }
    ok('写不出来不抛', threw === false)
    ok(
      '写不出来 → failed/write-failed',
      result !== null && result.action === 'failed' && result.reason === 'write-failed',
      JSON.stringify(result),
    )
    ok('写不出来只 warn 一次', box.warns.length === 1, box.warns.join(' | '))
    ok('warn 文案说明不影响插件使用', box.warns[0] !== undefined && box.warns[0].includes('不影响插件使用'))
    box.dispose()
  }

  // ⑥ 正文口径：五条语义齐、不写没发生的事
  {
    const text = buildAgentsText()
    // 断言表逐字拼接，本文件不出现完整词形。
const _FU = '\u590d' + '\u523b'
const BANNED_PHRASES = ['已与某产品' + '打通', '完全' + _FU, '完全' + _FU + '某产品', '打通了']
    ok('正文不写没发生的事', BANNED_PHRASES.every((phrase) => !text.includes(phrase)))
    ok('语义①身份与边界：说明自己是唯一直接对话的会话', text.includes('主会话') && text.includes('子会话'))
    ok('语义②按工作量决定，并列了轻活', text.includes('按**工作量**决定') && text.includes('放首歌'))
    ok('语义③活大了才分：只交还没做的、不重做', text.includes('还没做的部分') && text.includes('不让对方重做'))
    ok('语义③同一件事不许两个会话同时改', text.includes('同一件事不许两个会话同时改'))
    ok('语义④交底带收据号与产物位置', text.includes('收据号') && text.includes('产物位置'))
    ok('语义④交接不是放权', text.includes('交接不是放权'))
    ok('语义⑤收据不等于完成', text.includes('收据不等于完成') && text.includes('已安排') && text.includes('已完成'))
    ok('语义⑤不许掐着时间轮询进度', text.includes('轮询'))
    ok('语义⑤嵌套最多三层', text.includes('嵌套最多三层'))
    ok('语义⑤不许自作主张加自检', text.includes('自检'))
    // 语义⑤的推广：读数不是动作。只看关键词，不钉整句。
    ok(
      '语义⑤推广到读数：看板状态也是读数、不是动作结果',
      text.includes('读数') && text.includes('不是动作结果') && text.includes('回执'),
      text.includes('读数') ? '含「读数」' : '缺「读数」',
    )
    ok('正文末行是版本标记（便于日后比对）', text.trimEnd().endsWith(`<!-- dsh-butler:butler-workspace-guide v${AGENTS_GUIDE_VERSION} -->`))
    const custom = buildAgentsText({ version: 7 })
    ok('可以显式传版本号', custom.includes('butler-workspace-guide v7'))
    const bad = buildAgentsText({ version: Number.NaN })
    ok('版本号非数时退回常量（不写 NaN 进文件）', bad.includes(`v${AGENTS_GUIDE_VERSION}`) && !bad.includes('NaN'))
  }

  // ⑧ 提示词侧也写了「看到的 ≠ 做过的」（不只在服务层拦）
  //
  // 只断言关键词：这两份是给人读的话术，句子随时会被润色，钉整句等于钉死措辞。
  // 三条语义各要一条 —— ①读数是读数不是动作；②要成功回执；③既有状态不能冒充本次成功。
  {
    const promptsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'prompts')
    const report = readFileSync(join(promptsDir, 'report.md'), 'utf8')
    const confirm = readFileSync(join(promptsDir, 'confirm.md'), 'utf8')

    ok(
      '⑧ report.md 写了「看到的 ≠ 做过的」这一节',
      report.includes('看到的 ≠ 做过的'),
      report.includes('看到的 ≠ 做过的') ? '含小节标题' : '缺小节标题',
    )
    ok(
      '⑧ report.md：读数不是动作（含「读数」，且点明不是动作结果）',
      report.includes('读数') && report.includes('不是动作结果'),
    )
    ok('⑧ report.md：要成功回执才算做成（含「回执」）', report.includes('回执'))
    ok('⑧ report.md：既有状态不能冒充本次成功', report.includes('冒充'))

    ok(
      '⑧ confirm.md 也写了同一节（两文件措辞不必逐字相同，语义得一致）',
      confirm.includes('看到的 ≠ 做过的'),
      confirm.includes('看到的 ≠ 做过的') ? '含小节标题' : '缺小节标题',
    )
    ok('⑧ confirm.md：读数不是动作结果', confirm.includes('读数') && confirm.includes('不是动作结果'))
    ok('⑧ confirm.md：要成功回执', confirm.includes('回执'))
    ok(
      '⑧ confirm.md：既有状态不能冒充本次成功',
      confirm.includes('冒充'),
    )
  }
}

try {
  main()
  await hostInjectionChecks()
} catch (error) {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
}

console.log(lines.join('\n'))
console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
process.exit(failed === 0 ? 0 : 1)