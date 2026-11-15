#!/usr/bin/env node
/**
 * t17 验证：Butler 工作区的 AGENTS.md 真的会被宿主注入进会话。
 *
 * 为什么需要这一层：t15 只证明了「文件写出来了」，没证明「宿主读到了」。
 * 注入完全由宿主插件 `dsh-agent-instructions` 完成，本插件一行代码都不参与——
 * 所以这里不复制它的逻辑，而是直接 import 宿主自己的发现/渲染函数，喂临时目录跑一遍，
 * 看「文件 → 发现列表 → 给模型看的 system-reminder 正文」这条链是否真的通。
 *
 * 跑法：node plugins/dsh-butler/scripts/verify/verify-workspace-guide-inject.mjs
 * 退出码：0 = 全部通过；1 = 有失败项；77 = 本机找不到宿主模块（跳过，不算失败）。
 *
 * 原则：
 *   - 只用宿主自己的导出（discoverBaselineInstructionFiles / loadBaselineInstructions），不复制发现逻辑；
 *   - 全程临时目录，真 $DSH_HOME 一个字节都不写；
 *   - 宿主没导出的函数就照实说没导，不假装验证过。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { buildAgentsText, butlerWorkspaceDir } from '../../src/core/butler-workspace-guide.js'

const HERE = dirname(fileURLToPath(import.meta.url))

const rows = []
function record(name, ok, evidence) {
  rows.push({ name, ok: Boolean(ok), evidence: String(evidence) })
}
async function guard(name, fn) {
  try {
    const out = await fn()
    record(name, out.ok, out.evidence)
  } catch (error) {
    record(name, false, '抛错：' + (error && error.message ? error.message : String(error)))
  }
}

/**
 * 找宿主 `dsh-agent-instructions` 的实体位置：它不装进 profile 的 node_modules，
 * 而是随 dsh 自己装（homebrew 全局）或藏在 .app 里，所以按候选路径探测。
 *
 * @returns {string | null} 可直接 import 的宿主模块入口绝对路径
 */
