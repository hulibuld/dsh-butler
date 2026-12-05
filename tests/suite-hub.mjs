/**
 * 冒烟测试：用一个假 ctx 跑通装配与六条链。
 *
 * 目的：让「包能解析、命令能注册、帮助能读懂、路由判断对」有可复现证据，
 * 而不必先装进 profile。假 ctx 只实现 apply 真正用到的那几个成员：
 *   effect(fn) / on(name, fn) / get(serviceName)
 *
 * 跑法：node tests/smoke.mjs（或 npm run smoke）
 * 不在 package.json 的 files 白名单里，不会被打进包。
 */

import { apply } from '../src/index.js'
import { COMMANDS, renderHelp, findCommand } from '../src/commands/index.js'
import { ROUTES, resolve } from '../src/services/router.js'
import { normalizeConfig } from '../src/config.js'
import { checkDshVersion, compareVersions } from '../src/lib/version.js'
import { collectDashboard, createFsIo, renderDashboard, snapshotFingerprint } from '../src/services/dashboard.js'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { teamHandler } from '../src/commands/dsh-plugin-team.js'
import { toMs } from '../src/core/state-machine.js'

let failed = 0
const lines = []

function ok(name, condition, detail) {
  if (condition) {
    lines.push(`PASS  ${name}`)
    return
  }
  failed += 1
  lines.push(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
}

/** 造一个假宿主：记录注册了什么，behavior 可注入 pluginTeam。 */
function makeHost(options = {}) {
  const registered = { commands: [], tools: [], effects: 0, listeners: [] }
  const host = {
    dsh: options.dshVersion ? { version: options.dshVersion } : undefined,
    effect(fn) {
      registered.effects += 1
      const off = fn()
      return () => {
        if (typeof off === 'function') off()
      }
    },
    on(name, fn) {
      registered.listeners.push(name)
      return () => {
        const index = registered.listeners.indexOf(name)
        if (index >= 0) registered.listeners.splice(index, 1)
      }
    },
    get(serviceName) {
      if (serviceName === 'commands') {
        return {
          register(definition) {
            registered.commands.push(definition)
            return () => {
              const index = registered.commands.indexOf(definition)
              if (index >= 0) registered.commands.splice(index, 1)
            }
          },
        }
      }
      if (serviceName === 'tools') {
        return {
          register(definition) {
            registered.tools.push(definition)
            return () => {
              const index = registered.tools.indexOf(definition)
              if (index >= 0) registered.tools.splice(index, 1)
            }
          },
        }
      }
      if (serviceName === 'pluginTeam') return options.pluginTeam
      return undefined
    },
  }
  return { host, registered }
}

async function invoke(host, registered, rawInput) {
  const definition = registered.commands[0]
  const invocation = { commandId: 'c1', agent: { id: 'a1' }, rawInput, attachments: [], signal: new AbortController().signal }
  return definition.handler(invocation)
}

async function main() {
  // 1. 装配：命令 + 工具 + 副作用都注册上
  const { host, registered } = makeHost({ dshVersion: '0.2.0-rc.1' })
  const dispose = apply(host, {})
  ok('commands 注册了 3 条', registered.commands.length === 3, `实际 ${registered.commands.length}`)
  ok('注册名不带斜杠', registered.commands[0]?.name === 'dev-hub', String(registered.commands[0]?.name))
  ok('tools 注册了 4 个', registered.tools.length === 4, `实际 ${registered.tools.length}`)
  // 断言名与判据曾经不一致（名字写 1 个，判的是 === 2）。现在按订阅类型分开数：
  // 只读广播两条（commands/change、tools/change），加一条拦截点（tools/pre-execute）。
  // 分开数的理由：以后再加订阅时，这条不该跟着误伤 —— 它守的是「三类都订上了」。
  const watched = registered.listeners.filter((n) => n === 'commands/change' || n === 'tools/change')
  const gated = registered.listeners.filter((n) => n === 'tools/pre-execute')

  // 只读广播两条是**无条件**要的：它们只是旁听，不拦任何东西。
  ok('effects 注册：只读广播两条（commands/change + tools/change）',
    watched.length === 2,
    `广播 ${watched.length}（${watched.join(',')}）`)

  // 闸门挂不挂**取决于有没有审查能力**，不是无条件一条。
  //
  // 这里原先写 `gated.length === 1`，等于要求「不管有没有 reviewer 都得挂上」——
  // 而那正是那次事故的形状：本套件的 host 没有配 reviewer，挂上闸门之后
  // judge() 会把每一次工具调用判成 ask，宿主审批策略是 never 时等于全部拒绝。
  //
  // 改成两分支都断言，两个方向都钉住：
  //   没有 reviewer → 宁可**不挂**（不替用户做判断）
  //   有 reviewer   → 必须挂上（功能不能被修掉）
  //
  // `suite-gate.mjs ⑯` 里有同源的两组断言，这里这条守的是「本套件这个 host 的装配形状」。
  // 这个文本替身没有网关配置（没有 routing.provider / routing.model），
  // 所以 apply() 装配出来的 reviewer 一定是 null —— 判据直接按事实写，
  // 不去猜一个不存在的字段。
  const hasReviewer = false
  if (hasReviewer) {
    ok('effects 注册：配了审查模型 → 闸门必须挂上（tools/pre-execute 一条）',
      gated.length === 1,
      `闸门 ${gated.length}（${gated.join(',')}）`)
  } else {
    ok('effects 注册：没配审查模型 → 闸门不挂（挂上会把每个工具调用判成 ask）',
      gated.length === 0,
      `闸门 ${gated.length}（${gated.join(',')}）—— 若有值说明在无审查能力时仍挂了闸`)
  }
  ok('工具名正确', registered.tools[0]?.name === 'dev_hub_route', String(registered.tools[0]?.name))

  // 2. 帮助文本：六条链各自指到 skill
  const help = renderHelp()
  for (const route of ROUTES) {
    ok(`帮助里有 ${route.chain} → ${route.skill}`, help.includes(route.chain) && help.includes(route.skill))
  }
  ok('帮助里有用法与示例', help.includes('/dev-hub <request>') && help.includes('--dry-run'))
  ok('findCommand 认带斜杠的名', findCommand(COMMANDS, '/dev-hub')?.name === 'dev-hub')

  // 3. 六条链各命中一次（dryRun）
  const cases = [
    ['我想做一个把剪贴板历史变成搜索面板的插件', 'sourcing'],
    ['cordis 里 effect 怎么写', 'constraint'],
    ['帮我按团队流程分片写码', 'team'],
    ['把这个插件传到 GitHub', 'repo'],
    ['发到 npm 上', 'publish'],
    ['代码被 AI 改乱了不敢动', 'checkup'],
  ]
  for (const [text, expected] of cases) {
    const result = await invoke(host, registered, text)
    const parsed = JSON.parse(result.text.slice(result.text.indexOf('\n') + 1))
    ok(`路由「${text.slice(0, 8)}…」→ ${expected}`, parsed.chain === expected, `实际 ${parsed.chain}`)
    ok(`  ${expected} 是 dryRun`, parsed.dryRun === true)
  }

  // 4. 不可逆动作在默认配置下只出草稿
  const irreversible = await invoke(host, registered, '发到 npm 上 --dry-run=false')
  ok('发 npm 返回 error 类', irreversible.kind === 'error', irreversible.kind)
  ok('错误码是 E_IRREVERSIBLE_NEEDS_CONFIRM', irreversible.text.includes('E_IRREVERSIBLE_NEEDS_CONFIRM'), irreversible.text)
  ok('草稿里带四步', irreversible.text.includes('草稿') && irreversible.text.includes('1. ') && irreversible.text.includes('4. '))

  // 5. 越界条目被拦
  const outOfScope = await invoke(host, registered, '能不能多机部署')
  ok('越界返回 E_OUT_OF_SCOPE', outOfScope.text.includes('E_OUT_OF_SCOPE'), outOfScope.text)

  // 6. 未命中路由表
  const unknown = await invoke(host, registered, '今天天气怎么样')
  ok('未命中返回 E_CHAIN_UNKNOWN', unknown.text.includes('E_CHAIN_UNKNOWN'), unknown.text)

  // 7. 单包：team 链在同一包内转调，不再有「另一个插件没装」这个状态
  const teamDelegated = await invoke(host, registered, '帮我按团队流程分片写码 --chain=team --dry-run=false')
  ok('team 链在同一包内转调成功（不再是 E_CHAIN_NOT_INSTALLED）', teamDelegated.kind === 'success' && !teamDelegated.text.includes('E_CHAIN_NOT_INSTALLED'), String(teamDelegated.text).slice(0, 120))
  const irreversibleError = await invoke(host, registered, '发到 npm 上 --dry-run=false')
  ok('不可逆错误仍给出下一步', String(irreversibleError.text).includes('下一步'), String(irreversibleError.text).slice(0, 160))
  const afterTeam = await invoke(host, registered, '我想做个插件')
  ok('team 链之后别的链仍可用', afterTeam.kind === 'success', afterTeam.kind)

  // 8. team 链装上 pluginTeam → 转调成功
  let delegated = null
  const withTeam = makeHost({
    pluginTeam: {
      async planWorkOrder(input) {
        delegated = input
        return { workOrderId: 'wo-1', status: 'draft' }
      },
    },
  })
  const disposeTeam = apply(withTeam.host, {})
  const teamOk = await invoke(withTeam.host, withTeam.registered, '帮我按团队流程分片写码 --dry-run=false')
  ok('team 链转调 pluginTeam', teamOk.kind === 'success' && teamOk.text.includes('pluginTeam'), teamOk.text)
  ok('转调时传了 objective', typeof delegated?.objective === 'string' && delegated.objective.length > 0)

  // 9. 工具 execute 直通
  const tool = registered.tools[0]
  const toolResult = await tool.execute({ request: '我想做个插件', dryRun: true })
  ok('工具返回 ok + chain', toolResult.ok === true && toolResult.chain === 'sourcing', JSON.stringify(toolResult).slice(0, 120))
  const toolText = tool.output.render({}, toolResult)
  ok('工具 render 出 text block', toolText[0]?.type === 'text')

  // 10. 配置校验
  const bad = normalizeConfig({ logLevel: 'loud', chainsEnabled: ['nope'] })
  ok('非法 logLevel 被拒', bad.ok === false && bad.code === 'E_CONFIG_INVALID', JSON.stringify(bad).slice(0, 140))
  ok('非法链 id 被拒并列出字段', bad.ok === false && bad.fields.some((f) => f.path === 'chainsEnabled'))
  const aliased = normalizeConfig({ chains: { enabled: ['team'] } })
  ok('chains.enabled 别名可用', aliased.ok === true && aliased.config.chainsEnabled.join(',') === 'team')
  const defaults = normalizeConfig()
  ok('默认六条链全开', defaults.ok === true && defaults.config.chainsEnabled.length === 6)
  ok('provider 默认空串', defaults.ok === true && defaults.config.routing.provider === '')

  // 11. 版本比较（含 prerelease）
  ok('0.2.0-rc.1 在区间内', checkDshVersion('0.2.0-rc.1').ok === true)
  ok('0.3.0 超上界', checkDshVersion('0.3.0').ok === false)
  ok('0.1.0 低于下界', checkDshVersion('0.1.0').ok === false)
  ok('读不到版本时 skipped 不阻断', checkDshVersion(undefined).ok === true && checkDshVersion(undefined).skipped === true)
  ok('rc 比正式版小', compareVersions('0.2.0-rc.1', '0.2.0') < 0)
  ok('rc.1 < rc.2', compareVersions('0.2.0-rc.1', '0.2.0-rc.2') < 0)

  // 12. 卸载按反序回收
  dispose()
  ok('卸载后命令清空', registered.commands.length === 0, `剩 ${registered.commands.length}`)
  ok('卸载后工具清空', registered.tools.length === 0, `剩 ${registered.tools.length}`)
  disposeTeam()

  // 13. resolve 纯函数边界
  ok('空请求被拒', resolve('').ok === false)
  ok('被关掉的链不回落到别的链', resolve('发到 npm', ['sourcing']).ok === false)

  // 14. 仪表盘聚合（t2）：可得 / 不可得 / 排序稳定 / 快照幂等 / 空目录不抛 / 只读
  const makeIo = (data) => {
    const calls = []
    return {
      calls,
      now: () => 1794237000000,
      readLedger: async () => {
        calls.push('readLedger')
        return data.ledger ?? null
      },
      listOrders: async () => {
        calls.push('listOrders')
        return data.orders ?? []
      },
      statTree: async () => {
        calls.push('statTree')
        return data.files ?? []
      },
      listSnapshots: async () => {
        calls.push('listSnapshots')
        return data.snapshots ?? []
      },
      listBackupDirectories: async () => {
        calls.push('listBackups')
        return data.backups ?? []
      },
      listBackupFiles: async () => {
        calls.push('listBackupFiles')
        return data.backupFiles ?? []
      },
    }
  }

  const ledgerFixture = {
    config: { currency: 'CNY', fxRates: { CNY: 7 } },
    days: {
      '2026-11-08': {
        date: '2026-11-08',
        input: 100, output: 10, cacheRead: 5, cacheWrite: 0, reasoning: 0, calls: 2,
        cost: 0.5, costCny: 3.5,
        byProviderModel: { 'p:a': { calls: 2, cost: 0.5, costCny: 3.5, input: 100, output: 10 } },
      },
      '2026-11-09': {
        date: '2026-11-09',
        input: 200, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 4,
        cost: 1, costCny: 7,
        byProviderModel: { 'q:b': { calls: 4, cost: 1, costCny: 7, input: 200, output: 20 } },
      },
    },
  }

  const ioFull = makeIo({
    ledger: ledgerFixture,
    orders: [
      { id: 'wo-2', status: 'running', updatedAt: '2026-11-09T00:00:00.000Z' },
      { id: 'wo-1', status: 'draft', updatedAt: '2026-11-08T00:00:00.000Z' },
      { id: 'wo-3', status: 'draft', updatedAt: '2026-11-07T00:00:00.000Z' },
    ],
    files: [
      { path: 'wo-1/1.json', bytes: 100, mtime: Date.parse('2026-11-08T00:00:00.000Z') },
      { path: 'wo-2/1.json', bytes: 200, mtime: Date.parse('2026-11-09T00:00:00.000Z') },
    ],
    backups: [{ name: 'zimeiti-rules2-20261108', createdAt: '2026-11-08T08:00:00.000Z' }],
  })

  const snapA = await collectDashboard({ io: ioFull })
  const byId = (snap, id) => snap.metrics.find((item) => item.id === id)

  ok(
    '仪表盘 token 用量可得且跨天累加',
    byId(snapA, 'usage')?.available === true && byId(snapA, 'usage').value.total.input === 300 && byId(snapA, 'usage').value.total.calls === 6,
    JSON.stringify(byId(snapA, 'usage')).slice(0, 160),
  )
  ok(
    '仪表盘 花费可得且给出按天序列与平均单价',
    byId(snapA, 'cost')?.available === true && byId(snapA, 'cost').value.days.length === 2 && byId(snapA, 'cost').value.avgUnitCost === 1.75,
    JSON.stringify(byId(snapA, 'cost')).slice(0, 200),
  )
  ok(
    '仪表盘 首字延迟不可用且带具体原因',
    byId(snapA, 'latency')?.available === false && typeof byId(snapA, 'latency').reason === 'string' && byId(snapA, 'latency').reason.includes('宿主未落盘'),
    String(byId(snapA, 'latency')?.reason),
  )
  ok(
    '仪表盘 失败率不可用且带具体原因',
    byId(snapA, 'failureRate')?.available === false && typeof byId(snapA, 'failureRate').reason === 'string' && byId(snapA, 'failureRate').reason.includes('宿主未落盘'),
    String(byId(snapA, 'failureRate')?.reason),
  )
  ok(
    '仪表盘 队列积压按状态计数',
    byId(snapA, 'backlog')?.available === true && byId(snapA, 'backlog').value.byStatus.draft === 2 && byId(snapA, 'backlog').value.byStatus.running === 1 && byId(snapA, 'backlog').value.open === 3,
    JSON.stringify(byId(snapA, 'backlog')).slice(0, 160),
  )
  ok(
    '仪表盘 磁盘增长给出文件数与字节数',
    byId(snapA, 'disk')?.available === true && byId(snapA, 'disk').value.files === 2 && byId(snapA, 'disk').value.totalBytes === 300,
    JSON.stringify(byId(snapA, 'disk')).slice(0, 160),
  )
  ok(
    '仪表盘 备份状态可得',
    byId(snapA, 'backup')?.available === true && byId(snapA, 'backup').value.latestDirectory?.name === 'zimeiti-rules2-20261108',
    JSON.stringify(byId(snapA, 'backup')).slice(0, 160),
  )
  ok(
    '仪表盘 指标顺序固定（排序稳定）',
    snapA.metrics.map((item) => item.id).join(',') === 'usage,cost,modelAvailability,latency,failureRate,backlog,disk,backup',
    snapA.metrics.map((item) => item.id).join(','),
  )

  const snapB = await collectDashboard({ io: ioFull })
  ok('仪表盘 同输入两次快照逐字节一致', JSON.stringify(snapA) === JSON.stringify(snapB))
  ok('仪表盘 快照指纹幂等', snapshotFingerprint(snapA) === snapshotFingerprint(snapB) && snapshotFingerprint(snapA).length > 0)

  const ioEmpty = makeIo({})
  const snapEmpty = await collectDashboard({ io: ioEmpty })
  ok('仪表盘 空目录不抛且八项都在', snapEmpty.metrics.length === 8 && snapEmpty.ioErrors.length === 0)
  ok(
    '仪表盘 空目录下可算项标不可用、不可算项仍是不可用',
    byId(snapEmpty, 'usage').available === false && byId(snapEmpty, 'backlog').available === false && byId(snapEmpty, 'latency').available === false,
    JSON.stringify(byId(snapEmpty, 'usage')).slice(0, 120),
  )
  ok(
    '仪表盘 只读：只调过六个读方法',
    ioEmpty.calls.length === 6 &&
      ioEmpty.calls.every((name) =>
        ['readLedger', 'listOrders', 'statTree', 'listSnapshots', 'listBackups', 'listBackupFiles'].includes(name),
      ),
    ioEmpty.calls.join(','),
  )

  // 15. 真实落盘只读自检：调用前后文件数与每单 rev 必须一致（任务书的「只读」口径）
  const realHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : `${process.env.HOME}/.dsh`
  const realRoot = `${realHome}/butler/work_orders`
  const countFiles = (root) => {
    let files = 0
    const stack = [root]
    while (stack.length > 0) {
      const dir = stack.pop()
      let entries = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory()) stack.push(`${dir}/${entry.name}`)
        else if (entry.isFile()) files += 1
      }
    }
    return files
  }
  const readRevs = (root) => {
    let names = []
    try {
      names = readdirSync(root)
    } catch {
      return []
    }
    const out = []
    for (const name of names) {
      try {
        const index = JSON.parse(readFileSync(`${root}/${name}/index.json`, 'utf8'))
        out.push(`${index.id}:${index.rev}`)
      } catch {
        // 读不到的工单跳过
      }
    }
    return out.sort()
  }

  if (existsSync(realRoot)) {
    const beforeFiles = countFiles(realRoot)
    const beforeRevs = readRevs(realRoot)
    const realSnapshot = await collectDashboard({ io: createFsIo({ home: realHome }) })
    const afterFiles = countFiles(realRoot)
    const afterRevs = readRevs(realRoot)
    ok('仪表盘 真实落盘只读：文件数不变', beforeFiles === afterFiles, `${beforeFiles} -> ${afterFiles}`)
    ok(
      '仪表盘 真实落盘只读：每单 rev 不变',
      JSON.stringify(beforeRevs) === JSON.stringify(afterRevs) && beforeRevs.length > 0,
      `${beforeRevs.length} 单比对`,
    )
    ok('仪表盘 真实落盘快照仍出八项', realSnapshot.metrics.length === 8, String(realSnapshot.metrics.length))
  } else {
    ok('仪表盘 真实落盘只读：本机无 work_orders，跳过（不伪造通过率）', true)
  }

  // 16. t14：备份统计口径与模型分桶标签（旧标签不得再出现）
  const backupOf = (snap) => snap.metrics.find((item) => item.id === 'backup')
  const ioWithSnap = makeIo({
    orders: [{ id: 'wo-1', status: 'draft', updatedAt: '2026-11-08T00:00:00.000Z' }],
    files: [{ path: 'wo-1/1.json', bytes: 10, mtime: Date.parse('2026-11-08T00:00:00.000Z') }],
    backups: [
      { name: 'bak-a', createdAt: '2026-11-01T00:00:00.000Z' },
      { name: 'bak-b', createdAt: '2026-11-09T00:00:00.000Z' },
    ],
  })
  const snapWithSnapshots = await collectDashboard({
    io: ioWithSnap,
    snapshots: [
      { id: 'snap-1', createdAt: '2026-11-01T00:00:00.000Z', status: 'done', entryCount: 289 },
      { id: 'snap-2', createdAt: '2026-11-05T00:00:00.000Z', status: 'done', entryCount: 20 },
    ],
  })
  ok(
    '快照计数与条目数随注入的 fixture 变化（不是恒定 0）',
    backupOf(snapWithSnapshots).value.snapshotCount === 2 &&
      backupOf(snapWithSnapshots).value.entryCountTotal === 309 &&
      backupOf(snapWithSnapshots).value.directoryCount === 2 &&
      backupOf(snapWithSnapshots).value.latestDirectory.name === 'bak-b' &&
      backupOf(snapWithSnapshots).value.snapshotList.available === true,
    JSON.stringify(backupOf(snapWithSnapshots).value).slice(0, 240),
  )
  ok(
    '快照目录读成功但为空时如实报 0 条（不伪装成不可用）',
    backupOf(snapA).value.snapshotCount === 0 &&
      backupOf(snapA).value.snapshotList.available === true &&
      String(backupOf(snapA).value.snapshotList.source).includes('dsh-config-manager'),
    JSON.stringify(backupOf(snapA).value).slice(0, 260),
  )
  const ioSnapError = makeIo({ backups: [{ name: 'bak-x', createdAt: '2026-11-09T00:00:00.000Z' }] })
  ioSnapError.listSnapshots = async () => {
    throw new Error('EACCES: permission denied, scandir /x/dsh-config-manager/snapshots')
  }
  const snapSnapError = await collectDashboard({ io: ioSnapError })
  ok(
    '快照目录读不到时 available:false、计数为 null 且带读错原文',
    backupOf(snapSnapError).value.snapshotCount === null &&
      backupOf(snapSnapError).value.snapshotList.available === false &&
      String(backupOf(snapSnapError).value.snapshotList.reason).includes('EACCES'),
    JSON.stringify(backupOf(snapSnapError).value).slice(0, 260),
  )
  const renderedText = renderDashboard(snapA)
  ok('渲染文本不再出现旧标签「模型可用性」', !renderedText.includes('模型可用性'), renderedText.slice(0, 200))
  ok(
    '渲染文本出现新标签「模型用量分桶」并保留无探活限定',
    renderedText.includes('模型用量分桶') && renderedText.includes('无探活记录'),
    renderedText.slice(0, 200),
  )
  ok(
    '数据缺失时模型分桶与备份都 available:false 且 reason 非空',
    (() => {
      const modelMissing = snapEmpty.metrics.find((item) => item.id === 'modelAvailability')
      const backupMissing = snapEmpty.metrics.find((item) => item.id === 'backup')
      return (
        modelMissing.available === false && typeof modelMissing.reason === 'string' && modelMissing.reason.length > 0 &&
        backupMissing.available === false && typeof backupMissing.reason === 'string' && backupMissing.reason.length > 0
      )
    })(),
    JSON.stringify(snapEmpty.metrics.filter((item) => item.id === 'modelAvailability' || item.id === 'backup')).slice(0, 260),
  )

  // 17. t10 修复断言：F-01（模型不能替用户确认）、F-10/F-11/F-12（读错留痕、不把读不到当 0）、F-16（统一时间解析）
  let confirmCalled = false
  const modelConfirm = await teamHandler(
    { service: { confirmWorkOrder: async () => { confirmCalled = true; return { ok: true } } } },
    { action: 'confirm', workOrderId: 'wo-1', initiatedBy: 'model' },
  )
  ok(
    'F-01 模型经工具通道调 confirm 被拒，且 service 一次都没被调用',
    modelConfirm.ok === false && modelConfirm.code === 'E_TASK_CONTRACT_INVALID' && confirmCalled === false,
    JSON.stringify(modelConfirm).slice(0, 220),
  )

  const ioBroken = makeIo({ backups: [{ name: 'bak-x', createdAt: '2026-11-09T00:00:00.000Z' }] })
  ioBroken.statTree = async () => { throw new Error('EACCES: scandir /broken/work_orders') }
  ioBroken.listOrders = async () => { throw new Error('EACCES: scandir /broken/work_orders') }
  const snapBroken = await collectDashboard({ io: ioBroken })
  ok(
    'F-10/F-11 读错进 ioErrors，且 degradedListing.code 为 E_DASHBOARD_PARTIAL_READ',
    snapBroken.ioErrors.length >= 2 && snapBroken.degradedListing !== null && snapBroken.degradedListing.code === 'E_DASHBOARD_PARTIAL_READ',
    JSON.stringify(snapBroken.ioErrors).slice(0, 220),
  )
  const brokenDisk = snapBroken.metrics.find((item) => item.id === 'disk')
  ok(
    'F-12 读到 0 个文件且有读错时磁盘标不可用（不是 0）',
    brokenDisk.available === false && typeof brokenDisk.reason === 'string' && brokenDisk.reason.length > 0,
    JSON.stringify(brokenDisk).slice(0, 200),
  )
  ok(
    'F-16 toMs 认数字时间戳与 ISO 串，空串返回 null',
    toMs(1794237000000) === 1794237000000 &&
      toMs('2026-11-09T00:00:00.000Z') === Date.parse('2026-11-09T00:00:00.000Z') &&
      toMs('') === null &&
      toMs(undefined) === null,
    `${toMs(1794237000000)} / ${toMs('2026-11-09T00:00:00.000Z')} / ${toMs('')}`,
  )

  // 16. 工作区健康（t7）：三个字段各自取真源；拿不到就整个键不出现，绝不填 0。
  ok(
    'T7 健康段是 metrics 之外的兄弟键，八项指标与 schemaVersion 不变',
    snapA.health !== undefined && typeof snapA.health === 'object' && snapA.metrics.length === 8 && snapA.schemaVersion === 1,
    JSON.stringify(snapA.health).slice(0, 240),
  )
  ok(
    'T7 未终结张数与队列积压同一口径',
    snapA.health.totalActiveOrders === byId(snapA, 'backlog').value.open && snapA.health.totalActiveOrders === 3,
    `${snapA.health.totalActiveOrders} / ${byId(snapA, 'backlog').value.open}`,
  )
  ok(
    'T7 没有卡住单时给真 0（不是留空）',
    snapA.health.stalledOrders === 0 && snapA.health.unavailable?.stalledOrders === undefined,
    JSON.stringify(snapA.health).slice(0, 240),
  )
  ok(
    'T7 没注入会话清单时 runningSessions 整个键不出现且写明原因',
    snapA.health.runningSessions === undefined &&
      typeof snapA.health.unavailable?.runningSessions === 'string' &&
      snapA.health.unavailable.runningSessions.length > 0,
    JSON.stringify(snapA.health.unavailable ?? {}).slice(0, 240),
  )

  const ioStalled = makeIo({
    orders: [
      { id: 'wo-old', status: 'confirmed', updatedAt: '2026-11-07T00:00:00.000Z' },
      { id: 'wo-edge', status: 'running', updatedAt: '2026-11-08T15:10:00.000Z' },
      { id: 'wo-fresh', status: 'dispatched', updatedAt: '2026-11-09T14:00:00.000Z' },
      { id: 'wo-draft', status: 'draft', updatedAt: '2026-11-01T00:00:00.000Z' },
    ],
  })
  const snapStalled = await collectDashboard({ io: ioStalled, runningSessions: [{ id: 's1' }, { id: 's2' }] })
  ok(
    'T7 卡住判定与看板同一函数：只有本该在动的单、且严格超过 24 小时才算',
    snapStalled.health.stalledOrders === 1,
    JSON.stringify({ health: snapStalled.health, orders: ioStalled.calls }).slice(0, 240),
  )
  ok(
    'T7 注入在跑会话清单后直接给条数',
    snapStalled.health.runningSessions === 2 && snapStalled.health.unavailable?.runningSessions === undefined,
    JSON.stringify(snapStalled.health).slice(0, 240),
  )

  const snapEmptyHealth = snapEmpty.health
  ok(
    'T7 工单目录读不到时卡住数与未终结数都不出现（不填 0）',
    snapEmptyHealth.totalActiveOrders === undefined &&
      snapEmptyHealth.stalledOrders === undefined &&
      typeof snapEmptyHealth.unavailable?.totalActiveOrders === 'string' &&
      typeof snapEmptyHealth.unavailable?.stalledOrders === 'string',
    JSON.stringify(snapEmptyHealth).slice(0, 240),
  )

  const ioNoClock = { ...makeIo({ orders: [{ id: 'wo-x', status: 'running', updatedAt: '2026-11-01T00:00:00.000Z' }] }), now: () => 0 }
  const snapNoClock = await collectDashboard({ io: ioNoClock })
  ok(
    'T7 没有时间基准时卡住数留空并说明，未终结数照常给',
    snapNoClock.health.stalledOrders === undefined &&
      typeof snapNoClock.health.unavailable?.stalledOrders === 'string' &&
      snapNoClock.health.unavailable.stalledOrders.includes('时间基准') &&
      snapNoClock.health.totalActiveOrders === 1,
    JSON.stringify(snapNoClock.health).slice(0, 300),
  )
  ok(
    'T7 读错时卡住数留空（0 条不能当作没有工单）',
    snapBroken.health.stalledOrders === undefined && typeof snapBroken.health.unavailable?.stalledOrders === 'string',
    JSON.stringify(snapBroken.health ?? {}).slice(0, 240),
  )
  ok(
    'T7 仪表盘文字带工作区健康一行',
    renderDashboard(snapA).includes('工作区健康'),
    renderDashboard(snapA).split('\n').find((line) => line.includes('工作区健康')) ?? '(无)',
  )
  console.log(lines.join('\n'))
  console.log(`\n${lines.length - failed}/${lines.length} 通过${failed ? `，${failed} 条失败` : ''}`)
  process.exit(failed === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error('SMOKE CRASH:', error)
  process.exit(1)
})
