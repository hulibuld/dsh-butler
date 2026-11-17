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
export const GUIDE_VERSION = 3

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

DSH 桌面端上，Butler 加了四样东西：

1. 浮在右侧的几块**小卡片**（工单看板 / 仪表盘 / 审计流 / 时钟 / 便签）
2. 贴在最底下的一条**细条**（灯柱）
3. **侧边栏最底下**那一行「Butler」入口（侧栏收起时只剩一个图标）
4. 输入框右边的**「封板」键**

**所有开关只有一处**：宿主原生的设置页 —— 点左下角齿轮打开，里面有一节叫「管家界面」。
插件没有第二套设置入口，界面角落也没有第二颗齿轮。

**你会看到**：

- 装好第一次打开，右上、左下、左上三个角各出现一张卡（工单看板 / 审计流 / 时钟），不是并排铺满；
- 窗口最底下贴着一条横贯左右的细条，没有任务在跑时它写着一句「现在没有在跑的任务」；
- 侧边栏最底下多一行「Butler」，侧栏收起后那一行只剩一个图标；
- 输入框右边多一颗按键，上面写着「封板」；
- 点左下角齿轮，面板里多出一节就叫「管家界面」，第一行是「灯柱」，末一节是「小组件」。

## 二、五种小组件

| 名字 | 看什么 |
| --- | --- |
| 工单看板 | 所有任务的进度；能点开详情、能在行尾推进状态 |
| 仪表盘 | token 用量 / 花费 / 延迟 / 失败率等八项 |
| 审计流 | 每一次动作的记录 |
| 时钟 | 数字 / 指针 / 电子三种款式 |
| 便签 | 随手记，只存在本机 |

**默认只开三张**：工单看板 / 审计流 / 时钟。另外两张（仪表盘 / 便签）在设置页「管家界面」→「小组件」那一节点「＋」自己加。
同一个类型可以同时开多张（比如两块看板，一块盯进行中的、一块盯归档的）。

**卡片没有标题栏**：整块就是内容。顶部 12px 是一条透明的抓取条，按住它拖动位置；
右下角有个缩放手柄，鼠标移上去或卡内有焦点才显形。

**右键卡片**是唯一的操作入口，从上到下四组：**款式**（只有该类型真有多个款式时才出现，也就是时钟）→
**大小**（小 / 中 / 大，按出厂尺寸算，所以反复点也停在同一档）→ **刷新**（只有带数据源的卡才有）→ **移除**。
换位置靠拖顶部那条抓取条，不靠菜单 —— 早先的「放到」与「置顶」两项已经下线。

关掉一张卡就是右键「移除」，刷新之后仍然是关着的；要加回来去设置页那一节点「＋」。

**你会看到**：

- 鼠标移到卡片右下角，那里浮出一个 14×14 的斜纹小把手；移开就消失（卡内有焦点时也显形）；
- 按住卡片顶部那条 12px 的透明带能拖动整块，松手就停在原地 —— 位置是记下来的，下次打开还在原处；
- 右键任意一张卡，弹出的菜单只有四组：**大小 → （带数据源的卡才有）刷新 → 移除**，时钟最上面还多一组**款式**；
  菜单里当前那一档前面有个勾，「移除」是最后一行、字色是告警色；
- 菜单开着时按 ↑ / ↓ 在各项之间循环，按 Escape 菜单关掉、焦点回到那张卡上；
- 刚装好时桌面上一共三张卡：工单看板在右上、审计流在左下、时钟在左上，各自是出厂尺寸。

## 三、工单看板怎么用

看板是唯一一张**能写东西**的卡，其余四张都只是只读快照。

**三段分组**：等你动手 / 正在跑 / 已结束。空的那段不画标题；归档的单另起一段。

**看详情**：每行行尾一颗「详情」，点开能看状态、目标、摘要、创建与更新时间、卡没卡住 ——
只列真有的字段，没有的就不画（画一行「未知」比不画更糟）。

**改状态**：行尾按钮按当前状态给。

| 现在是什么状态 | 有什么按钮 |
| --- | --- |
| draft（草稿，等你确认） | 确认 / 取消 |
| reported / expired / failed / abandoned | 收工 / 取消 |
| interrupted（中途断过） | 接着干 / 取消 |
| confirmed / dispatched / running | 只有取消 |
| closed / cancelled | 没有按钮（终态） |

