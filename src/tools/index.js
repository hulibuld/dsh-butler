/**
 * 工具 DSL（模型可见层）—— 单包唯一真源。
 *
 * t35 合并要点：两包各有一个工具（dev_hub_route / plugin_team），合并成一份工厂，
 * 由 src/index.js 一次构造、注册与日志共用同一数组（不重复调用取 length）。
 *
 * 形状按取证到的宿主契约：ToolSchema { name, description, parameters }
 *                         + output { schema, render }
 *                         + execute(args, exec)
 *
 * description 三句为限：做什么 / 什么时候该调 / 不该做什么。
 * parameters 不冗余：不放 userId / sessionId / timestamp / verbose，
 * 每个字段都在 execute 里被真正读到。
 */

import { hubHandler } from '../commands/dev-hub.js'
import { teamHandler } from '../commands/dsh-plugin-team.js'
import { SERVICE_NAME } from '../services/team-service.js'
import {
  buildCatalog,
  classifyDomain,
  classifyTaskState,
  pickBranch,
  pickLeaf,
  planTeam,
} from '../services/router.js'
import { readSkillsIndex } from '../services/skills-index.js'

/** dev_hub_route 的返回结构。只让模型知道长什么样，不做校验。 */
const ROUTE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    chain: { type: 'string' },
    skill: { type: 'string' },
    produce: { type: 'string' },
    sideEffect: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['ok'],
}

/** plugin_team 的返回结构。 */
const TEAM_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    workOrderId: { type: 'string' },
    status: { type: 'string' },
    template: { type: 'string' },
    taskCount: { type: 'number' },
    firstBatch: { type: 'array', items: { type: 'string' } },
    deferred: { type: 'array', items: { type: 'string' } },
    confirmId: { type: 'string' },
    confirmedTimes: { type: 'number' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['ok'],
}

/** butler_board 的返回结构。 */
export const BOARD_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    workOrders: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          goal: { type: 'string' },
          // F-04（t17 补齐）：这七个是 listWorkOrders 逐单派生出来的字段。不声明就等于
          // 告诉消费方「它们不会出现」，下游按 schema 读会读空。
          humanStatus: { type: 'string' },
          needsYou: { type: 'boolean' },
          attention: { type: 'string' },
          digest: { type: 'string' },
          pinned: { type: 'boolean' },
          archived: { type: 'boolean' },
          stalled: { type: 'boolean' },
        },
      },
    },
    // F-04（t10 修复）：listWorkOrders 的真实返回体还有注意力预算与停滞派生，
    // 不声明就等于告诉消费方「这几个字段不会出现」，下游按 schema 读会读空。
    attentionBudget: { type: 'object' },
    degradedListing: { type: 'object' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['ok'],
}

/** butler_route 的返回结构。五层共用一份：只声明模型会读到的字段，不做校验。 */
export const LAYER_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    level: { type: 'string' },
    message: { type: 'string' },
    // L0
    roots: { type: 'array', items: { type: 'object' } },
    total: { type: 'number' },
    // L1
    domain: { type: 'string' },
    confidence: { type: 'string' },
    reason: { type: 'string' },
    needsClarify: { type: 'boolean' },
    question: { type: 'string' },
    // L2
    branchId: { type: 'string' },
    label: { type: 'string' },
    candidates: { type: 'array', items: { type: 'string' } },
    skill: { type: 'string' },
    title: { type: 'string' },
    when: { type: 'string' },
    sideEffect: { type: 'string' },
    chain: { type: 'string' },
    needsMoreBranch: { type: 'boolean' },
    options: { type: 'array', items: { type: 'object' } },
    // L3
    kind: { type: 'string' },
    orderId: { type: 'string' },
    needsConfirm: { type: 'boolean' },
    // L4
    reuse: { type: 'string' },
    memberRole: { type: 'string' },
    effortHint: { type: 'string' },
    dependsOnExisting: { type: 'array', items: { type: 'string' } },
    // 通用
    code: { type: 'string' },
    item: { type: 'string' },
    alternative: { type: 'string' },
  },
  required: ['ok'],
}

