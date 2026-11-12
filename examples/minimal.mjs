/**
 * 最小示例：不装宿主，用假 ctx 跑一遍两个命令的核心路径。
 *
 * 跑法：node plugins/dsh-butler/examples/minimal.mjs（或在本包目录 npm run example）
 * 注意：本文件不在 package.json 的 files 白名单里，npm 安装的用户拿不到它。
 */

import { COMMANDS, renderHelp, findCommand } from '../src/commands/index.js'
import { ROUTES, CHAIN_IDS, resolve } from '../src/services/router.js'
import { normalizeConfig } from '../src/config.js'
import { createWorkOrderStore } from '../src/services/work-order-store.js'
import { createTeamService } from '../src/services/team-service.js'
import { createLogger } from '../src/lib/log.js'
import { parseInvocation as parseHubInput } from '../src/commands/dev-hub.js'
import { parseInvocation as parseTeamInput } from '../src/commands/dsh-plugin-team.js'

const logger = createLogger('error')
const normalized = normalizeConfig()
if (!normalized.ok) {
  console.error('配置不合法：', normalized.fields)
  process.exit(1)
}
const config = normalized.config

console.log('=== 命令（一个包，两个命令）===')
for (const command of COMMANDS) console.log(`${command.id}  ${command.usage}`)
console.log(`findCommand('/dev-hub')            → ${findCommand(COMMANDS, '/dev-hub')?.name}`)
console.log(`findCommand('/dsh-plugin-team')     → ${findCommand(COMMANDS, '/dsh-plugin-team')?.name}`)

console.log('\n=== 六条链（来自 ROUTES 单点真源）===')
for (const route of ROUTES) {
  console.log(`${route.chain.padEnd(11)} skill=${route.skill.padEnd(17)} sideEffect=${route.sideEffect}`)
}

console.log('\n=== /dev-hub 路由判定 ===')
for (const text of [
  '我想做一个剪贴板历史搜索插件',
  '把这个文件夹传到 GitHub',
  '要不要发到 npm',
  '今天天气怎么样',
  '能不能多机部署',
]) {
  const result = resolve(text, config.chainsEnabled)
  if (result.ok) console.log(`${text}  →  ${result.chain}（${result.skill}，${result.sideEffect}）`)
  else console.log(`${text}  →  ${result.code}`)
}

console.log('\n=== 参数解析（两个命令各一套）===')
const hubArgs = parseHubInput('把这个插件传到 GitHub --chain=repo --dry-run=false')
console.log('hub  :', JSON.stringify(hubArgs))
const teamArgs = parseTeamInput('做一个插件 --action=dispatch --work-order=wo-1 --template=slim')
console.log('team :', JSON.stringify(teamArgs))

console.log('\n=== /dsh-plugin-team plan（假 store，不落盘）===')
const store = createWorkOrderStore({ logger })
const built = createTeamService({ host: {}, config, logger, store: store.store })
if (!built.ok) {
  console.error('服务装配失败：', built.message)
  process.exit(1)
}
const planned = await built.service.planWorkOrder({ objective: '做一个把剪贴板历史变成搜索面板的插件' })
console.log(`workOrderId=${planned.workOrderId} 状态=${planned.status} 成员=${planned.members.length} 首批=${planned.firstBatch.join(' / ')}`)
store.dispose()

console.log('\n=== 帮助（前 12 行，共 ' + renderHelp().split('\n').length + ' 行）===')
console.log(renderHelp().split('\n').slice(0, 12).join('\n'))

console.log(`\n链 id：${CHAIN_IDS.join(' / ')}`)
console.log('\nOK')
