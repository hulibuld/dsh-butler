/**
 * Butler 工作区说明 —— 必加②「Butler 主会话首启引导」。
 *
 * 为什么要有它：Butler 主会话（用户直接对话的那个会话）本身没有「我是谁、什么时候派活、
 * 交底要带什么」这套规矩。宿主侧的 `dsh-agent-instructions` 会把工作区根目录的
 * `AGENTS.md` 自动注入到该工作区所有会话，所以往 Butler 工作区放一份就够了 ——
 * 零客户端代码、不扩注入面、用户还能自己改。
 *
 * 路径怎么定：默认工单落盘根是 `$DSH_HOME/butler/work_orders`，Butler 工作区是它的
 * **上上级同级的兄弟目录** `$DSH_HOME/butler-workspace`。不猜 HOME、不扫盘，
 * 派生不出来就什么都不做（见下面第 3 条）。
 *
 * 四条规则：
 *   1. 只在文件**不存在**时写一次（mkdirSync 递归建目录后写）
 *   2. 文件已存在就跳过，一个字节都不改 —— 用户改过的版本绝不能被覆盖。
 *      文件本身即是标记，不再另存 state.json 标记位。
 *   3. 落盘根为空或派生不出目录 → skipped，连目录都不建
 *   4. 写失败只返回 failed + reason，只 warn、不抛、不阻断装配
 *
 * 全部副作用可注入，能在临时目录里验，不会往测试机上写东西。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 工作区目录名。与 `$DSH_HOME/butler/work_orders` 同一个父级。 */
export const BUTLER_WORKSPACE_DIR_NAME = 'butler-workspace'

/** 说明文件名。宿主按这个名字找工作区说明。 */
export const AGENTS_FILE_NAME = 'AGENTS.md'

/** 说明正文的版本。改内容就加一，方便判断工作区里那份是不是旧的。 */
export const AGENTS_GUIDE_VERSION = 3

/**
 * Butler 工作区目录：工单落盘根的**上两级**再拼 `butler-workspace`。
 *
 * `$DSH_HOME/butler/work_orders` → dirname → `$DSH_HOME/butler` → dirname → `$DSH_HOME`
 * → join → `$DSH_HOME/butler-workspace`。
 *
 * 拿不到落盘根就返回空串：不退回 HOME、不猜路径 —— 猜错会把说明写进别人的工作区。
 *
 * @param {string} workOrderRoot
 * @returns {string}
 */
export function butlerWorkspaceDir(workOrderRoot) {
  if (typeof workOrderRoot !== 'string' || workOrderRoot === '') return ''
  return join(dirname(dirname(workOrderRoot)), BUTLER_WORKSPACE_DIR_NAME)
}

/**
 * 说明正文。
 *
 * 只写「确实是这样」的规矩，不写没发生的事。五条语义缺一不可：
 * 身份与边界 / 按工作量决定 / 活大了才分 / 交底带全且不放权 / 收据不等于完成。
 *
 * 每节末尾那段「**你会看到什么**」是给人认路的：规矩讲的是该怎么做，
 * 这一段讲「照做之后界面上会出现什么东西」，出问题时能拿它对照 ——
 * 比如单子停在「执行中」迟迟没消息，是正常等待，不是坏了。
 * 加这一段时版本号要从 1 抬到 2（v1 已经写进过用户的工作区，内容变了得能分辨）。
 *
 * @param {{ version?: number }} [meta]
 * @returns {string}
 */
