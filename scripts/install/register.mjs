#!/usr/bin/env node
/**
 * 把 dsh-butler 注册进一个 dsh profile。默认只算不写。
 *
 * 为什么要这个脚本：
 * 本机现状是「代码是好的，装载链是断的」——真 cordis Context 上 apply 能被调用、
 * 十五条路由都在、卸载也干净，但宿主进程的 loader 树里根本没有这一条。
 * 于是用户看到的是「装不上」，而所有单元测试都是绿的。
 *
 * 为什么不能只查 bundles：
 * 只把包名塞进 `dsh.profile.bundles` 会得到一个漂亮的假结论。三个层面里缺任何一层，
 * 结果都是「loader 树里没有这一条」，而只有第三层能自证：
 *
 *   ① 依赖      profile 的 dependencies 里有这个包，node 解析得到（本机是 link:）
 *   ② 注册      profile 的 dsh.profile.bundles 里有这个包名
 *   ③ 生效      loader 树里真的出现了它那一条（patch 里的 entry id）
 *
 * 本机实测就是 ①✅ ②❌ ③❌。补 ② 之后 ③ 还可能因为 patch 写法不对而照样不出现，
 * 所以本脚本把 ③ 当判据，② 只当手段。
 *
 * 另有一条容易踩的：profile 的 cordis.patch.yml 里写
 *
 *   - id: dsh-butler-root
 *     name: dsh-butler
 *     config: {...}
 *
 * 这是**按 id 覆盖已有条目**，不是新增。loader 树里没有 `dsh-butler-root` 时，
 * 这段配置不会报错，它会静默失效——用户以为改了配置，实际什么都没发生。
 * 本机现在就是这种状态。脚本会把这种「孤儿覆盖」单独列出来。
 *
 * 用法：
 *   node scripts/install/register.mjs              # dry-run，只打印将要做什么
 *   node scripts/install/register.mjs --apply      # 真写（会先备份）
 *   node scripts/install/register.mjs --profile <path>
 *   node scripts/install/register.mjs --json       # 机器可读结果
 *
 * 退出码：
 *   0 = 目标状态已达成（或 dry-run 下目标可达且当前不需要改动）
 *   1 = 需要写入才可以达成（dry-run 报告）／写入后核对不通过
 *   2 = 前置条件不成立（profile 不存在、包解析不到、patch 解析失败）
 */
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

export const PACKAGE_NAME = 'dsh-butler'

/** profile 里那一段 patch 的 entry id。改它要同步 profile 的 cordis.patch.yml。 */
export const ENTRY_ID = 'dsh-butler-root'

/**
 * 定位 profile 目录。
 *
 * 覆盖顺序：`--profile` > $DSH_PROFILE_DIR > $DSH_PROFILE_HOME > $DSH_HOME/profiles/desktop。
 *
 * 两个环境变量都认，是因为历史上有两份注释各说了其中一个名字，而代码两个都没读
 * —— 结果 preflight 的三条规则按注释去认，认到了不同的目录（t10 F6）。
 * 现在代码真读它们，注释与实现一致。
 * 不做「扫 /Applications 找 app」那种事：这里只需要 profile 目录，
 * 而应用目录在本机实测不可靠（可列名、stat 却 ENOENT）。
 *
 * @param {string} [explicit]
 * @returns {{ok: true, dir: string, source: string} | {ok: false, message: string}}
 */
export function resolveProfileDir(explicit) {
  if (explicit) {
    const dir = resolve(explicit)
    if (!existsSync(join(dir, 'package.json'))) {
      return { ok: false, message: '指定的 profile 目录里没有 package.json：' + dir }
    }
    return { ok: true, dir, source: '--profile' }
  }
  const explicitEnv = process.env.DSH_PROFILE_DIR || process.env.DSH_PROFILE_HOME
  if (typeof explicitEnv === 'string' && explicitEnv !== '') {
    const fromEnv = resolve(explicitEnv)
    if (existsSync(join(fromEnv, 'package.json'))) {
      return { ok: true, dir: fromEnv, source: '环境变量' }
    }
    // 指了但不成立：报出来，不悄悄退回默认 —— 悄悄退回会让「我要检查 A」变成「检查了 B」。
    return { ok: false, message: '环境变量指定的 profile 里没有 package.json：' + fromEnv }
  }
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  const dir = join(home, 'profiles', 'desktop')
  if (!existsSync(join(dir, 'package.json'))) {
    return { ok: false, message: '默认 profile 不存在：' + dir + '（用 --profile 指定）' }
  }
  return { ok: true, dir, source: '默认：' + home + '/profiles/desktop' }
}