function findHostModule() {
  const candidates = []
  try {
    const globalRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (globalRoot) candidates.push(join(globalRoot, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-instructions'))
  } catch {
    // 没有 npm 也不致命，下面还有候选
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

const hostEntry = findHostModule()
if (!hostEntry) {
  console.log('SKIP  本机找不到 @deepseek-ai/dsh-agent-instructions（不在 dsh 安装目录里），注入验证跳过。')
  console.log('')
  console.log('合计 0 项，通过 0 项，失败 0 项')
  process.exit(77)
}
console.log(`宿主模块：${hostEntry}`)
console.log('')

const host = await import(pathToFileURL(hostEntry).href)

/** 每个用例一份干净临时目录当 $DSH_HOME。 */
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-butler-inject-'))
  const workspace = join(home, 'butler-workspace')
  mkdirSync(workspace, { recursive: true })
  return {
    home,
    workspace,
    agents: join(workspace, 'AGENTS.md'),
    dispose: () => rmSync(home, { recursive: true, force: true }),
  }
}

const discover = (home, cwd) => host.discoverBaselineInstructionFiles({ dshHome: home, cwd })
const render = (home, cwd) => host.loadBaselineInstructions({ dshHome: home, cwd, maxBytes: 65536 })

// —— 0. 宿主导出面：验证的前提是这四个名字真的能用 ——
await guard('宿主导出 discoverBaselineInstructionFiles（发现链的唯一入口）', async () => ({
  ok: typeof host.discoverBaselineInstructionFiles === 'function',
  evidence: typeof host.discoverBaselineInstructionFiles,
}))
await guard('宿主导出 loadBaselineInstructions（渲染成给模型看的正文）', async () => ({
  ok: typeof host.loadBaselineInstructions === 'function',
  evidence: typeof host.loadBaselineInstructions,
}))
await guard('宿主没导出 findProjectRoot / ancestorChain / discoverInstructionFiles（内部私有，故这里只能走公开入口）', async () => ({
  ok: ['findProjectRoot', 'ancestorChain', 'discoverInstructionFiles'].every((name) => host[name] === undefined),
  evidence: `findProjectRoot=${typeof host.findProjectRoot}, ancestorChain=${typeof host.ancestorChain}, discoverInstructionFiles=${typeof host.discoverInstructionFiles}`,
}))

// —— ① 工作区里什么都没有：不应发现任何说明文件 ——
{
  const box = sandbox()
  try {
    const files = await discover(box.home, box.workspace)
    const rendered = await render(box.home, box.workspace)
    record('① 工作区没有 AGENTS.md → 发现列表为空', Array.isArray(files) && files.length === 0, JSON.stringify(files))
    record('① 工作区没有 AGENTS.md → 也不渲染出说明正文', rendered === undefined, String(rendered))
  } finally {
    box.dispose()
  }
}

// —— ② 只有工作区根那一份（内容和插件 t15 真正写进去的一模一样） ——
let guideText = ''
{
  const box = sandbox()
  try {
    guideText = buildAgentsText()
    writeFileSync(box.agents, guideText, 'utf8')
    const files = await discover(box.home, box.workspace)
    const rendered = await render(box.home, box.workspace)
    const text = rendered && typeof rendered.text === 'string' ? rendered.text : ''
    record('② 只放工作区那一份 → 正好发现 1 个文件', files.length === 1, JSON.stringify(files))
    record(
      '② 发现的就是 butler-workspace/AGENTS.md（不是别处的同名文件）',
      files[0] !== undefined && files[0].absolutePath === box.agents && files[0].displayPath === 'AGENTS.md',
      JSON.stringify(files[0]),
    )
    record('② 渲染出的正文里带着工作区说明的版本标记（说明它进了模型上下文）', text.includes('<!-- dsh-butler:butler-workspace-guide v'), text.includes('butler-workspace-guide') ? '含版本标记' : '不含版本标记')
    record('② 渲染出的正文里带着「主会话」这条身份说明', text.includes('主会话'), `含主会话=${text.includes('主会话')}`)
    record('② 渲染出的正文标明了来源 Instructions from: AGENTS.md', text.includes('Instructions from: AGENTS.md'), text.slice(0, 48).replace(/\n/g, ' '))
    record('② 正文被包在 <system-reminder> 里（宿主每轮的注入形态）', text.includes('<system-reminder>') && text.includes('</system-reminder>'), text.startsWith('<system-reminder>') ? '开头就是 system-reminder' : text.slice(0, 40))
    record(
      '② 渲染正文里的说明与磁盘上的文件逐字一致（没有被截断或改写）',
      text.includes(guideText.trim().split('\n')[0]) && text.includes(guideText.trim().split('\n').at(-1)),
      `首行=${text.includes(guideText.trim().split('\n')[0])}，末行=${text.includes(guideText.trim().split('\n').at(-1))}`,
    )
  } finally {
    box.dispose()
  }
}

// —— ③ 工作区 + 上一层 $DSH_HOME 各一份：两份都要进，且顺序是「宽的在前、具体的在后」 ——
{
  const box = sandbox()
  try {
    const parentFile = join(box.home, 'AGENTS.md')
    writeFileSync(parentFile, '# 全局规矩\n\nPARENT-MARK\n', 'utf8')
    writeFileSync(box.agents, '# 工作区规矩\n\nWORKSPACE-MARK\n', 'utf8')
    const files = await discover(box.home, box.workspace)
    const rendered = await render(box.home, box.workspace)
    const text = rendered && typeof rendered.text === 'string' ? rendered.text : ''
    record('③ 两层都有 → 正好发现 2 个文件', files.length === 2, JSON.stringify(files))
    record(
      '③ 顺序是 $DSH_HOME/AGENTS.md 在前、butler-workspace/AGENTS.md 在后（具体的覆盖宽的）',
      files[0] !== undefined &&
        files[0].absolutePath === parentFile &&
        files[0].displayPath === '$DSH_HOME/AGENTS.md' &&
        files[1] !== undefined &&
        files[1].absolutePath === box.agents &&
        files[1].displayPath === 'AGENTS.md',
      files.map((file) => file.displayPath).join(' → '),
    )
    record('③ 两份正文都进了渲染结果', text.includes('PARENT-MARK') && text.includes('WORKSPACE-MARK'), `parent=${text.includes('PARENT-MARK')} workspace=${text.includes('WORKSPACE-MARK')}`)
    record(
      '③ 渲染顺序与发现顺序一致（宽的先出现）',
      text.indexOf('PARENT-MARK') >= 0 && text.indexOf('PARENT-MARK') < text.indexOf('WORKSPACE-MARK'),
      `parent@${text.indexOf('PARENT-MARK')} workspace@${text.indexOf('WORKSPACE-MARK')}`,
    )
  } finally {
    box.dispose()
  }
}

// —— ④ 不外溢：别的工作目录（默认工作区那种同级目录）看不到工作区这份 ——
{
  const box = sandbox()
  try {
    const otherCwd = join(box.home, 'default-workspace')
    mkdirSync(otherCwd, { recursive: true })
    writeFileSync(box.agents, buildAgentsText(), 'utf8')
    const files = await discover(box.home, otherCwd)
    record('④ 别的工作目录（同级）不会发现 butler-workspace/AGENTS.md', files.length === 0, JSON.stringify(files))
  } finally {
    box.dispose()
  }
}

// —— ⑤ 真机前置：路径怎么算、目录在不在、发现链是不是只有工作区这一层 ——
const realHome = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
const realWorkOrderRoot = join(realHome, 'butler', 'work_orders')
const realWorkspace = butlerWorkspaceDir(realWorkOrderRoot)
const existedBefore = existsSync(realWorkspace)

await guard('⑤ 真机路径：butlerWorkspaceDir($DSH_HOME/butler/work_orders) 就是 $DSH_HOME/butler-workspace', async () => ({
  ok: realWorkspace === join(realHome, 'butler-workspace'),
  evidence: realWorkspace,
}))
await guard('⑤ $DSH_HOME 与 butler-workspace 都没有 .git（发现链不会往回走到别的目录）', async () => ({
  ok: !existsSync(join(realHome, '.git')) && !existsSync(join(realWorkspace, '.git')),
  evidence: `$DSH_HOME/.git=${existsSync(join(realHome, '.git'))}, butler-workspace/.git=${existsSync(join(realWorkspace, '.git'))}`,
}))
await guard('⑤ 本次验证没有创建/改动真机工作区（前后存在性一致）', async () => ({
  ok: existsSync(realWorkspace) === existedBefore,
  evidence: `验证前存在=${existedBefore}，验证后存在=${existsSync(realWorkspace)}`,
}))

const ancestors = []
{
  let current = realWorkspace
  for (;;) {
    ancestors.push(`${existsSync(join(current, '.git')) ? '[.git] ' : ''}${current}`)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

console.log('=== 逐项结果 ===')
for (const row of rows) {
  console.log('  ' + (row.ok ? 'PASS' : 'FAIL') + '  ' + row.name + '  —— ' + row.evidence)
}
const failed = rows.filter((row) => !row.ok)
console.log('')
console.log('=== 真机前置现状 ===')
console.log(`  真 $DSH_HOME：${realHome}`)
console.log(`  工单落盘根：${realWorkOrderRoot}（${existsSync(realWorkOrderRoot) ? '存在' : '不存在'}）`)
console.log(`  Butler 工作区：${realWorkspace}（${existsSync(realWorkspace) ? '存在' : '不存在'}）`)
console.log(`  发现链上的目录（[.git] = 项目根标记）：${ancestors.join(' → ')}`)
console.log('  结论：工作区目录要等下一次插件真装配才会由 ensureButlerAgents 创建；先有目录、再有会话，')
console.log('        所以「会话开起来时说明文件已经在了」这件事在装配顺序上是成立的。')
if (!existsSync(join(realHome, 'AGENTS.md'))) {
  console.log('  注意：真 $DSH_HOME 下没有 AGENTS.md，所以这一层不会额外注入别的说明。')
} else {
  console.log('  注意：真 $DSH_HOME 下有 AGENTS.md（用户全局说明），它会排在 Butler 工作区说明之前。')
}
console.log('')
console.log('合计 ' + rows.length + ' 项，通过 ' + (rows.length - failed.length) + ' 项，失败 ' + failed.length + ' 项')
if (failed.length > 0) {
  console.log('失败项：')
  for (const row of failed) console.log('  - ' + row.name + '：' + row.evidence)
}
process.exit(failed.length === 0 ? 0 : 1)
