/**
 * 命令元数据表 + 帮助渲染 —— 单包唯一真源。
 *
 * 三个命令共用一个插件：
 *   /dev-hub            路由到六条链（只判定，不实现）
 *   /dsh-plugin-team    任务书与团队编排（七个动作）
 *   /butler             管家一屏入口（面板 / 自动动作 / 四个短写）
 *
 * t35 合并要点：
 *   1. 两个命令的元数据在同一张表里，帮助只从这张表 + ROUTES + 阶段表渲染。
 *   2. 每个 CommandDef 带 `parse`（各自 rawInput 解析）与 `handler` 适配器；
 *      适配器负责把宿主传进来的 invocation 归一成 handler 需要的 input。
 *   3. 不引任何命令框架：帮助文本由 renderHelp 生成。
 */

import { ROUTES } from '../services/router.js'
import { renderStageTable } from '../stages.js'
import { hubHandler, parseInvocation as parseHubInput } from './dev-hub.js'
import { teamHandler, parseInvocation as parseTeamInput } from './dsh-plugin-team.js'
import { butlerHandler, parseInvocation as parseButlerInput } from './butler.js'

/**
 * 把宿主 invocation 归一成 handler 需要的 input：有 rawInput 就先解析，已解析的直接用。
 *
 * @param {(rawInput: string) => object} parse
 * @param {object} invocationOrInput
 * @returns {object}
 */
function normalize(parse, invocationOrInput) {
  if (invocationOrInput && typeof invocationOrInput.rawInput === 'string') {
    return parse(invocationOrInput.rawInput)
  }
  return invocationOrInput && typeof invocationOrInput === 'object' ? invocationOrInput : {}
}

/**
 * @typedef {object} CommandArg
 * @property {string} name
 * @property {string} type
 * @property {boolean} required
 * @property {string} description
 */

/**
 * @typedef {object} CommandOption
 * @property {string} name
 * @property {string} type
 * @property {any} default
 * @property {string[]} [enum]
 * @property {string} description
 */

/**
 * @typedef {object} CommandDef
 * @property {string} id
 * @property {string} name
 * @property {string} usage
 * @property {string} summary
 * @property {CommandArg[]} args
 * @property {CommandOption[]} options
 * @property {string[]} subcommands
 * @property {string[]} examples
 * @property {'none'|'draft'|'irreversible'} sideEffect
 * @property {(rawInput: string) => object} parse
 * @property {(runtime: object, input: object) => Promise<object>} handler
 */

/** @type {CommandDef[]} */
export const COMMANDS = [
  {
    id: '/dev-hub',
    name: 'dev-hub',
    usage: '/dev-hub <request> [--chain=<id>] [--dry-run=<true|false>]',
    summary:
      '把一句开发请求路由到六条开发链之一，并说明会加载哪个 skill、会不会产生不可逆动作。用户说要做插件、传仓库、发 npm、代码被改乱了而没说走哪条时用它。不执行发布，不代写对外发言。',
    args: [{ name: 'request', type: 'string', required: true, description: '用户原话，原样传入，不预处理' }],
    options: [
      {
        name: 'chain',
        type: 'enum',
        default: '',
        enum: ['sourcing', 'constraint', 'team', 'repo', 'publish', 'checkup'],
        description: '留空 = 按路由表判定；填了就走指定链',
      },
      {
        name: 'dry-run',
        type: 'boolean',
        default: true,
        description: '默认 true：只报告走哪条链、加载哪个 skill，不落盘不派活',
      },
    ],
    subcommands: ['sourcing', 'constraint', 'team', 'repo', 'publish', 'checkup'],
    examples: [
      '/dev-hub 我想做一个把剪贴板历史变成搜索面板的插件',
      '/dev-hub 帮我按团队流程分片写码 --chain=team --dry-run=false',
      '/dev-hub 把这个插件传到 GitHub',
    ],
    sideEffect: 'draft',
    parse: parseHubInput,
    handler: (runtime, invocationOrInput) => hubHandler(runtime, normalize(parseHubInput, invocationOrInput)),
  },
  {
    id: '/dsh-plugin-team',
    name: 'dsh-plugin-team',
    usage:
      '/dsh-plugin-team <objective> [--action=plan|confirm|dispatch|status|report|pin|cleanup] [--work-order=<id>] [--confirm-id=<id>] [--evidence=<text>] [--pinned=<true|false>] [--template=standard|slim|scaled]',
    summary:
      '把一款 DSH 插件的开发跑成一支智能体团队：产任务书与任务图、确认任务书、按就绪集派活、读状态机、收终态报告。用户明确要按团队流程写插件或查任务书进度时用它。不建远端仓库、不 git push、不发 npm。',
    args: [{ name: 'objective', type: 'string', required: true, description: '一句话目标产物（任务书的 goal）' }],
    options: [
      {
        name: 'action',
        type: 'enum',
        default: 'plan',
        enum: ['plan', 'confirm', 'dispatch', 'status', 'report', 'pin', 'cleanup'],
        description: 'plan 产任务书 / confirm 确认 / dispatch 派活 / status 读状态 / report 收终态 / pin 钉住 / cleanup 清理',
      },
      {
        name: 'work-order',
        type: 'string',
        default: '',
        description: 'confirm / dispatch / status / report / pin 必填；plan 留空表示新建',
      },
      {
        name: 'confirm-id',
        type: 'string',
        default: '',
        description: 'dispatch 时可选：带上确认卡返回的 confirmId 可与本单确认记录对账；不传按状态机判定',
      },
      {
        name: 'evidence',
        type: 'string',
        default: '',
        description: 'report 时可选：执行体终态证据（命令输出、文件列表）',
      },
      {
        name: 'pinned',
        type: 'boolean',
        default: '',
        description: 'pin 时可选：true 钉住（默认），false 取消钉住',
      },
      {
        name: 'template',
        type: 'enum',
        default: 'standard',
        enum: ['standard', 'slim', 'scaled'],
        description: '标准档 / 精简档 / 含 client 的扩容档',
      },
    ],
    subcommands: [],
    examples: [
      '/dsh-plugin-team 做一个把剪贴板历史变成搜索面板的插件',
      '/dsh-plugin-team 确认 --action=confirm --work-order=wo-1',
      '/dsh-plugin-team 派活 --action=dispatch --work-order=wo-1 --confirm-id=wo-1#confirm-1',
      '/dsh-plugin-team 看进度 --action=status --work-order=wo-1',
      '/dsh-plugin-team 钉住 --action=pin --work-order=wo-1',
      '/dsh-plugin-team 清理 --action=cleanup',
    ],
    sideEffect: 'draft',
    parse: parseTeamInput,
    handler: (runtime, invocationOrInput) => teamHandler(runtime, normalize(parseTeamInput, invocationOrInput)),
  },
  {
    id: '/butler',
    name: 'butler',
    usage: '/butler [<一句话> | dashboard | show <id> | pin <id> | unpin <id> | cleanup | doctor]',
    summary:
      '管家一屏入口：不带参数看全部工单（状态翻成人话、按需要你动手与钉住优先排序）；带一句话直接开工（不传 --action 时按状态自动判定）；show / pin / unpin / cleanup 是四个高频动作的短写；doctor 自检桌面使用说明文件在不在、加 --rewrite-guide 重写一份。界面上的「默认模型 + 思考档位」由客户端存进 `/api/dsh-butler/settings`（与 work_orders 同级的 settings.json），建子会话时读它填 agentOptions。不建远端、不 git push、不发 npm。',
    args: [{ name: 'text', type: 'string', required: false, description: '一句话目标，或 show / pin / unpin / cleanup <id> / doctor [--rewrite-guide]' }],
    options: [],
    subcommands: ['dashboard', 'show', 'pin', 'unpin', 'cleanup', 'doctor'],
    examples: [
      '/butler',
      '/butler 做一个把剪贴板历史变成搜索面板的插件',
      '/butler show wo-1',
      '/butler pin wo-1',
      '/butler dashboard',
      '/butler cleanup',
      '/butler doctor',
      '/butler doctor --rewrite-guide',
    ],
    sideEffect: 'draft',
    parse: parseButlerInput,
    handler: (runtime, invocationOrInput) => butlerHandler(runtime, normalize(parseButlerInput, invocationOrInput)),
  },
]