**会停掉活的那颗要点两次**：第一次点变成「确定？」，再点一次才真执行 —— 不会手滑把任务停了。
推进失败时服务端给的理由会写在这一行里，不弹窗、不跳走、行留在原地。

**你会看到**：

- 卡片里按「等你动手 / 正在跑 / 已结束」分三段，哪一段是空的，那一段连标题都不画；
- 每行行尾一颗「详情」，点下去这一行下面展开一块浅色区域，按钮同时变成「收起」；
- 点「取消」，那颗按钮当场变成「确定？」，字色也跟着变；点别处或点别的按钮，它自己退回「取消」；
- 底下一段写着「已归档 N 张」，一张一张列着，超过 12 行就收起来，末尾补一句「另有 N 张未展开」；
- 推进失败时，这一行里多出一行红字，写服务端给的原话。

## 四、几个容易忽略的动作

- **灯柱**：贴在最底下的一条细条，设置页里默认**开着**。没有任务在跑时画一排低亮度空柱并写「现在没有在跑的任务」；
  有任务在跑时柱高跟着每分钟输出 token 数走；点了麦克风就变成浅色拾音灯。**不点麦克风不会申请权限。**
- **封板键**：输入框右边那颗。它把输入框里的草稿读出来、复制到剪贴板，并告诉你下一步怎么派 —— 它**不替你派单**。
  真能落单的路是 \`/butler\` 命令与 \`/dsh-plugin-team\`。
- **Butler 工作区**：设置页「管家界面」里有「进入 Butler 工作区」按钮，也可以直接按 **⌘/Ctrl+Shift+B**。
  那是一个单独的工作区，里面只有 Butler 主会话。你只跟它说话，它自己去建子会话、定思考档位、派任务、组智能体团队。
  **默认工作区与侧栏照常能用**；这个工作区不抢启动，你不点就不进。
- **启动时收起侧栏**：设置里默认开着，而且**只收一次**（第一次挂载时如果侧栏还开着就帮你收起来）。
  之后自己按 ⌘B 打开就是开着，不会每次启动都跟你抢。
- **恢复出厂三卡 / 只排当前这些卡**：设置页「布局」那一行两颗按钮。前者把卡片集合和位置一起还原；
  后者不增不减，只把位置尺寸排回出厂值。两颗都要点两次确认。
- **语音朗读**：设置页「语音朗读」一节。云端合成（小米 MiMo）与系统语音二选一，**云端不通会自动退回系统语音**，不会哑掉。
  密钥只存在本机，存下即清空输入框。

**你会看到**：

- 灯柱静息时是一排低亮度的空柱，底下一行灰字「现在没有在跑的任务」；有任务在跑时柱子跟着长高，
  语音态换成浅色柱 —— 两种状态不换配色，只换明度；
- 输入框里一个字都没有时点「封板」，屏幕上一句「输入框是空的，没有可封板的草稿」，什么也不发生；
  有草稿时它说「草稿已复制到剪贴板：粘贴到 /butler 后面就是一张派单任务书」；
- 点「进入 Butler 工作区」或按 ⌘/Ctrl+Shift+B，界面切到另一个只有 Butler 主会话的工作区，并播报「已进入 Butler 工作区」；
- 点「恢复出厂三卡」，那颗按钮先变成「确定？」，再点一次才动，卡片的读屏名也跟着变成「恢复出厂三卡：再点一次确定」；
- 语音朗读没打开时点「试听」，只会听到一句「先把「语音朗读」打开」；打开后「试听」念的是「你好，我是管家。」，
  旁边「停一下」按下去播报「已停下」。

## 五、命令

| 命令 | 干什么 |
| --- | --- |
| \`/butler\` | 一屏看全部工单（状态翻成人话，等你动手与钉住的排前面） |
| \`/butler 一句话目标\` | 直接开工 |
| \`/butler show <工单号>\` | 看某张单的详情 |
| \`/butler pin <工单号>\` / \`unpin\` | 钉住 / 取消钉住（钉住的不参与自动清理） |
| \`/butler dashboard\` | 命令行版仪表盘 |
| \`/butler cleanup\` | 清理陈旧的单子 |
| \`/butler doctor\` | 自检；加 \`--rewrite-guide\` 重写这份文件 |
| \`/dsh-plugin-team\` | 团队编排的完整七个动作 |
| \`/dev-hub\` | 把一句开发请求路由到六条开发链之一 |

**你会看到**：

- 敲 \`/butler\` 回车，面板上先是一行「工单 N 张（钉住 > 卡住 > 等你动手 > 已收工）：」，下面按序号一行一张，
  行尾括号里只列命中的标记（「钉住」「卡住」「等你动手」，都没命中就没有括号）；
- 一张单都没有时，只回一句「面板上没有工单。」，不画空表头、也不写「0 张」；
- 敲 \`/butler doctor\`，回的是一块四行以内的报告：首行「管家自检：」，接着三行分别以两个空格缩进 ——
  「桌面说明文件：在（路径）」、「首次标记：已记录（路径）」，第三行报「说明版本：vN」—— 那个 N 跟本文件开头写的版本号是同一个数；
  说明文件不存在时末行补「想要一份说明：/butler doctor --rewrite-guide」，
  刚重写过则末行换成「刚重写了一份说明文件，并已打开到 Finder。」。

## 六、想让自己的小组件也进来

在浏览器控制台里：

\`\`\`js
window.__DSH_BUTLER__.registerWidget({
  id: 'hello', name: '你好', size: { w: 220, h: 130 },
  render(container) { container.textContent = '我活了' },
})
window.__DSH_BUTLER__.addWidget('hello')
\`\`\`

完整约定（会被反复调用、抛错只影响自己那一格、颜色要走宿主变量、不许自己起定时器）见插件目录的 \`docs/小组件接入.md\`。

**你会看到**：

- 上面那八行贴进宿主控制台，第一行返回 \`true\`，紧接着角落里多出一张 220×130 的小卡，卡里一行「我活了」；
- 同一个 \`id\` 再注册一次，返回的是 \`false\` 而不是报错 —— 控制台不红，旧那张卡还在；
- \`render\` 不是函数、或者漏写 \`id\`，也一样只得到 \`false\`，界面不炸；
- 屏幕上的空位已经被占满时再 \`addWidget\`，播报一句「放不下「你好」了：先把别的组件挪开或关掉一个，再加它」，返回 \`false\`；
- 已经开着的卡再 \`addWidget\` 同一 \`id\`，返回 \`false\` 而界面上不会出现第二张。

## 七、现在还不行的（如实写）

- 灯柱的**语音态**这条链路在本机还没实听到过（headless 环境拿不到真麦克风）；三条回落路径（缺 API / 缺 AudioContext / 拒权）都写了，但「拾音柱随声音跳」尚未眼见为实
- 灯柱的**任务态**要有真在跑的多 agent 任务才出柱子；静息态与任务态切换的真实观感没有实拍
- 设置页「派活默认」那三行下拉，在本机所有渠道的**思考档位都是空数组**（模型不支持选档位），所以「有档位时怎么选」只走了代码路径、没见到真数据
- 时钟与卡片的观感只在 1280×813 推算过，没有跨窗口宽度与不同 DPR 的实拍对比
- 屏幕太窄时新组件可能放不下 —— 它会明确说「放不下「X」了」，**不会叠着盖住别的卡**

**你会看到**：上面这几条在界面上都**没有**对应的现象好指 —— 麦克风没点时灯柱只有一排空柱、不跳；
没配语音密钥时设置页那一行如实写着「还没配小米密钥，念的时候走系统语音」，不会假装云端就绪。

## 八、卸载

**界面里没有「关掉自己」的按钮** —— 宿主的插件页是只读清单，不提供卸载通道；而插件一旦在界面里把自己关掉，就再也点不回来。

真要停用，改两处，缺一不可：

1. \`~/.dsh/profiles/desktop/cordis.patch.yml\` 里给 \`dsh-butler-root\` 加 \`disabled: true\`
2. \`~/.dsh/.dsh-market/state.json\` 的 \`disabled\` 数组里加上 \`"dsh-butler"\`

改完**完全退出 DSH 再打开**才生效。

小组件的开关与位置存在浏览器 localStorage 的 \`dsh.butler.client.v1\`，便签在 \`dsh.butler.notes.v1\`，
工单在 \`$DSH_HOME/butler/work_orders\`，设置与派活默认在 \`$DSH_HOME/butler/settings.json\`。
这些都不会被自动删除 —— 要清就自己删。

**你会看到**：两处都改完、完全退出 DSH 再打开之后，卡片、底部细条、右键菜单、输入框右边那颗「封板」键
一起不见了，设置页那一节「管家界面」也整节消失；而这份说明文件还留在原处，没有被删掉。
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