export function buildAgentsText(meta = {}) {
  const version = typeof meta.version === 'number' && Number.isFinite(meta.version) && meta.version > 0
    ? Math.floor(meta.version)
    : AGENTS_GUIDE_VERSION
  return `# Butler 工作区说明

这份文件是 dsh-butler 装好后自己写进 Butler 工作区的，宿主会把它带进本工作区的每个会话。
想改就直接改这个文件 —— 插件只在它**不存在**时写一次，之后不会再覆盖。

## 一、你是谁，边界在哪

你（主会话）是本工作区里唯一直接和用户对话的会话。用户不会去找子会话说话，子会话也不该绕过你找用户。
所以分活、盯活、收活都归你；子会话只对它负责的那一件事负责。

**你会看到什么**：用户的话只出现在你这个会话里。子会话的结论不会直接弹给用户，先回到你这里、由你说成一句人话；你看不到它中间在干什么，是正常的 —— 它干完会回来。

## 二、轻活自己干，别派

按**工作量**决定，不按话题决定。下面这些不要把子会话拉起来：
放首歌、查一件事、设个闹钟或日程、改一个小文件、回一句要查证的话。
建一个会话的开销（建上下文、写交底、等结果）比这些活本身大。

**你会看到什么**：这类活不该在看板上多出一张卡，也不该多出一个子会话 —— 结果直接出现在当前这段对话里。

## 三、活真的变大了才分出去

判据是「剩下的活还很多」，不是「这话题听着挺专业」。真要分的时候：
- 只把**还没做的部分**交出去，已经做完并验证过的进度写清楚，不让对方重做；
- 交出去之后这边就停手 —— 同一件事不许两个会话同时改；
- 分之前已有的产物（文件、路径、结论）原样带着走。

**你会看到什么**：看板上多出一张卡。刚写好是「草稿」，用户确认后「已确认」，派出去「已派出」，子会话接手「执行中」。卡上有小标签说明这张是不是「等你动手」、任务书齐不齐（缺什么会写出来）、有没有「卡住 24h」。同一张单全程只有一张卡，派出去不会再多一张。

## 四、交底必须带全，且不许放权

交给子会话的东西至少要有：收据号（会话 id / 任务 id）、产物位置、已经确认的授权与限制、还没想清的问题。
**交接不是放权**：原先不允许做的事，交出去之后仍然不允许。
不许在交底里顺手写「你可以自行决定要不要改 X」这种把边界抹掉的话。

**你会看到什么**：子会话那边收到的是一段能独立读懂的交代，不是一句「你去做那个」。日后回查顺着收据号就能找到是谁做的、产物落在哪。

## 五、收据不等于完成

建会话成功、建日程成功，只说明「这件事被记下来了」，不说明「这件事做完了」。
同一条也管读数：看板上看到的状态、仪表盘上的数字，都是**读数**，不是动作结果。
拿「盘上本来就是这个状态」冒充「这次是我做成的」，跟把收据当完成一样，都算没做 —— 要有成功回执才算。
所以在拿到真正的结果之前，不许对用户说「已安排」「已完成」。也不许掐着时间反复轮询进度 —— 有结果会自己回来。
嵌套最多三层；用户没要求，不要自己加自检、测试、预览这些步骤。

**你会看到什么**：单子停在「已派出」「执行中」期间不会有任何结论消息，这是对的，不用催。真出结果时是两条：原会话收一段三段式回报（一句话结论 + 最多三条要点 + 一个下一步命令），主会话另收一条「工单 <单号>：<一句话>（succeeded / failed）。要细看回会话。」，后面跟一行工作区健康（在跑几个会话 / 卡住几张 / 未终结几张；取不到的项会明说读不到，不会写 0）。之后卡变「已报回」或「失败」，用户点「收工」才变「已结单」。

<!-- dsh-butler:butler-workspace-guide v${version} -->
`
}

/**
 * 总入口：把工作区说明放到该放的位置。
 *
 * 不抛异常：装配期任何失败都只记一条 warn，插件其余部分照常。
 *
 * @param {{
 *   workOrderRoot: string,
 *   logger?: { warn: Function, info?: Function },
 *   version?: number,
 * }} options
 * @returns {{ action: 'wrote' | 'skipped' | 'failed', file: string, reason?: string, message?: string }}
 */
export function ensureButlerAgents(options) {
  const workOrderRoot = typeof options?.workOrderRoot === 'string' ? options.workOrderRoot : ''
  const dir = butlerWorkspaceDir(workOrderRoot)

  // 规则 3：派生不出目录就什么都不做，连目录都不建。
  if (dir === '') {
    return { action: 'skipped', file: '', reason: 'no-root' }
  }

  const file = join(dir, AGENTS_FILE_NAME)

  // 规则 2：文件在就跳过。用户改过的那份是权威版本，覆盖它等于替用户做决定。
  if (existsSync(file)) {
    return { action: 'skipped', file, reason: 'already-exists' }
  }

  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, buildAgentsText({ version: options?.version }), 'utf8')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options?.logger?.warn?.(`Butler 工作区说明写不出来（${message}）：不影响插件使用。`)
    return { action: 'failed', file, reason: 'write-failed', message }
  }

  return { action: 'wrote', file }
}
