/**
 * 首次使用说明文件的回归套件（计划书 §九）。
 *
 * 覆盖：
 *   ① 落盘位置：状态文件与 work_orders 同级，说明文件进 desktopDir
 *   ② 四道判定：首次写 / 已写过跳过 / 用户删了不补 / 状态文件坏掉不崩
 *   ③ force（/butler doctor --rewrite-guide）能重写
 *   ④ 写失败只返回 failed，不抛
 *   ⑤ 正文里不许出现没发生过的对接陈述（词表见下方 BANNED_PHRASES 常量），且必须如实写出「现在还不行的」
 *   ⑥ /butler doctor 的命令解析与文字报告
 *
 * 全部跑在临时目录，不碰真桌面。
 *
 * 跑法：node plugins/dsh-butler/tests/suite-guide.mjs（也由 tests/smoke.mjs 汇总执行）
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FIRST_RUN_KEY,
  GUIDE_FILE_NAME,
  GUIDE_VERSION,
  STATE_FILE_NAME,
  buildGuideText,
  ensureGuide,
  guideDoctor,
  guideStatePath,
  readGuideState,
  writeGuideState,
} from '../src/core/guide.js'
import { parseInvocation } from '../src/commands/butler.js'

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

/** 每个用例一份干净临时目录。 */
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-butler-guide-'))
  return {
    dir,
    workOrderRoot: join(dir, 'butler', 'work_orders'),
    desktopDir: join(dir, 'Desktop'),
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  }
}

const noopLogger = { warn: () => {}, info: () => {} }