/**
 * 从一段 cordis patch 文本里抽出 `- insert:` 下面的所有 entry id。
 *
 * 只认 insert 块。顶层的 `- id: x` 是覆盖，不是新增，两者混起来就会把
 * 「覆盖了一个不存在的条目」误算成「注册过了」。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseInsertIds(text) {
  const ids = []
  let inInsert = false
  let insertIndent = -1
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (line === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.replace(/^\s+/, '').length
    const insertMatch = /^(\s*)-\s*insert:\s*$/.exec(line)
    if (insertMatch) {
      inInsert = true
      insertIndent = insertMatch[1].length
      continue
    }
    if (inInsert && indent <= insertIndent && /^\s*-\s/.test(line) && !/^\s+-\s/.test(line)) {
      // 回到顶层，insert 块结束。
      inInsert = false
    }
    if (!inInsert) continue
    const idMatch = /^\s+-\s*id:\s*(.+?)\s*$/.exec(line)
    if (idMatch) ids.push(idMatch[1].replace(/^['"]|['"]$/g, ''))
  }
  return ids
}

/**
 * 抽出 profile patch 顶层的覆盖 id（`- id: x` 且不在 insert 块内）。
 *
 * @param {string} text
 * @returns {string[]}
 */
export function parseOverrideIds(text) {
  const ids = []
  let inInsert = false
  let insertIndent = -1
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (line === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.replace(/^\s+/, '').length
    const insertMatch = /^(\s*)-\s*insert:\s*$/.exec(line)
    if (insertMatch) {
      inInsert = true
      insertIndent = insertMatch[1].length
      continue
    }
    if (inInsert && indent <= insertIndent && /^\s*-\s/.test(line) && !/^\s+-\s/.test(line)) {
      inInsert = false
    }
    if (inInsert) continue
    const idMatch = /^-\s*id:\s*(.+?)\s*$/.exec(line)
    if (idMatch) ids.push(idMatch[1].replace(/^['"]|['"]$/g, ''))
  }
  return ids
}

/**
 * ① 依赖层：profile 是否解析得到这个包，以及解析到哪里。
 *
 * 只查 dependencies 声明与 node_modules 软链，不 require 它：
 * 这里判断的是「装没装上」，不是「跑不跑得起来」（那是 verify-real-context 的活）。
 *
 * @param {string} profileDir
 * @param {object} pkg
 * @returns {{ok: boolean, spec: string|null, linkTarget: string|null, resolved: boolean, message: string}}
 */
export function probeDependency(profileDir, pkg) {
  const spec = (pkg.dependencies && pkg.dependencies[PACKAGE_NAME]) || null
  const moduleDir = join(profileDir, 'node_modules', PACKAGE_NAME)
  const resolved = existsSync(join(moduleDir, 'package.json'))
  // 软链目标的真实路径：只作展示，取不到不影响结论。
  let linkTarget = null
  try {
    linkTarget = realpathSync(moduleDir)
  } catch {
    linkTarget = null
  }
  const ok = Boolean(spec) && resolved
  const message = !spec
    ? 'dependencies 里没有 ' + PACKAGE_NAME
    : !resolved
      ? 'dependencies 声明了 ' + spec + '，但 node_modules 里解析不到'
      : 'dependencies=' + spec + '，node_modules 可解析'
  return { ok, spec, linkTarget, resolved, message }
}

/**
 * ② 注册层：profile 的 dsh.profile.bundles 里有没有这个包名。
 *
 * @param {object} pkg
 * @returns {{ok: boolean, count: number, index: number, duplicates: string[]}}
 */
export function probeBundles(pkg) {
  const list =
    pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : []
  const index = list.indexOf(PACKAGE_NAME)
  const seen = new Set()
  const duplicates = []
  for (const name of list) {
    if (seen.has(name)) duplicates.push(name)
    seen.add(name)
  }
  return { ok: index !== -1, count: list.length, index, duplicates }
}

/**
 * ③ 生效层：loader 树里有没有这一条。
 *
 * 两个证据源，按可信度从高到低：
 *
 *   live   —— 由宿主自带的自省工具现读（cordis_inspect_query Config/listConfigs）。
 *             这是唯一能证明「真的装配进去了」的证据。本脚本跑在普通 node 进程里，
 *             拿不到它，所以由调用方把结果传进来（见 register({ liveEntryIds })）。
 *   static —— 从 profile 的 package.json + 每个 bundle 的 cordis.patch.yml 静态合成。
 *             它能可靠回答「本包有没有被 insert 进任何一层」，代价是看不到宿主内置
 *             bundle（@deepseek-ai/* 装在应用运行时里，不在 profile 的 node_modules 里）。
 *             所以静态结果只用来判「本包缺不缺」，不用来断言「整棵树长什么样」。
 *
 * @param {{profileDir: string, pkg: object, liveEntryIds?: string[]|null}} input
 * @returns {{state: 'present'|'absent'|'unknown', ok: boolean, source: 'live'|'static', liveTotal: number|null, liveChecked: boolean, insertedIds: string[], orphanOverride: boolean, message: string}}
 */
export function probeLoaderTree(input) {
  const { profileDir, pkg, liveEntryIds } = input
  const bundles = (pkg && pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || []

  const insertedIds = []
  for (const bundle of bundles) {
    const dir = join(profileDir, 'node_modules', bundle)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    let patchRel = null
    try {
      const pj = JSON.parse(readFileSync(manifest, 'utf8'))
      patchRel = pj && pj.dsh && pj.dsh.bundle && pj.dsh.bundle.patch ? pj.dsh.bundle.patch : null
    } catch {
      continue
    }
    if (!patchRel) continue
    const patchFile = join(dir, patchRel)
    if (!existsSync(patchFile)) continue
    try {
      insertedIds.push(...parseInsertIds(readFileSync(patchFile, 'utf8')))
    } catch {
      continue
    }
  }

  // profile 自己的 patch 层也可能 insert，别漏。
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  let overrideIds = []
  if (existsSync(profilePatch)) {
    try {
      const text = readFileSync(profilePatch, 'utf8')
      insertedIds.push(...parseInsertIds(text))
      overrideIds = parseOverrideIds(text)
    } catch {
      overrideIds = []
    }
  }

  const staticallyInserted = insertedIds.includes(ENTRY_ID)
  const orphanOverride = overrideIds.includes(ENTRY_ID) && !staticallyInserted

  // ── 三态裁决：present / absent / unknown ──
  //
  // unknown 必须与 absent 分开。拿不到现读数据时，静态合成能证明的只有一件事：
  // 「本包有没有被任何一层 insert 进来」。它证明不了「宿主最终装配成什么样」，
  // 因为官方 bundle 装在应用运行时里，profile 的 node_modules 里没有它们。
  // 把这两种情况混成一个「缺」，就会重演这个包历史上反复出现的病：
  // 跳过被当成通过 —— 反过来也一样伤人：没查被当成查过了。
  if (Array.isArray(liveEntryIds)) {
    // 现读优先：它包含宿主内置 bundle，也能反映 patch 是否真的解析生效。
    const liveHit = liveEntryIds.includes(ENTRY_ID)
    return {
      state: liveHit ? 'present' : 'absent',
      ok: liveHit,
      source: 'live',
      liveTotal: liveEntryIds.length,
      liveChecked: true,
      insertedIds: [ENTRY_ID].filter((id) => staticallyInserted),
      orphanOverride,
      message: liveHit
        ? 'loader 树里存在 ' + ENTRY_ID + '（现读 ' + liveEntryIds.length + ' 项）'
        : 'loader 树里没有 ' + ENTRY_ID + '（现读 ' + liveEntryIds.length + ' 项，已查过）' +
          (orphanOverride ? '；profile patch 对它写了覆盖，但树里没有目标 → 覆盖静默失效' : ''),
    }
  }

  // 没给现读数据：静态只能回答「有没有被 insert」。
  //
  //   insert 都没写过 → absent，可以下结论（没写就绝不会出现在树里）。
  //   insert 写过     → unknown，不许判 present（没见过宿主装配结果）。
  const state = staticallyInserted ? 'unknown' : 'absent'
  return {
    state,
    ok: state === 'present',
    source: 'static',
    liveTotal: null,
    liveChecked: false,
    insertedIds: [ENTRY_ID].filter((id) => staticallyInserted),
    orphanOverride,
    message: staticallyInserted
      ? '静态合成：' + ENTRY_ID + ' 已被某一层 insert，但本次没有现读 loader 树 → 结论 unknown' +
        '（静态看不到宿主内置 bundle，也无法证明它真的装上了）'
      : '静态合成：没有任何一层 insert ' + ENTRY_ID + ' → 树里必定没有它' +
        (orphanOverride ? '；profile patch 对它写了覆盖，但树里没有目标 → 覆盖静默失效' : ''),
  }
}

/**
 * 造一份「加进去之后」的 package.json 文本，保持原文件的缩进与行尾。
 *
 * 不整份 JSON.stringify 重排：profile 的 package.json 是用户资产，
 * 一次全量重排会让 diff 变成几百行，用户看不出到底改了什么。
 *
 * @param {string} originalText
 * @param {string[]} nextBundles
 * @returns {string}
 */
export function renderPackageJson(originalText, nextBundles) {
  const pkg = JSON.parse(originalText)
  pkg.dsh = pkg.dsh || {}
  pkg.dsh.profile = pkg.dsh.profile || {}
  pkg.dsh.profile.bundles = nextBundles
  const indentMatch = /\n([ \t]+)"/.exec(originalText)
  const indent = indentMatch ? indentMatch[1] : '  '
  const trailingNewline = originalText.endsWith('\n') ? '\n' : ''
  return JSON.stringify(pkg, null, indent) + trailingNewline
}

/**
 * 生成 diff：只显示变化的那几行，不打印整份文件。
 *
 * @param {string} before
 * @param {string} after
 * @returns {string}
 */
export function renderDiff(before, after) {
  const a = before.split(/\r?\n/)
  const b = after.split(/\r?\n/)
  if (a.length === b.length) {
    const lines = []
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) {
        lines.push('  - ' + (index + 1) + ': ' + a[index])
        lines.push('  + ' + (index + 1) + ': ' + b[index])
      }
    }
    return lines.length ? lines.join('\n') : '  （无差异）'
  }
  return '  行数 ' + a.length + ' → ' + b.length + '（按插入位置给出上下文）\n' + renderHunk(a, b)
}

/**
 * 行数不同时的最小改动窗口：找到第一处与最后一处差异，各带 2 行上下文。
 *
 * @param {string[]} a
 * @param {string[]} b
 * @returns {string}
 */
function renderHunk(a, b) {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tailA = a.length - 1
  let tailB = b.length - 1
  while (tailA >= head && tailB >= head && a[tailA] === b[tailB]) {
    tailA -= 1
    tailB -= 1
  }
  const from = Math.max(0, head - 2)
  const lines = []
  for (let index = from; index < head; index += 1) lines.push('   ' + (index + 1) + '  ' + a[index])
  for (let index = head; index <= tailA; index += 1) lines.push('  -' + (index + 1) + '  ' + a[index])
  for (let index = head; index <= tailB; index += 1) lines.push('  +' + (index + 1) + '  ' + b[index])
  for (let index = tailA + 1; index <= Math.min(a.length - 1, tailA + 2); index += 1) {
    lines.push('   ' + (index + 1) + '  ' + a[index])
  }
  return lines.join('\n')
}

/**
 * 把三层结果收成一个结论。
 *
 * unknown 不是失败，也不是成功：它表示「这次没查」（或「静态合成看不到」）。
 * 退出码上按 0 处理（不是缺陷），但 code 与 message 必须把它说清楚。
 *
 * @param {{dependency: object, bundles: object, loader: object}} layers
 * @returns {{ok: boolean, code: string, message: string}}
 */
function verdictOf(layers) {
  const { dependency, bundles, loader } = layers
  if (!dependency.ok) {
    return { ok: false, code: 'E_DEPENDENCY_UNRESOLVED', message: '依赖层不成立，先解决装包：' + dependency.message }
  }
  if (!bundles.ok) {
    return { ok: false, code: 'E_NOT_REGISTERED', message: '注册层不成立：bundles 里没有 ' + PACKAGE_NAME }
  }
  if (loader.state === 'present') {
    return { ok: true, code: 'OK_REGISTERED', message: '三层都成立：依赖可解析、bundles 含 ' + PACKAGE_NAME + '、loader 树里有 ' + ENTRY_ID }
  }
  if (loader.state === 'unknown') {
    return {
      ok: true,
      code: 'UNKNOWN_LOADER_STATE',
      message: '前两层成立；生效层 unknown —— 本次没有现读 loader 树，静态合成证明不了它真的装上了。' +
        '要下结论就补 --live <自省结果>。',
    }
  }
  return {
    ok: false,
    code: 'E_LOADER_ENTRY_MISSING',
    message: 'bundle 已注册，但 loader 树里没有 ' + ENTRY_ID + '：' + loader.message,
  }
}

/**
 * 主流程：算 → （可选）写 → 再读一遍核对。
 *
 * @param {{profileDir?: string, apply?: boolean, liveEntryIds?: string[]|null, now?: () => Date}} [options]
 * @returns {object}
 */
export function register(options = {}) {
  const located = resolveProfileDir(options.profileDir)
  if (!located.ok) {
    return { ok: false, code: 'E_PROFILE_MISSING', message: located.message }
  }
  const profileDir = located.dir
  const pkgFile = join(profileDir, 'package.json')
  const beforeText = readFileSync(pkgFile, 'utf8')
  let pkg
  try {
    pkg = JSON.parse(beforeText)
  } catch (error) {
    return { ok: false, code: 'E_PACKAGE_JSON_INVALID', message: 'profile 的 package.json 解析失败：' + (error && error.message) }
  }

  const dependency = probeDependency(profileDir, pkg)
  const bundles = probeBundles(pkg)
  const loader = probeLoaderTree({ profileDir, pkg, liveEntryIds: options.liveEntryIds ?? null })

  const report = {
    profileDir,
    profileSource: located.source,
    dependency,
    bundles,
    loader,
    writeNeeded: !bundles.ok,
    applied: false,
    backup: null,
    diff: null,
    verify: null,
  }

  if (!dependency.ok) {
    // 依赖都没解析到就别改 bundles：那只会造出「注册了但加载不了」的下一层假象。
    return {
      ...report,
      ok: false,
      code: 'E_DEPENDENCY_UNRESOLVED',
      message: '依赖层不成立，先解决装包：' + dependency.message,
    }
  }

  if (!options.apply) {
    if (!report.writeNeeded) {
      const verdict = verdictOf({ dependency, bundles, loader })
      // dry-run 里没有要写的东西，这时结论就是最终结论，退出码跟着它走。
      return { ...report, ...verdict, message: 'dry-run：无需改动。' + verdict.message }
    }
    const nextBundles = [...(pkg.dsh?.profile?.bundles || []), PACKAGE_NAME]
    report.diff = renderDiff(beforeText, renderPackageJson(beforeText, nextBundles))
    return {
      ...report,
      ok: false,
      code: 'E_NOT_REGISTERED_DRY_RUN',
      message: 'dry-run：bundles 里没有 ' + PACKAGE_NAME + '，加 --apply 才写盘。上面是完整 diff。',
    }
  }

  if (!report.writeNeeded) {
    // 幂等：已经是成员就一个字节都不写。
    const verdict = verdictOf({ dependency, bundles, loader })
    return { ...report, ...verdict, message: '已是成员，未写盘（幂等）。' + verdict.message }
  }

  const nextBundles = [...(pkg.dsh?.profile?.bundles || []), PACKAGE_NAME]
  const afterText = renderPackageJson(beforeText, nextBundles)
  const stamp = (options.now ? options.now() : new Date()).toISOString().replace(/[:.]/g, '-')
  const backupFile = pkgFile + '.bak-register-' + stamp
  copyFileSync(pkgFile, backupFile)
  report.backup = backupFile
  report.diff = renderDiff(beforeText, afterText)
  writeFileSync(pkgFile, afterText, 'utf8')
  report.applied = true

  // 写完二次读取核对：不信内存里的对象，只信盘上的字节。
  let verifyText = ''
  try {
    verifyText = readFileSync(pkgFile, 'utf8')
  } catch (error) {
    return {
      ...report,
      ok: false,
      code: 'E_WRITE_UNVERIFIABLE',
      message: '写完读不回来：' + (error && error.message),
    }
  }
  let verified = null
  try {
    verified = JSON.parse(verifyText)
  } catch (error) {
    return { ...report, ok: false, code: 'E_WRITE_BROKE_JSON', message: '写完的文件不是合法 JSON，已留备份：' + backupFile }
  }
  const reBundles = probeBundles(verified)
  const reLoader = probeLoaderTree({ profileDir, pkg: verified, liveEntryIds: options.liveEntryIds ?? null })
  report.verify = { bundles: reBundles, loader: reLoader, bytesMatch: verifyText === afterText }

  const consistent = reBundles.ok && report.verify.bytesMatch
  if (!consistent) {
    return {
      ...report,
      ok: false,
      code: 'E_WRITE_INCONSISTENT',
      message: '写盘后复核不一致（bytesMatch=' + report.verify.bytesMatch + '，bundles=' + reBundles.ok + '）；备份未删：' + backupFile,
    }
  }
  // 写盘只解决注册层。写完再判一次三层：生效层没现读数据时仍是 unknown，
  // 不能因为「刚写完」就自己给自己发一张通过。
  const verdict = verdictOf({ dependency, bundles: reBundles, loader: reLoader })
  return {
    ...report,
    ...verdict,
    message: '已写盘并复核 bundles（' + reBundles.count + ' 项）。' + verdict.message,
  }
}

// —— CLI ——
const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const args = process.argv.slice(2)
  const apply = args.includes('--apply')
  const asJson = args.includes('--json')
  const profileIndex = args.indexOf('--profile')
  const profileDir = profileIndex !== -1 ? args[profileIndex + 1] : undefined
  // --live：喂一份宿主自省的现读结果（entry id 数组的 JSON 文件，或内联 JSON）。
  // 没有它，生效层只能是 unknown / absent，不会是 present。
  const liveIndex = args.indexOf('--live')
  let liveEntryIds = null
  if (liveIndex !== -1) {
    const raw = args[liveIndex + 1]
    if (raw === undefined || raw.startsWith('--')) {
      console.error('ERROR: --live 后面必须跟一个 JSON 文件路径或内联 JSON')
      process.exit(2)
    }
    try {
      const text = existsSync(raw) ? readFileSync(raw, 'utf8') : raw
      const parsed = JSON.parse(text)
      const ids = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.entryIds) ? parsed.entryIds : null
      if (!ids || !ids.every((id) => typeof id === 'string')) throw new Error('需要一个字符串数组，或 { entryIds: [...] }')
      liveEntryIds = ids
    } catch (error) {
      console.error('ERROR: --live 解析失败：' + (error && error.message))
      process.exit(2)
    }
  }

  // --profile 后面没跟值：直接拒，别让它悄悄退回默认 profile。
  // 这个包的历史里「参数没解析到 → 用默认值 → 写错地方」已经出过一次。
  if (profileIndex !== -1 && (profileDir === undefined || profileDir.startsWith('--'))) {
    console.error('ERROR: --profile 后面必须跟一个路径；收到的是 ' + JSON.stringify(profileDir ?? null))
    process.exit(2)
  }

  // 真写默认 profile（~/.dsh 下那份）需要额外一个明示开关。
  // 默认 profile 是用户资产，脚本默认只该算不该写。
  if (apply && !profileDir && !args.includes('--i-know-its-real')) {
    console.error('ERROR: 目标是默认 profile（$DSH_HOME/profiles/desktop）。')
    console.error('       真写它需要显式加 --i-know-its-real；或改用 --profile <临时目录> 先演练。')
    process.exit(2)
  }

  const result = register({ profileDir, apply, liveEntryIds })

  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
  } else if (!result.dependency) {
    // 前置条件就没过（profile 不存在 / package.json 坏了）：只报结论，不去解引用没生成的字段。
    console.log('无法继续：' + result.code + ' —— ' + result.message)
  } else {
    console.log('profile：' + result.profileDir + '（' + result.profileSource + '）')
    console.log('')
    console.log('① 依赖层   ' + (result.dependency.ok ? 'OK  ' : 'FAIL') + '  ' + result.dependency.message)
    if (result.dependency.linkTarget) console.log('           → ' + result.dependency.linkTarget)
    console.log('② 注册层   ' + (result.bundles.ok ? 'OK  ' : 'FAIL') + '  bundles 共 ' + result.bundles.count + ' 项，含 ' + PACKAGE_NAME + ' = ' + result.bundles.ok)
    if (result.bundles.duplicates.length) console.log('           重复项：' + result.bundles.duplicates.join(', '))
    const stateLabel = { present: 'OK  ', absent: 'FAIL', unknown: 'UNKN' }[result.loader.state] || 'FAIL'
    console.log('③ 生效层   ' + stateLabel + '  [' + result.loader.source + ']  ' + result.loader.message)
    if (result.diff) {
      console.log('')
      console.log('将写入的 diff：')
      console.log(result.diff)
    }
    if (result.backup) console.log('\n备份：' + result.backup)
    if (result.verify) {
      console.log('复核：bytesMatch=' + result.verify.bytesMatch + '，bundles=' + result.verify.bundles.ok + '，loader=' + result.verify.loader.ok)
    }
    console.log('')
    console.log('结论：' + result.code + ' —— ' + result.message)
  }
  process.exit(result.ok ? 0 : 1)
}
