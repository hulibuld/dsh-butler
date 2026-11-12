/**
 * 首次使用说明文件 —— 计划书 §九。
 *
 * 为什么要有它：界面上的小组件、封板键、占满窗口这些能力，装完插件的人不会自己去翻
 * README。第一次装配成功时在桌面放一份说明，是唯一「真被看见」的办法。
 *
 * 四条规则（计划书 §九 原文）：
 *   1. 首次 `apply` 成功时写 `~/Desktop/DSH-Butler-使用方式.md`
 *   2. 用 state.json 的 `firstRunDone` 标记；用户删了文件**不再自动重建**
 *   3. 重建走 `/butler doctor --rewrite-guide`
 *   4. 写完顺手 `open -R` 一次；写失败只 warn，不抛、不阻断装配
 *
 * 全部副作用可注入（desktopDir / open / now），所以能在临时目录里验，
 * 不会往测试机的桌面扔文件。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 说明文件自身的版本。改内容就加一，方便判断桌面上那份是不是旧的。 */
export const GUIDE_VERSION = 1

/** 文件名。用户要能在桌面上一眼看出是谁写的。 */
export const GUIDE_FILE_NAME = 'DSH-Butler-使用方式.md'

/** 状态文件名。与 work_orders 同级（默认是 `$DSH_HOME/butler/state.json`）。 */
export const STATE_FILE_NAME = 'state.json'

/** 标记键。 */
export const FIRST_RUN_KEY = 'firstRunDone'

/**
 * 状态文件路径：落在 work_orders 的**同级**。
 *
 * 默认 workOrderRoot 是 `$DSH_HOME/butler/work_orders`，所以状态文件正好是
 * `$DSH_HOME/butler/state.json`（计划书写的那个位置）。用户配了自定义
 * workOrderRoot 时跟着它走 —— 比「硬找 $DSH_HOME」可靠，因为桌面端进程
 * 本来就不一定继承这个环境变量。
 *
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function guideStatePath(workOrderRoot) {
  return join(dirname(workOrderRoot), STATE_FILE_NAME)
}

/**
 * 读状态文件。读不到、坏 JSON、不是对象，一律当成空状态 —— 不抛。
 *
 * @param {string} statePath
 * @returns {{ state: object, existed: boolean, corrupted: boolean }}
 */
export function readGuideState(statePath) {
  if (!existsSync(statePath)) return { state: {}, existed: false, corrupted: false }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: {}, existed: true, corrupted: true }
    }
    return { state: parsed, existed: true, corrupted: false }
  } catch {
    return { state: {}, existed: true, corrupted: true }
  }
}

/**
 * 写状态文件（读-改-写，不覆盖别人的键）。
 *
 * @param {string} statePath
 * @param {object} patch
 * @returns {{ ok: true } | { ok: false, message: string }}
 */