const renderJson = (args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/** butler_route 认的六层，顺序即推进顺序。 */
const LAYER_IDS = ['catalog', 'domain', 'branch', 'leaf', 'taskState', 'teamPlan']

/**
 * @param {{ host: object, config: object, logger: object, service?: object }} runtime
 * @returns {object[]}
 */
export function createButlerTools(runtime) {
  return [
    {
      name: 'dev_hub_route',
      description: '把一句开发请求路由到六条开发链之一（立项 / 技术约束 / 团队 / 传仓库 / 发 npm / 体检），并回报要加载哪个 skill、会不会产生不可逆动作。用户说要做插件、传仓库、发 npm、代码被改乱了而没说走哪条时调用。不执行发布，不代写对外发言。',
      parameters: {
        type: 'object',
        properties: {
          request: { type: 'string', description: '用户原话，原样传入' },
          chain: {
            type: 'string',
            enum: ['sourcing', 'constraint', 'team', 'repo', 'publish', 'checkup'],
            description: '留空 = 按路由表判定；只有用户明确点名某条链时才填',
          },
          dryRun: {
            type: 'boolean',
            default: true,
            description: '默认 true：只报告路由结果，不落盘不派活',
          },
        },
        required: ['request'],
        additionalProperties: false,
      },
      output: { schema: ROUTE_OUTPUT_SCHEMA, render: renderJson },
      async execute(args) {
        const input = {
          request: typeof args?.request === 'string' ? args.request : '',
          chain: typeof args?.chain === 'string' ? args.chain : '',
          dryRun: args?.dryRun === undefined ? true : Boolean(args.dryRun),
        }
        return hubHandler(runtime, input)
      },
    },
    {
      name: 'plugin_team',
      description: '把一款 DSH 插件的开发跑成一支智能体团队：产任务书与任务图、确认任务书、按就绪集派活、读状态机、收终态报告。用户明确要按团队流程写插件或查某个任务书进度时调用。不建远端仓库、不 git push、不发 npm。',
      parameters: {
        type: 'object',
        properties: {
          objective: {
            type: 'string',
            description: '一句话目标产物（任务书的 goal）。仅 action=plan 必填；confirm / dispatch / status / report 请改传 workOrderId',
          },
          action: {
            type: 'string',
            enum: ['plan', 'confirm', 'pin', 'dispatch', 'status', 'report', 'cleanup'],
            default: 'plan',
            description: 'plan 产任务书 / confirm 确认 / pin 钉住 / dispatch 派活 / status 读状态 / report 收终态 / cleanup 清理',
          },
          workOrderId: {
            type: 'string',
            description: 'confirm / pin / dispatch / status / report 必填；plan 留空表示新建',
          },
          confirmId: {
            type: 'string',
            description: 'dispatch 可选：带上确认卡返回的 confirmId 可与本单确认记录对账；不传按状态机判定',
          },
          evidence: {
            type: 'string',
            description: 'report 可选：执行体终态证据（命令输出、文件列表）',
          },
          pinned: {
            type: 'boolean',
            description: 'pin 时可选：true 钉住（默认），false 取消钉住',
          },
          template: {
            type: 'string',
            enum: ['standard', 'slim', 'scaled'],
            default: 'standard',
            description: '标准档 / 精简档 / 含 client 的扩容档',
          },
        },
        // 不写死 required: ['objective']——dispatch / status / report 用不到它，
        // 逼模型为一个无意义字段编内容会污染任务书。改由 teamHandler 按 action 校验。
        required: [],
        additionalProperties: false,
      },
      output: { schema: TEAM_OUTPUT_SCHEMA, render: renderJson },
      async execute(args) {
        const input = {
          objective: typeof args?.objective === 'string' ? args.objective : '',
          action: typeof args?.action === 'string' ? args.action : 'plan',
          workOrderId: typeof args?.workOrderId === 'string' ? args.workOrderId : '',
          template: typeof args?.template === 'string' ? args.template : '',
          confirmId: typeof args?.confirmId === 'string' ? args.confirmId : '',
          evidence: typeof args?.evidence === 'string' ? args.evidence : '',
          pinned: typeof args?.pinned === 'boolean' ? args.pinned : undefined,
          // F-01：工具通道代表模型在调用；draft 态不允许它自报「用户确认」。
          initiatedBy: 'model',
        }
        return teamHandler(runtime, input)
      },
    },
    {
      name: 'butler_board',
      description: '列出全部工单，供管家面板展示：状态已翻成人话（等你确认 / 正在干 / 干完了等你验收），按「需要你动手」与钉住优先排序。用户问「现在都有什么活在跑」「我的任务到哪了」时调用。只读，不改状态、不派活。',
      parameters: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
      output: { schema: BOARD_OUTPUT_SCHEMA, render: renderJson },
      async execute() {
        const service = runtime?.service
          ?? (typeof runtime?.host?.get === 'function' ? runtime.host.get(SERVICE_NAME) : undefined)
          ?? runtime?.host?.[SERVICE_NAME]
        if (!service || typeof service.listWorkOrders !== 'function') {
          return { ok: false, code: 'E_HOST_API_MISSING', message: 'pluginTeam 服务没挂上，面板读不到工单。' }
        }
        return service.listWorkOrders()
      },
    },
    {
      name: 'butler_route',
      description: '分层选路：一次只回答一层——catalog 出目录清单（此时先别读任何 SKILL.md）、domain 判这是文学还是非文学、branch/leaf 往里定到具体 skill（needsMoreBranch 为真就按 options 再问一句）、taskState 判这事是接着旧单还是新活、teamPlan 出派活建议。拿不准会给你 needsClarify / needsConfirm 和一句现成的反问，照问即可。只判定，不读正文、不发消息、不建团队、不写工单。',
      parameters: {
        type: 'object',
        properties: {
          level: {
            type: 'string',
            enum: ['catalog', 'domain', 'branch', 'leaf', 'taskState', 'teamPlan'],
            description: '这次只问哪一层；按 catalog → domain → branch → leaf → taskState → teamPlan 顺序推进',
          },
          request: { type: 'string', description: '用户原话，原样传入（catalog 可省略）' },
          domain: { type: 'string', description: 'branch 层必填：上一层给的两个领域 id 之一' },
          branchId: { type: 'string', description: 'leaf 层必填：branch 层给的 branchId' },
          openOrders: {
            type: 'array',
            description: 'taskState / teamPlan 用：手上未终态的单，元素含 id、goal',
            items: { type: 'object' },
          },
          roster: {
            type: 'array',
            description: 'teamPlan 用：可派的角色名单，元素是角色名或 { role }',
            items: { type: 'string' },
          },
        },
        required: ['level'],
        additionalProperties: false,
      },
      output: { schema: LAYER_OUTPUT_SCHEMA, render: renderJson },
      async execute(args) {
        const level = typeof args?.level === 'string' ? args.level : ''
        const request = typeof args?.request === 'string' ? args.request : ''
        const index = await readSkillsIndex()

        /** 五层共用：从目录清单里按 id 取节点。 */
        const catalog = buildCatalog(index)
        const nodeOf = (id) => {
          for (const root of catalog.roots) {
            if (root.id === id) return root
            for (const branch of root.children) {
              if (branch.id === id) return branch
            }
          }
          return null
        }

        if (level === 'catalog') return catalog

        if (level === 'domain') return classifyDomain(request)

        if (level === 'branch') {
          const wanted = typeof args?.domain === 'string' && args.domain !== ''
            ? args.domain
            : (classifyDomain(request).domain ?? '')
          const node = nodeOf(wanted)
          if (!node) {
            return { ok: false, level: 'branch', code: 'E_ROUTE_UNRESOLVED', message: '没有「' + wanted + '」这棵树：先跑一次 level:"catalog" 看有哪两棵。' }
          }
          return pickBranch(request, node)
        }

        if (level === 'leaf') {
          const branchId = typeof args?.branchId === 'string' ? args.branchId : ''
          const node = branchId === '' ? null : nodeOf(branchId)
          if (!node || !Array.isArray(node.skills)) {
            return { ok: false, level: 'leaf', code: 'E_ROUTE_UNRESOLVED', message: '「' + (branchId || '（空）') + '」不是一个分支：先跑 level:"branch" 拿到 branchId。' }
          }
          return pickLeaf(request, node)
        }

        if (level === 'taskState') {
          const state = classifyTaskState({ request, openOrders: args?.openOrders })
          return state
        }

        if (level === 'teamPlan') {
          const taskState = classifyTaskState({ request, openOrders: args?.openOrders })
          const domainId = classifyDomain(request).domain ?? ''
          const root = nodeOf(domainId)
          let leaf = {}
          if (root) {
            const branch = pickBranch(request, root)
            if (branch.ok) {
              const branchNode = nodeOf(branch.branchId)
              if (branchNode) leaf = pickLeaf(request, branchNode)
            }
          }
          return planTeam({ request, leaf, taskState, roster: args?.roster })
        }

        return {
          ok: false,
          code: 'E_ROUTE_UNRESOLVED',
          message: 'level 只认 ' + LAYER_IDS.join(' / ') + '；这次收到的是「' + (level || '（空）') + '」。',
        }
      },
    },
  ]
}