/**
 * 从元数据 + 六条链 + 阶段表渲染帮助文本。
 *
 * @param {CommandDef[]} [defs]
 * @returns {string}
 */
export function renderHelp(defs = COMMANDS) {
  const lines = []

  lines.push(
    '定位：插件市场负责「从哪装」，dsh-butler 负责「在我这儿造」——它不是市场，是把一句开发请求送到该走的链、并把它写成可跑插件的总入口。',
  )
  lines.push('')

  for (const definition of defs) {
    lines.push(`用法：${definition.usage}`)
    lines.push(`说明：${definition.summary}`)
    lines.push('')

    lines.push('参数：')
    for (const arg of definition.args) {
      lines.push(`  <${arg.name}>${arg.required ? '（必填）' : '（可选）'}  ${arg.description}`)
    }
    if (definition.args.length === 0) lines.push('  （无）')
    lines.push('')

    lines.push('选项：')
    for (const option of definition.options) {
      const choices = option.enum ? `，可选 ${option.enum.join(' / ')}` : ''
      lines.push(`  --${option.name}=<${option.type}>  默认 ${JSON.stringify(option.default)}${choices}`)
      lines.push(`      ${option.description}`)
    }
    if (definition.options.length === 0) lines.push('  （无）')
    lines.push('')

    lines.push('示例：')
    for (const example of definition.examples) lines.push(`  ${example}`)
    lines.push('')
  }

  // 六条链的表格由 ROUTES 单点渲染：改路由只改 router.js。
  lines.push('六条链（你说什么 → 走哪条 → 加载哪个 skill → 产出 → 副作用）：')
  for (const route of ROUTES) {
    lines.push('')
    lines.push(`  ${route.chain}   [${route.sideEffect}]`)
    lines.push(`    你说：${(route.examples || []).join(' / ') || route.keywords.slice(0, 3).join(' / ')}`)
    lines.push(`    走：${route.skill}    产出：${route.produce}`)
  }
  lines.push('')

  lines.push(renderStageTable())
  lines.push('')
  lines.push(
    '差异点：审查契约——实现者不审自己 + 二值 verdict（pass / needs_revision）+ findings 带 requiredFix。同类工具有编排，但这三件通常没有。',
  )

  return lines.join('\n')
}

/**
 * @param {CommandDef[]} defs
 * @param {string} idOrName
 * @returns {CommandDef | undefined}
 */
export function findCommand(defs, idOrName) {
  const key = String(idOrName === undefined || idOrName === null ? '' : idOrName).replace(/^\//, '')
  return defs.find(
    (definition) => definition.name === key || definition.id === `/${key}` || definition.id === idOrName,
  )
}