export function writeGuideState(statePath, patch) {
  const { state } = readGuideState(statePath)
  const next = { ...state, ...patch }
  try {
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    return { ok: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 说明正文。
 *
 * 只写**真的能用的**与**已知不能用的**，不写「已与 Japlos 打通」这类没发生的事。
 *
 * @param {{ version?: string }} [meta]
 * @returns {string}
 */
export function buildGuideText(meta = {}) {
  const version = typeof meta.version === 'string' && meta.version !== '' ? meta.version : '0.1.0'
  return `# DSH-Butler 使用方式

这份文件是 dsh-butler 第一次装好后自己写到你桌面上的。看完可以删，删了它不会再自己长回来。
（想重新要一份：在对话框里发 \`/butler doctor --rewrite-guide\`。）

当前版本：${version}

## 一、界面在哪里

打开 DSH 桌面端，**主界面右边和下边那些小方块**就是 Butler 的小组件。

- 每块都能**拖**（按住标题栏）、能**缩**（拖右下角）
- 每块标题栏右边有个 **×**，点掉就关；关掉的位置和状态会被记住，下次开还是关着
- 右下角有个 **＋ 小组件**，点开是一排可加的种类，点一下加上，再点一下关掉

## 二、八种小组件

| 名字 | 看什么 |
| --- | --- |
| 工单看板 | 所有任务的进度，谁在等你动手 |
| 仪表盘 | token 用量 / 花费 / 延迟 / 失败率等八项 |
| 模型路由 | Butler 派活时按哪条规则选模型、用多重的思考档位 |
| 审计流 | 每一次动作的记录 |
| 时钟 | 数字 / 指针 / 电子三种款式，也能切成便签 |
| 灯柱 | 说话时是拾音灯，跑任务时是输出速率柱 |
| 便签 | 随手记，只存本机 |
| 快捷操作 | 刷新全部 / 开关麦克风 / 占满窗口 / 重置布局 / 清空便签 |

**拿不到数据的格子会写字告诉你为什么**（比如「不可得：宿主未落盘首字延迟」），不会编一个 0 出来。

## 三、几个容易忽略的动作

- **时钟换款式**：时钟卡标题栏那个下拉框，数字 / 指针 / 电子 / 便签四选一
- **灯柱的两种样子**：平时是深色的输出速率柱（每列一个任务）；点快捷操作里的「打开麦克风」之后变成浅色拾音灯，随你说话的音量跳。不点麦克风不会申请权限。
- **封板键**：输入框右边那个「封板」。它把输入框里的草稿读出来、复制到剪贴板，并告诉你接下来干什么 —— 它**不替你派单**，真派单是 \`/butler\` 或 \`/dsh-plugin-team\`。
- **占满窗口**：把左边侧栏收起来，让 Butler 铺满。想恢复就在设置页里关掉。
- **管家界面设置页**：设置 → 管家界面。总开关、八个组件的开关、占满窗口、重置布局、清空便签都在这里。

## 四、命令

| 命令 | 干什么 |
| --- | --- |
| \`/butler\` | 一屏看全部工单 |
| \`/butler 一句话目标\` | 直接开工 |
| \`/butler show <工单号>\` | 看某张单的详情 |
| \`/butler pin <工单号>\` / \`unpin\` | 钉住 / 取消钉住（钉住的不参与自动清理） |
| \`/butler dashboard\` | 命令行版仪表盘 |
| \`/butler cleanup\` | 清理陈旧的单子 |
| \`/butler doctor\` | 检查状态；加 \`--rewrite-guide\` 重新写这份文件 |
| \`/dsh-plugin-team\` | 团队编排的完整七个动作 |
| \`/dev-hub\` | 把一句开发请求路由到六条开发链之一 |

## 五、想让自己的小组件也进来

在浏览器控制台里：

\`\`\`js
window.__DSH_BUTLER__.registerWidget({
  id: 'hello', name: '你好', size: { w: 220, h: 130 },
  render(container) { container.textContent = '我活了' },
})
window.__DSH_BUTLER__.addWidget('hello')
\`\`\`

完整约定（会被反复调用、抛错只影响自己那一格、颜色要走 \`--dsw-*\` 等）见插件目录的 \`docs/小组件接入.md\`。

## 六、现在还不行的（如实写）

- 灯柱的语音态这条链路在本机还没实听到过（headless 环境拿不到真麦克风）；代码里三条回落都写了，但「拾音柱随声音跳」这件事尚未眼见为实
- 灯柱的任务态要有**正在跑的多 agent 任务**才出柱子；没有任务时它显示「当前没有正在跑的任务」
- 模型路由卡的「可用渠道与思考档位」在本机只走了「该模型不支持选档位」这一支
- 屏幕太窄时新组件可能放不下 —— 它会明确说「放不下「X」了：先把别的组件挪开或关掉一个」，**不会叠着盖住别的卡**

## 七、卸载

在 DSH 插件列表里停用 dsh-butler 即可；小组件的开关与位置存在浏览器 localStorage 的
\`dsh.butler.client.v1\`，工单存在 \`$DSH_HOME/butler/work_orders\`。
两者都不会被自动删除 —— 需要清就自己删。
`
}

/**
 * 写完把 Finder 打开到该文件。失败无声（这只是「顺手」那一步）。
 *
 * @param {string} file
 * @returns {void}
 */
function revealInFinder(file) {
  if (process.platform !== 'darwin') return
  try {
    const child = spawn('open', ['-R', file], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {
    // 打不开 Finder 不是错误：文件本身已经写好了。
  }
}

/**
 * 首次使用文件的总入口。
 *
 * @param {{
 *   workOrderRoot: string,
 *   desktopDir?: string,
 *   logger?: { warn: Function, info?: Function },
 *   open?: (file: string) => void,
 *   now?: () => number,
 *   force?: boolean,
 *   version?: string,
 * }} options
 * @returns {{ ok: boolean, action: 'wrote' | 'skipped' | 'failed', file: string, statePath: string, reason?: string, message?: string }}
 */
export function ensureGuide(options) {
  const workOrderRoot = typeof options?.workOrderRoot === 'string' ? options.workOrderRoot : ''
  const statePath = guideStatePath(workOrderRoot || process.cwd())
  const desktopDir = typeof options?.desktopDir === 'string' && options.desktopDir !== ''
    ? options.desktopDir
    : join(homedir(), 'Desktop')
  const file = join(desktopDir, GUIDE_FILE_NAME)
  const force = options?.force === true
  const now = typeof options?.now === 'function' ? options.now : Date.now
  const open = typeof options?.open === 'function' ? options.open : revealInFinder

  if (workOrderRoot === '') {
    return { ok: false, action: 'failed', file, statePath, reason: 'no-root', message: '没有落盘根，定不了状态文件放哪。' }
  }

  const { state } = readGuideState(statePath)

  // 已写过就不再写。**用户删了文件也不补** —— 计划书 §九 第 2 条：
  // 一个自动长回来的文件，删它的人会觉得「这软件不听我的」。
  if (force !== true && state[FIRST_RUN_KEY] === true && existsSync(file)) {
    return { ok: true, action: 'skipped', file, statePath, reason: 'first-run-done' }
  }
  if (force !== true && state[FIRST_RUN_KEY] === true && !existsSync(file)) {
    return { ok: true, action: 'skipped', file, statePath, reason: 'user-deleted' }
  }

  try {
    mkdirSync(desktopDir, { recursive: true })
    writeFileSync(file, buildGuideText({ version: options?.version }), 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options?.logger?.warn?.(`首次使用说明写不出来（${message}）：不影响插件使用。`)
    return { ok: false, action: 'failed', file, statePath, reason: 'write-failed', message }
  }

  const written = writeGuideState(statePath, {
    [FIRST_RUN_KEY]: true,
    guideVersion: GUIDE_VERSION,
    guideFile: file,
    guideWrittenAt: new Date(now()).toISOString(),
  })
  if (!written.ok) {
    // 文件写成了、标记没记上：下次还会再写一次。这比重装时静默跳过强。
    options?.logger?.warn?.(`首次使用说明的状态没记上（${written.message}）：下次启动会再写一遍。`)
  }

  try {
    open(file)
  } catch {
    // 上面已经说过：Finder 打不开不影响文件。
  }

  return { ok: true, action: 'wrote', file, statePath }
}

/**
 * `/butler doctor` 用：读状态，可选重写。
 *
 * @param {{ workOrderRoot: string, desktopDir?: string, logger?: object, rewrite?: boolean, open?: Function, now?: Function }} options
 * @returns {{ ok: boolean, file: string, statePath: string, exists: boolean, firstRunDone: boolean, guideVersion?: number, action?: string, message?: string }}
 */
export function guideDoctor(options) {
  const workOrderRoot = typeof options?.workOrderRoot === 'string' ? options.workOrderRoot : ''
  const statePath = guideStatePath(workOrderRoot || process.cwd())
  const desktopDir = typeof options?.desktopDir === 'string' && options.desktopDir !== ''
    ? options.desktopDir
    : join(homedir(), 'Desktop')
  const file = join(desktopDir, GUIDE_FILE_NAME)
  const { state, corrupted } = readGuideState(statePath)

  if (options?.rewrite === true) {
    const result = ensureGuide({ ...options, force: true })
    return {
      ok: result.ok,
      file: result.file,
      statePath: result.statePath,
      exists: existsSync(result.file),
      firstRunDone: true,
      action: result.action,
      message: result.message,
    }
  }

  return {
    ok: true,
    file,
    statePath,
    exists: existsSync(file),
    firstRunDone: state[FIRST_RUN_KEY] === true,
    ...(typeof state.guideVersion === 'number' ? { guideVersion: state.guideVersion } : {}),
    ...(corrupted ? { message: '状态文件读不懂，已按空状态处理（下次启动会重写说明）。' } : {}),
  }
}
