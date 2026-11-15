#!/usr/bin/env node
/**
 * verify-client-delivery.mjs —— 一条命令回答「客户端跑起来之后，5 个槽到底注册上没有」。
 *
 * 分工（与 verify-client-boot.mjs 划清，不重叠）：
 *   verify-client-boot.mjs      判「跑没跑」：读 <DSH_HOME>/butler/diag/beacon.jsonl，
 *                               三态 → 退出码 77 / 2 / 1 / 0。
 *   verify-client-delivery.mjs  判「槽上没上」：**不自己解析信标**，直接调 boot 拿结论，
 *                               只在 boot 判定「跑了」那一个分支上加一层 slot 判据。
 *
 * 为什么不再自己解析 beacon.jsonl：同一份证据养两套解析器迟早分叉 —— 路径派生、时间窗口、
 * 坏行口径、末条优先级，四处都可以各自跑偏。这里只留一份解析器（boot 里那份），
 * delivery 只消费它的退出码与它打出的插槽行。
 *
 * 为什么判据从「HTTP 抓 bundle」换成「信标」：未认证的 /plugins/* 一律 404（宿主 chunkRequest
 * 只认带精确 rev 的 URL，见 dsh-client-modules/lib/index.js:915-932），清单只经
 * window.__DSH_BOOT__ 注入 HTML（同文件 :492-496），外部根本拿不到 —— 那条路证明不了投递。
 * 客户端自己 apply 成功后 POST 的 applied 信标才是第一手证据（client.js:5178-5183）。
 *
 * 跑法：
 *   node scripts/verify/verify-client-delivery.mjs
 *   DSH_HOME=/some/where node scripts/verify/verify-client-delivery.mjs
 *
 * 退出码（与 boot 对齐，不多造一套语义）：
 *   0   ran-and-slotted   跑了，且 slots.registered > 0 —— 槽注册上了
 *   1   ran-but-no-slot   跑了（applied），但 slots.registered 缺失或为 0；或 boot 判 apply-error
 *   2   not-run           只有历史信标 / 本次启动没上报 / 有信标但没到 applied
 *   77  skipped           信标文件不存在，或插件包导不进来（boot 也 77）—— 跳过，不算失败
 *
 * 只读：不写任何文件、不发任何会落盘的 POST（避免污染 ~/.dsh/butler/diag/beacon.jsonl）。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..', '..')
const BOOT = join(HERE, 'verify-client-boot.mjs')

/** boot 的退出码原样继承；这几个值是本脚本唯一认的「跑没跑」结论。 */
const EXIT_OK = 0
const EXIT_FAIL = 1
const EXIT_NOT_RUN = 2
const EXIT_SKIP = 77

/** 从 boot 的插槽行里取注册数：`  插槽：{"registered":5}`。 */
const SLOT_LINE = /插槽：\s*(.+)$/m
const REGISTERED = /"registered"\s*:\s*(-?\d+)/

if (!existsSync(BOOT)) {
  console.log('SKIP  找不到 scripts/verify/verify-client-boot.mjs —— 本脚本依赖它做「跑没跑」判定。')
  process.exit(EXIT_SKIP)
}

// ── 第一层：把「跑没跑」整段委托给 boot（不重做判定，只转述它的输出） ──────

console.log('=== 第一层：跑没跑（委托 verify-client-boot.mjs） ===')

const boot = spawnSync(process.execPath, [BOOT], { cwd: PKG, encoding: 'utf8' })
const bootOut = (boot.stdout ?? '') + (boot.stderr ?? '')
const bootCode = typeof boot.status === 'number' ? boot.status : EXIT_FAIL

for (const line of bootOut.replace(/\n+$/, '').split('\n')) {
  console.log('  | ' + line)
}
console.log('  └ boot exit=' + bootCode)

if (bootCode === EXIT_SKIP) {
  console.log('')
  console.log('SKIP：客户端从未上报（信标文件不存在）或插件包导不进来 —— 没有可判的槽注册证据。')
  console.log('（boot 的 77 语义：跳过不算失败。等真机跑过一次 apply 再复跑本脚本。）')
  process.exit(EXIT_SKIP)
}

if (bootCode === EXIT_NOT_RUN) {
  console.log('')
  console.log('判定：没跑 —— 最近窗口内没有 applied 信标，本次启动没有上报到「apply 跑完」。')
  console.log('槽注册与否不构成独立结论：apply 没跑到写信标那一步，就还没到注册槽。')
  process.exit(EXIT_NOT_RUN)
}

if (bootCode === EXIT_FAIL) {
  console.log('')
  console.log('判定：跑了但没跑完 —— boot 判 apply-error（error / stack 见上）。')
  console.log('槽注册数不可信：apply 在写 applied 信标之前就抛了，注册了几个都可能是半截状态。')
  process.exit(EXIT_FAIL)
}

// ── 第二层：只在这一支上加判据 —— applied 了，槽注册上没有 ────────────────

console.log('')
console.log('=== 第二层：槽注册上没有（本脚本唯一的自有判据） ===')

const slotMatch = bootOut.match(SLOT_LINE)
if (slotMatch === null || slotMatch[1] === undefined) {
  console.log('FAIL applied 信标没带插槽信息 —— boot 输出里没有「插槽：」行。')
  console.log('（正常不该发生：client.js:5182 发 applied 时固定带 slots:{registered}。）')
  console.log('')
  console.log('判定：跑了但槽注册数不可知 —— 不能算「槽注册上了」。')
  process.exit(EXIT_FAIL)
}

const raw = slotMatch[1].trim()
const registered = raw.match(REGISTERED)
const count = registered === null ? null : Number(registered[1])

console.log('  applied 信标里的插槽：' + raw.slice(0, 300))

if (count === null) {
  console.log('FAIL 认不出 registered 字段（原文见上）—— 判定不了槽注册数。')
  process.exit(EXIT_FAIL)
}

if (count <= 0) {
  console.log('FAIL registered=' + count + ' —— apply 跑完了，但一个槽都没挂上。')
  console.log('（client.js:4967 起 mountSlots：五处 mount 各自 try 后 registered += 1，')
  console.log(' 0 意味着 ctx.slots.register 连一次都没成功 —— 宿主 slots 服务形状变了，或五处全被 guard 吞了。）')
  process.exit(EXIT_FAIL)
}

console.log('PASS registered=' + count + ' —— 槽注册上了。')
console.log('')
console.log('判定：跑了且槽注册上 —— 客户端 bundle 已被宿主 materialize、fiber 已 ACTIVE、apply 已执行并注册槽。')
console.log('（口径边界：applied 信标在骨架段之前发出（client.js:5178 之后才是 injectStyle / ensureRoot / ')
console.log(' render / layoutAll），所以本条只证明到「槽注册完」为止，不证明 DOM 真的画进了文档。）')
process.exit(EXIT_OK)