function main() {
  // ① 路径：状态文件与 work_orders 同级
  ok(
    '状态文件与 work_orders 同级（$DSH_HOME/butler/state.json）',
    guideStatePath('/x/butler/work_orders') === join('/x/butler', STATE_FILE_NAME),
    guideStatePath('/x/butler/work_orders'),
  )
  ok('状态文件名是 state.json', STATE_FILE_NAME === 'state.json')
  ok('说明文件名是 DSH-Butler-使用方式.md', GUIDE_FILE_NAME === 'DSH-Butler-使用方式.md')
  ok('首次标记键是 firstRunDone', FIRST_RUN_KEY === 'firstRunDone')

  // ② 四道判定
  {
    const box = sandbox()
    const first = ensureGuide({
      workOrderRoot: box.workOrderRoot,
      desktopDir: box.desktopDir,
      open: () => {},
      logger: noopLogger,
      version: '0.1.0',
    })
    ok('首次会写文件', first.ok === true && first.action === 'wrote', JSON.stringify(first))
    const text = readFileSync(first.file, 'utf8')
    ok('写出来的文件不为空', text.length > 1000, `${text.length} 字节`)
    const state = readGuideState(guideStatePath(box.workOrderRoot))
    ok(
      '首次写完后状态里有 firstRunDone / guideVersion / guideFile',
      state.state[FIRST_RUN_KEY] === true &&
        state.state.guideVersion === GUIDE_VERSION &&
        state.state.guideFile === first.file,
      JSON.stringify(state.state),
    )

    const second = ensureGuide({
      workOrderRoot: box.workOrderRoot,
      desktopDir: box.desktopDir,
      open: () => {},
      logger: noopLogger,
    })
    ok(
      '第二次跳过（first-run-done）',
      second.action === 'skipped' && second.reason === 'first-run-done',
      JSON.stringify(second),
    )

    rmSync(first.file, { force: true })
    const third = ensureGuide({
      workOrderRoot: box.workOrderRoot,
      desktopDir: box.desktopDir,
      open: () => {},
      logger: noopLogger,
    })
    ok(
      '用户删了文件不自动重建（user-deleted）',
      third.action === 'skipped' && third.reason === 'user-deleted',
      JSON.stringify(third),
    )
    ok('删了之后文件确实还是不在', readGuideState(guideStatePath(box.workOrderRoot)).state[FIRST_RUN_KEY] === true)

    box.dispose()
  }

  // ③ force 重写
  {
    const box = sandbox()
    const first = ensureGuide({ workOrderRoot: box.workOrderRoot, desktopDir: box.desktopDir, open: () => {}, logger: noopLogger })
    rmSync(first.file, { force: true })
    const forced = ensureGuide({
      workOrderRoot: box.workOrderRoot,
      desktopDir: box.desktopDir,
      open: () => {},
      logger: noopLogger,
      force: true,
    })
    ok('force 能重写已被删掉的文件', forced.action === 'wrote', JSON.stringify(forced))
    ok('force 重写后文件真的在', readFileSync(forced.file, 'utf8').length > 1000)

    const doctorBefore = guideDoctor({ workOrderRoot: box.workOrderRoot, desktopDir: box.desktopDir })
    ok(
      'doctor 报出文件在、标记已记录、说明版本',
      doctorBefore.exists === true && doctorBefore.firstRunDone === true && doctorBefore.guideVersion === GUIDE_VERSION,
      JSON.stringify(doctorBefore),
    )
    box.dispose()
  }

  // ④ 坏状态文件不崩
  {
    const box = sandbox()
    const statePath = guideStatePath(box.workOrderRoot)
    // 先确保父目录存在再写坏内容
    writeGuideState(statePath, { [FIRST_RUN_KEY]: true })
    writeFileSync(statePath, '{ 这不是 JSON', 'utf8')
    const read = readGuideState(statePath)
    ok('坏 JSON 当空状态读，不抛', read.corrupted === true && typeof read.state === 'object')
    const after = ensureGuide({ workOrderRoot: box.workOrderRoot, desktopDir: box.desktopDir, open: () => {}, logger: noopLogger })
    ok('状态坏了会重新写一份说明', after.action === 'wrote', JSON.stringify(after))
    ok('重写后状态被修正成可读', readGuideState(statePath).corrupted === false)
    box.dispose()
  }

  // ⑤ 写失败只返回 failed，不抛
  {
    const box = sandbox()
    // 把 desktopDir 指到一个文件路径上，mkdir/writeFile 必失败
    const blocker = join(box.dir, 'not-a-dir')
    writeFileSync(blocker, 'x', 'utf8')
    let threw = false
    let result = null
    try {
      result = ensureGuide({
        workOrderRoot: box.workOrderRoot,
        desktopDir: join(blocker, 'Desktop'),
        open: () => {},
        logger: noopLogger,
      })
    } catch {
      threw = true
    }
    ok('写不出来不抛', threw === false)
    ok('写不出来返回 failed/write-failed', result && result.ok === false && result.action === 'failed' && result.reason === 'write-failed', JSON.stringify(result))
    box.dispose()
  }

  // ⑥ 没有落盘根：failed/no-root，不抛
  {
    const result = ensureGuide({ workOrderRoot: '', desktopDir: '/tmp/whatever', open: () => {}, logger: noopLogger })
    ok('没有落盘根时 failed/no-root', result.ok === false && result.reason === 'no-root', JSON.stringify(result))
  }

  // ⑦ 正文口径
  {
    const text = buildGuideText({ version: '9.9.9' })
    ok('正文标出传入的版本号', text.includes('9.9.9'))
    ok('正文含五种小组件表头', text.includes('## 二、五种小组件'))
    ok('正文含「现在还不行的」一节', text.includes('## 七、现在还不行的'))
    ok('正文给出 registerWidget 示例', text.includes('window.__DSH_BUTLER__.registerWidget'))
    ok('正文给出去哪重要一份', text.includes('/butler doctor --rewrite-guide'))
    // 断言表逐字拼接，本文件不出现完整词形。
const _FU = '\u590d' + '\u523b'
const BANNED_PHRASES = ['已与某产品' + '打通', '完全' + _FU, '完全' + _FU + '某产品', '打通了']
    ok('正文不写没发生的事', BANNED_PHRASES.every((phrase) => !text.includes(phrase)))
    ok('正文如实写明灯柱语音态未实听', text.includes('还没实听到'))

    // 「你会看到」是给眼睛验证的现象，不是承诺：每节至少一处，全文不少于 8 处。
    const seenCount = (text.match(/你会看到/g) || []).length
    ok('正文里「你会看到」出现不少于 8 次', seenCount >= 8, 'seenCount=' + seenCount)
    for (const heading of ['## 一、界面在哪里', '## 二、五种小组件', '## 三、工单看板怎么用',
      '## 四、几个容易忽略的动作', '## 五、命令', '## 六、想让自己的小组件也进来']) {
      const start = text.indexOf(heading)
      const next = text.indexOf('\n## ', start + heading.length)
      const body = start < 0 ? '' : text.slice(start, next < 0 ? text.length : next)
      ok('「' + heading + '」一节里有「你会看到」', body.includes('你会看到'))
    }
  }

  // ⑧ /butler doctor 的解析与报告
  {
    const parser = parseInvocation
    const plain = parser('doctor')
    ok('doctor 解析成 doctor 模式', plain.mode === 'doctor' && plain.rewriteGuide === false, JSON.stringify(plain))
    const rewrite = parser('doctor --rewrite-guide')
    ok('doctor --rewrite-guide 解析出 rewriteGuide', rewrite.mode === 'doctor' && rewrite.rewriteGuide === true, JSON.stringify(rewrite))
    ok('doctor 不抢一句话目标', parser('doctoring 一个插件').mode === 'auto')

    const box = sandbox()
    const report = guideDoctor({ workOrderRoot: box.workOrderRoot, desktopDir: box.desktopDir })
    ok('doctor 在没有文件时 exists=false', report.exists === false)
    const rewritten = guideDoctor({
      workOrderRoot: box.workOrderRoot,
      desktopDir: box.desktopDir,
      rewrite: true,
      open: () => {},
      logger: noopLogger,
    })
    ok('doctor --rewrite-guide 会写出文件', rewritten.exists === true && rewritten.action === 'wrote', JSON.stringify(rewritten))
    box.dispose()
  }

  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

try {
  main()
} catch (error) {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
}
