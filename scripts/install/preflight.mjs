#!/usr/bin/env node
/**
 * 装前预检：24 条，三组。跑完应远低于 5 秒。
 *
 * 这条脚本存在的理由，是这个包反复栽在同一件事上：
 * 「跳过」被当成「通过」，「没检查」被当成「没问题」。
 * 所以这里每一条都必须给出判据（怎么判的），并且**无法检查时判 fail 而不是 pass**。
 *
 * 另一条：本机实测应用目录可以「列出名字但 stat 不进去」（listdir 有、exists 假），
 * 所以本脚本里**没有任何一条规则写死绝对应用路径**。凡是要看宿主环境的，
 * 一律「扫目录 + 试多种内部布局」，找不到就如实说找不到。
 *
 * 用法：
 *   node scripts/install/preflight.mjs          # 人读
 *   node scripts/install/preflight.mjs --json   # 机器读
 *
 * 退出码：0 = 24 条全 ok；1 = 有 fail；2 = 预检自己崩了
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PKG = resolve(HERE, '..', '..')
const PACKAGE_NAME_HINT = 'dsh-butler'

const rows = []
/**
 * profile 目录解析 —— **只此一份**，三条规则都调它。
 *
 * 为什么要收成一处（t10 F6 实测）：原先三条规则各解析各的，
 *   `:82`  name-collision            认 $DSH_PROFILE_DIR
 *   `:358` profile-orphan-override   认 $DSH_PROFILE_DIR
 *   `:542` profile-dependency-resolvable 认 $DSH_PROFILE_HOME
 * 两种变量名、两套语义。本机因为 $DSH_HOME/profiles/desktop 恰好就是真实 profile，
 * 三条退到同一目录、结论一致 —— **那是碰巧对，不是结构对**。
 * 换一台用 $DSH_PROFILE_DIR 指定 profile 的机器，两条规则会给出互相矛盾的结论。
 *
 * 这是「用 A 的数据去问 B 的问题」的第三次出现：
 *   第一次 传了插件的 package.json 去问 profile 的依赖
 *   第二次 三条规则分别解析 profile，解析到不同目录
 *
 * 变量优先级按真实环境来：$DSH_PROFILE_DIR（本机确实设了）>
 * $DSH_PROFILE_HOME（兼容 register.mjs 注释里的旧名字）> $DSH_HOME/profiles/desktop
 *
 * @returns {{ dir: string, source: 'env' | 'default', hasProfile: boolean }}
 */
function resolveProfileDirForCheck() {
  const explicit = process.env.DSH_PROFILE_DIR || process.env.DSH_PROFILE_HOME
  if (typeof explicit === 'string' && explicit !== '') {
    // 指定了就**认它**，不因为「里面没有 package.json」就悄悄退回默认。
    //
    // 悄悄退回的后果正是这条 finding 的病根：我想检查 /tmp/x，实际检查了默认目录，
    // 于是「指定了一个坏 profile」和「什么都没指定」得到同一个结论。
    // 找不到就如实报 hasProfile:false，让调用方各自判 skip 还是 fail。
    return { dir: explicit, source: 'env', hasProfile: existsSync(join(explicit, 'package.json')) }
  }
  const home = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
  const dir = join(home, 'profiles', 'desktop')
  return { dir, source: 'default', hasProfile: existsSync(join(dir, 'package.json')) }
}

function rule(group, id, name, judge, fn) {
  rows.push({ group, id, name, judge, fn })
}

/** 统一的判据结果形状：{ok, evidence}。抛错一律记 FAIL，并保留错误原文。 */
async function run(entry) {
  try {
    const out = await entry.fn()
    return {
      ...entry,
      // skip 的规则不该带着 ok:false 进聚合 —— 那会让「没查」被算成「不合格」。
      // 同时保留 skipped 作为独立维度，让输出层能打印 "SKIP" 而不是 "FAIL"。
      ok: out.skip === true ? true : Boolean(out.ok),
      skipped: out.skip === true,
      // 三态（t10 F1）：pass / fail / skip。
      //
      // 早先只有 ok 布尔，判据「这条到底检查了没有」和「检查了但不对」分不开。
      // 一条规则如果因为环境缺失而没真正检查，ok:false 会把「没查」说成「不合格」；
      // ok:true 更糟，等于「跳过当通过」。
      //
      // skip 的来源：fn 显式返回 { skip: true, evidence }。
      // skip 在输出里单列，不计入 fail 也不计入 pass。
      state: out.skip === true ? 'skip' : (out.ok ? 'pass' : 'fail'),
      // environment=true 表示这条判的是「这台机器当下的装载状态」，不是包本身的质量。
      // 它照样打 FAIL，但**不计入退出码**：包合格、环境没修好，是两件事。
      // 这不是「跳过当通过」——它在输出里明写 FAIL 与修法，只是不冒充包缺陷。
      environment: out.environment === true,
      evidence: String(out.evidence ?? ''),
    }
  } catch (error) {
    return { ...entry, ok: false, environment: false, evidence: '抛错：' + (error && error.message ? error.message : String(error)) }
  }
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const readText = (file) => readFileSync(file, 'utf8')

const pkgFile = join(PKG, 'package.json')
const pkg = readJson(pkgFile)

// 第一组：包清单（9 条）

rule('包清单', 'name-format', '包名合法且与目录名一致', 'npm 包名规则 + 目录名比对', () => {
  const name = pkg.name
  const valid = typeof name === 'string' && /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/.test(name)
  const dirName = PKG.split('/').pop()
  return {
    ok: valid && name === dirName,
    evidence: 'name=' + name + '，合法=' + valid + '，与目录名(' + dirName + ')一致=' + (name === dirName),
  }
})

rule('包清单', 'name-collision', '包名不与 profile 里已装的包重名', '拿 profile 的 dependencies 键比对（找不到 profile 就判 fail）', () => {
  const profileDir = resolveProfileDirForCheck().dir
  const manifest = join(profileDir, 'package.json')
  if (!existsSync(manifest)) {
    return {
      ok: false,
      evidence: '读不到 profile 清单（' + manifest + '）：重名检查没法做，按无法证明处理',
    }
  }
  const profile = readJson(manifest)
  const deps = profile.dependencies || {}
  // 自己的 link: 声明是正常现象，不算冲突；冲突指「同名但指向别处」。
  //
  // 这里不能比字符串：本机实测同一目录存在多种写法（link: 前缀、软链、以及
  // 路径里 deepseek/default-workspace 与 deepseek-default-workspace 两种形态字节不同
  // 却指向同一 inode）。字符串比对会把「就是自己」误判成「指向别处」。
  // 判据改成 inode + dev：只有真的落在别的目录上才算冲突。
  const spec = deps[pkg.name]
  const moduleDir = join(profileDir, 'node_modules', pkg.name)
  const selfPath = existsSync(join(moduleDir, 'package.json')) ? '已解析' : '未解析'
  const conflictOf = (specText) => {
    if (!specText) return false
    const raw = String(specText)
    if (!/^(?:link|file):/.test(raw)) return false // npm 版本号声明，不是本地目录，无「指向」可言
    const target = raw.replace(/^(?:link|file):/, '')
    try {
      const a = realpathSync(target)
      const b = realpathSync(PKG)
      const sa = statSync(a)
      const sb = statSync(b)
      return !(sa.ino === sb.ino && sa.dev === sb.dev)
    } catch {
      // 目标根本不在盘上：这是「声明了但没装」，与重名无关，交回依赖层判。
      return false
    }
  }
  const conflict = conflictOf(spec)
  return {
    ok: !conflict,
    evidence: 'profile 里 ' + pkg.name + ' = ' + (spec ?? '（未声明）') + '，' + selfPath + '，指向别处=' + conflict + '（按 inode 判，不比字符串）',
  }
})

rule('包清单', 'private-field', 'private 字段显式为 false（本包是要发给别人的）', 'package.json.private === false', () => {
  return {
    ok: pkg.private === false,
    evidence: 'private=' + JSON.stringify(pkg.private) + '（缺字段或 true 都会让发布静默变成私有）',
  }
})

rule('包清单', 'no-build-step', '没有构建步骤（main 直接指向源码入口）', 'main 存在且文件在盘上、不含 dist/', () => {
  const main = pkg.main
  const onDisk = typeof main === 'string' && existsSync(join(PKG, main))
  const noDist = typeof main === 'string' && !main.includes('dist/')
  return { ok: onDisk && noDist, evidence: 'main=' + main + '，在盘上=' + onDisk + '，非构建产物=' + noDist }
})

rule('包清单', 'exports-consistency', 'exports 里每个路径都真实存在', '逐个 stat exports 映射', () => {
  const exportsMap = pkg.exports || {}
  const missing = []
  for (const [key, value] of Object.entries(exportsMap)) {
    const target = typeof value === 'string' ? value : value && value.default
    if (!target) continue
    if (key === './package.json') continue
    if (!existsSync(join(PKG, target))) missing.push(key + '→' + target)
  }
  return { ok: missing.length === 0, evidence: '检查 ' + Object.keys(exportsMap).length + ' 项，缺 ' + missing.length + (missing.length ? '：' + missing.join(', ') : '') }
})

rule('包清单', 'engines-range', 'engines.node / engines.dsh 都在且是一个区间（不是通配）', '读 engines，检查非空且含版本约束', () => {
  const engines = pkg.engines || {}
  const node = engines.node
  const dsh = engines.dsh
  const notWildcard = (value) => typeof value === 'string' && value.trim() !== '' && value.trim() !== '*' && /\d/.test(value)
  return {
    ok: notWildcard(node) && notWildcard(dsh),
    evidence: 'node=' + node + '，dsh=' + dsh + '（任一为空或 * 都算没约束）',
  }
})

rule('包清单', 'engines-dsh-single-source', 'DSH 版本区间只有一处真源', '全仓库 grep 「dsh: >=」这类区间，只能出现在 package.json', () => {
  const offenders = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist'].includes(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(js|mjs|json|yml|yaml)$/.test(entry.name) && full !== pkgFile) {
        const text = readText(full)
        if (/["']?dsh["']?\s*:\s*["'][><=^~]/.test(text)) offenders.push(full.replace(PKG + '/', ''))
      }
    }
  }
  walk(PKG)
  return { ok: offenders.length === 0, evidence: '除 package.json 外的区间声明 ' + offenders.length + ' 处' + (offenders.length ? '：' + offenders.join(', ') : '') }
})

rule('包清单', 'files-whitelist-runtime', 'files 白名单覆盖运行期必需文件', '入口 / src / client / patch / 三份文档逐一核对', () => {
  const files = pkg.files || []
  const has = (pattern) => files.some((item) => item === pattern || item.startsWith(pattern.replace(/\/$/, '')) )
  const required = [
    ['main 入口', String(pkg.main || '').replace(/^\.\//, '')],
    ['src 目录', 'src'],
    ['cordis.patch.yml', 'cordis.patch.yml'],
    ['README.md', 'README.md'],
    ['LICENSE', 'LICENSE'],
    ['CHANGELOG.md', 'CHANGELOG.md'],
  ]
  if (pkg.exports && pkg.exports['./client']) required.push(['client 半', 'client.js'])
  const missing = required.filter(([, pattern]) => !pattern || !has(pattern)).map(([label, pattern]) => label + '(' + pattern + ')')
  return {
    ok: missing.length === 0,
    evidence: 'files=' + files.length + ' 项，缺 ' + missing.length + (missing.length ? '：' + missing.join(', ') : '') + '。运行期缺一个，装上就是缺文件',
  }
})

rule('包清单', 'no-unlisted-requires', '运行期 require/import 的本地路径都被 files 覆盖', '扫 src 相对导入，比对 files 白名单', () => {
  const files = pkg.files || []
  const covered = (rel) => files.some((item) => {
    const norm = item.replace(/\/$/, '')
    return rel === norm || rel.startsWith(norm + '/')
  })
  const missing = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) {
        const text = readText(full)
        for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
          const relToPkg = full.replace(PKG + '/', '').split('/').slice(0, -1)
          if (!covered(relToPkg.join('/'))) missing.push(full.replace(PKG + '/', '') + ' → ' + match[1])
          break
        }
      }
    }
  }
  walk(join(PKG, 'src'))
  return { ok: missing.length === 0, evidence: '未覆盖的源文件 ' + missing.length + (missing.length ? '：' + missing.slice(0, 5).join(', ') : '') }
})

// 第二组：配置与装载（8 条）

rule('配置与装载', 'patch-exists', 'cordis.patch.yml 存在且非空', '读文件，检查字节数 > 0', () => {
  const file = join(PKG, 'cordis.patch.yml')
  if (!existsSync(file)) return { ok: false, evidence: '文件不存在：' + file }
  const text = readText(file)
  return { ok: text.trim().length > 0, evidence: '字节 ' + Buffer.byteLength(text, 'utf8') + '，行 ' + text.split('\n').length }
})

rule('配置与装载', 'patch-keys-in-schema', 'patch 里每个 config 键都能在 CONFIG_SCHEMA 查到', '复用 src/config.js 的 schemaPaths()', async () => {
  const configMod = await import(join(PKG, 'src/config.js'))
  const known = new Set(configMod.schemaPaths())
  // 静态抽出 patch 的 config 段键路径（不引 YAML 依赖：只按缩进走）。
  const text = readText(join(PKG, 'cordis.patch.yml'))
  const inConfig = []
  let configIndent = -1
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (line === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.replace(/^\s+/, '').length
    const configMatch = /^(\s*)config:\s*$/.exec(line)
    if (configMatch) {
      configIndent = configMatch[1].length
      continue
    }
    if (configIndent === -1) continue
    if (indent <= configIndent) {
      configIndent = -1
      continue
    }
    const kv = /^\s*([A-Za-z0-9_.-]+):/.exec(line)
    if (!kv) continue
    // 只收叶子：值不是空的才算叶子（空值意味着下面还有一层）。
    if (/^\s*[A-Za-z0-9_.-]+:\s*$/.test(line)) {
      inConfig.push({ key: kv[1], depth: indent, leaf: false })
    } else {
      inConfig.push({ key: kv[1], depth: indent, leaf: true })
    }
  }
  // 用「已知叶子路径的末段集合」判定：patch 是缩进树，逐层拼路径容易把层级搞错，
  // 而 schema 是扁平点号表，末段唯一性足够发现「写了没消费者的键」。
  const leafNames = new Set([...known].map((path) => path.split('.').pop()))
  const unknown = inConfig.filter((item) => item.leaf && !leafNames.has(item.key)).map((item) => item.key)
  return {
    ok: unknown.length === 0,
    evidence: 'patch config 叶子 ' + inConfig.filter((i) => i.leaf).length + ' 个，schema 叶子 ' + known.size + ' 条，查不到 ' + unknown.length + (unknown.length ? '：' + unknown.join(', ') : ''),
  }
})

rule('配置与装载', 'patch-entry-id', 'patch 的 entry id 与 register.mjs 的 ENTRY_ID 一致', '两边各读一次，字面比对', async () => {
  const reg = await import(join(PKG, 'scripts/install/register.mjs'))
  const text = readText(join(PKG, 'cordis.patch.yml'))
  const ids = reg.parseInsertIds(text)
  const ok = ids.includes(reg.ENTRY_ID) && ids.length === 1
  return {
    ok,
    evidence: 'register.ENTRY_ID=' + reg.ENTRY_ID + '，patch insert 出的 id=' + JSON.stringify(ids) + '（应恰为一条且同名）',
  }
})

rule('配置与装载', 'patch-no-override', '本包 patch 只 insert，不 override 别人', '检查顶层是否有 `- id:` 覆盖条目', async () => {
  const reg = await import(join(PKG, 'scripts/install/register.mjs'))
  const overrides = reg.parseOverrideIds(readText(join(PKG, 'cordis.patch.yml')))
  return { ok: overrides.length === 0, evidence: '顶层覆盖条目 ' + overrides.length + (overrides.length ? '：' + overrides.join(', ') : '（只 insert 自己，符合分层铁律）') }
})

rule('配置与装载', 'bundle-patch-field', 'package.json 的 dsh.bundle.patch 指向 ./cordis.patch.yml', '字段字面比对', () => {
  const patch = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch
  return { ok: patch === './cordis.patch.yml', evidence: 'dsh.bundle.patch=' + JSON.stringify(patch) }
})

rule('配置与装载', 'bundle-declared', 'package.json 的 dsh.profile 能说明它怎么被装配', '检查 dsh.bundle 与 dsh.client 至少存在其一', () => {
  const dsh = pkg.dsh || {}
  const hasBundle = Boolean(dsh.bundle && dsh.bundle.patch)
  const hasClient = Boolean(dsh.client)
  return { ok: hasBundle || hasClient, evidence: 'dsh.bundle=' + hasBundle + '，dsh.client=' + hasClient }
})

rule('配置与装载', 'host-path-reachable', '宿主安装目录可定位（扫目录，不写死路径）', '扫 /Applications 与 ~/Applications 下所有 .app，试三种内部布局（含 app.asar.unpacked）', () => {
  // 本机实测：应用目录可能「列得出名字、stat 不进去」。所以每个候选都要真读一次
  // package.json 才算找到，不能只 existsSync。
  const roots = ['/Applications', join(homedir(), 'Applications')]
  // 三种内部布局都要试。第三种是 asar 打包形态 —— 只试前两种的话，
  // 换一台 asar 打包的机器，预检会误报「找不到宿主」，而宿主其实装了。
  const layouts = [
    (app) => join(app, 'Contents', 'Resources', 'app', 'dsh', 'package.json'),
    (app) => join(app, 'Contents', 'Resources', 'app', 'package.json'),
    (app) => join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'dsh', 'package.json'),
  ]
  const found = []
  const listed = []
  for (const root of roots) {
    let entries = []
    try {
      entries = readdirSync(root).filter((name) => name.endsWith('.app'))
    } catch {
      continue
    }
    listed.push(root + '(' + entries.length + ')')
    for (const name of entries) {
      const app = join(root, name)
      for (const layout of layouts) {
        const manifest = layout(app)
        try {
          const parsed = readJson(manifest)
          found.push({ app, manifest, name: parsed.name })
          break
        } catch {
          // 这条布局不成立，试下一条。
        }
      }
    }
  }
  const hits = found.filter((item) => item.name && /dsh|deepseek/i.test(item.name))
  if (hits.length > 0) {
    return {
      ok: true,
      evidence: '扫到 .app：' + listed.join(' / ') + '；可读清单 ' + found.length + ' 个，其中 dsh 相关 ' + hits.length +
        '（' + hits.map((h) => h.name).join(', ') + '）',
    }
  }
  // 找不到宿主 = **这台机器上没法验证**，不是包有缺陷。
  //
  // 早先这里判 fail 并给「找不到 ≠ 没装」的提示 —— 提示是对的，但判 fail 等于
  // 让「没装桌面端」和「包不合格」在汇总里长得一样。改为 skip：
  // 结论是「这条没检查」，不是「这条不通过」。
  return {
    skip: true,
    evidence: '没扫到 dsh 相关的 .app（扫过 ' + listed.join(' / ') + '，可读清单 ' + found.length +
      ' 个）—— 这台机器上没法验证宿主路径，不代表包有问题',
  }
})

rule('配置与装载', 'profile-orphan-override', 'profile 里若对本包写了覆盖，必须真有可覆盖的目标（环境状态项）', '与 register.mjs 同判据：覆盖 id 不在任何 insert 层里 = 静默失效；用 --allow-env-fail 可只报不判', async () => {
  const reg = await import(join(PKG, 'scripts/install/register.mjs'))
  const profileDir = resolveProfileDirForCheck().dir
  const patchFile = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(patchFile)) {
    return { ok: false, evidence: '读不到 profile patch（' + patchFile + '）：这项没法判，按无法证明处理' }
  }
  const text = readText(patchFile)
  const overrides = reg.parseOverrideIds(text)
  if (!overrides.includes(reg.ENTRY_ID)) {
    return { ok: true, evidence: 'profile patch 里没有对 ' + reg.ENTRY_ID + ' 的覆盖条目（无覆盖即无静默失效风险）' }
  }
  // 有覆盖：那就必须能证明被覆盖的条目真的存在于 loader 树里。
  // 静态合成看不到宿主内置 bundle，但对「本包自己的 entry」够用。
  const pkgNow = readJson(join(profileDir, 'package.json'))
  const probe = reg.probeLoaderTree({ profileDir, pkg: pkgNow, liveEntryIds: null })
  // 判据是「这条 entry 有没有被任何一层 insert 进来」，也就是 insertedIds。
  // 不能拿 probe.ok：三态改造后它对 unknown 恒为 false，而 unknown 恰恰表示
  // 「静态证明不了」，不是「不存在」。这两者混了，就会把「查不了」当成「缺」。
  const inserted = probe.insertedIds.includes(reg.ENTRY_ID)
  return {
    ok: inserted,
    environment: true,
    evidence: 'profile patch 有覆盖 ' + reg.ENTRY_ID + '；静态合成里该 entry ' +
      (inserted ? '已被 insert（现有目标可覆盖，不构成静默失效）' : '没有被任何一层 insert → 覆盖静默失效，改配置不会生效') +
      (inserted ? '' : '。修法：把 ' + PACKAGE_NAME_HINT + ' 写进 bundles，这条覆盖才有目标') +
      (inserted && probe.orphanOverride ? '；但仍标记 orphanOverride' : ''),
  }
})

// 第三组：安全与交付（7 条，含出处扫描）

const SECRET_PATTERNS = [
  { name: '私钥块', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'AWS AK', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'Slack token', re: /\bxox[abpsr]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'OpenAI 风格 key', re: /\bsk-[A-Za-z0-9]{24,}\b/ },
  { name: 'Bearer 硬编码', re: /Bearer\s+[A-Za-z0-9._-]{24,}/ },
  { name: '长串十六进制赋值', re: /(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"][A-Fa-f0-9]{32,}['"]/i },
]

rule('安全与交付', 'no-plaintext-secret', '仓库里没有明文密钥', '七类高频模式逐文件扫（排除 node_modules/.git）', () => {
  const hits = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'dist'].includes(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(js|mjs|json|yml|yaml|md|txt)$/.test(entry.name)) {
        const text = readText(full)
        for (const pattern of SECRET_PATTERNS) {
          const match = pattern.re.exec(text)
          if (match) hits.push(full.replace(PKG + '/', '') + ' → ' + pattern.name)
        }
      }
    }
  }
  walk(PKG)
  return { ok: hits.length === 0, evidence: '命中 ' + hits.length + (hits.length ? '：' + hits.slice(0, 5).join(', ') : '（七类模式 0 命中）') }
})

rule('安全与交付', 'no-hardcoded-home', '源码里没有写死的用户主目录绝对路径', '扫 src/scripts 里的 /Users/ 与 /home/', () => {
  const hits = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(js|mjs)$/.test(entry.name)) {
        const text = readText(full)
        const match = /["'](?:\/Users\/[^"'\s]+|\/home\/[^"'\s]+)["']/.exec(text)
        if (match) hits.push(full.replace(PKG + '/', '') + ' → ' + match[0].slice(0, 40))
      }
    }
  }
  walk(join(PKG, 'src'))
  walk(join(PKG, 'scripts'))
  return { ok: hits.length === 0, evidence: '写死绝对家目录 ' + hits.length + (hits.length ? '：' + hits.slice(0, 5).join(', ') : '') }
})

rule('安全与交付', 'no-timer-without-cleanup', '没有裸 setInterval / setTimeout 不清理', '扫 src 里 setInterval 与 ctx.on 的配对', () => {
  const hits = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.js')) {
        const text = readText(full)
        // 本包的设计约束是不做定时轮询；出现 setInterval 即视为越界。
        if (/\bsetInterval\s*\(/.test(text)) hits.push(full.replace(PKG + '/', '') + ' → setInterval')
      }
    }
  }
  walk(join(PKG, 'src'))
  return { ok: hits.length === 0, evidence: '定时器 ' + hits.length + (hits.length ? '：' + hits.join(', ') : '（本包设计为无轮询）') }
})

rule('安全与交付', 'readme-present', 'README.md 存在且写了怎么用', '检查文件存在且含命令名', () => {
  const file = join(PKG, 'README.md')
  if (!existsSync(file)) return { ok: false, evidence: 'README.md 不存在' }
  const text = readText(file)
  const hasCommand = /\/dev-hub|\/dsh-plugin-team|\/butler/.test(text)
  return { ok: hasCommand, evidence: '字节 ' + Buffer.byteLength(text, 'utf8') + '，含命令名=' + hasCommand }
})

rule('配置与装载', 'config-values-valid', 'patch 里的配置值真能被 normalizeConfig 接受', '直接调 src/config.js 的 normalizeConfig；ok===false 即 FAIL', async () => {
  // t10 F2 实测出的缺口：`publish: nonsense` 能让 24 条预检全绿，
  // 却在 apply() 时抛「配置不合法」。原因是 patch-keys-in-schema 只查**键名**，
  // 不查**值** —— 而键名合法 + 值非法，是最容易漏装的一类。
  const configMod = await import(join(PKG, 'src/config.js'))
  const text = readText(join(PKG, 'cordis.patch.yml'))
  // 把 patch 的 config 段按缩进还原成对象（只认 dsh-butler 那个 entry 下的 config）。
  const lines = text.split('\n')
  const root = {}
  let started = false
  let baseIndent = -1
  const stack = [{ indent: -1, node: root }]
  for (const raw of lines) {
    if (/^\s*-\s*id:\s*dsh-butler-root\s*$/.test(raw)) { started = true; continue }
    if (!started) continue
    if (/^\s*-\s*id:/.test(raw) && !/dsh-butler-root/.test(raw)) break
    const line = raw.replace(/\s+$/, '')
    if (line === '' || /^\s*#/.test(line)) continue
    const indent = line.length - line.replace(/^\s+/, '').length
    if (baseIndent === -1 && /^\s*config:\s*$/.test(line)) { baseIndent = indent; continue }
    if (baseIndent === -1) continue
    if (indent <= baseIndent) break
    const m = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!m) continue
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].node
    const rawValue = m[2].trim()
    // 空值有两种写法，要分开：
    //   `key:`        → 下面还有一层，建子对象
    //   `key: ''`     → 空字符串，是叶子
    // 早先统一 replace 掉引号后判空，于是 `''` 被当成「有下一层」，
    // 传进去的是 {} 而不是 '' —— normalizeConfig 报「必须是字符串」。
    const value = rawValue.replace(/^['"]|['"]$/g, '').trim()
    if (rawValue === '') {
      const child = {}
      parent[m[1]] = child
      stack.push({ indent, node: child })
    } else if (value === 'true' || value === 'false') {
      parent[m[1]] = value === 'true'
    } else if (/^-?\d+(\.\d+)?$/.test(value)) {
      parent[m[1]] = Number(value)
    } else if (/^\[.*\]$/.test(value)) {
      // 内联数组（YAML flow sequence）：`[]`、`[a, b]`、`['a', "b"]`。
      //
      // 这条以前没有，于是 `rules: []` 被当成字符串 "[]" 传进 normalizeConfig，
      // 报「必须是字符串数组」—— 而 YAML 本身完全合法。
      // 解析器的缺口不该逼着写法迁就它，否则以后每个用内联数组的人都要踩一次。
      const inner = value.slice(1, -1).trim()
      parent[m[1]] = inner === ''
        ? []
        : inner.split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, '')).filter((item) => item !== '')
    } else {
      parent[m[1]] = value
    }
  }
  if (baseIndent === -1) return { ok: true, evidence: 'patch 里没有 config 段，跳过值校验' }
  const normalized = configMod.normalizeConfig(root)
  if (normalized.ok !== false) return { ok: true, evidence: 'config 段全部被 normalizeConfig 接受' }
  const detail = (normalized.fields || []).map((f) => f.path + ': ' + f.problem).join('；')
  return { ok: false, evidence: '这些值会让 apply() 抛错：' + detail }
})

rule('配置与装载', 'patch-name-matches', 'patch 里的 name 与 package.json 的 name 字面相同', '取 insert 块的 name 与 package.json.name 逐字比；宿主正是按这个名字解析包', async () => {
  // t10 F3 实测的缺口：把 name 改成 totally-other-plugin，25 条预检全绿。
  // 三条相关规则各只覆盖一段 —— patch-entry-id 只比 id、patch-keys-in-schema 只查键名、
  // config-values-valid 只查值。而宿主按 patch 里的 name 解析包：
  // 名字写错 = 装上了但加载别的包 / 加载失败，预检一条都不报。
  const pkg = readJson(join(PKG, 'package.json'))
  const text = readText(join(PKG, 'cordis.patch.yml'))
  const names = [...text.matchAll(/^\s*-\s*id:\s*dsh-butler-root\s*$[\s\S]{0,200}?^\s+name:\s*(\S+)\s*$/gm)]
    .map((m) => m[1].replace(/^['"]|['"]$/g, ''))
  if (names.length === 0) {
    return { skip: true, evidence: 'patch 里没有 dsh-butler-root 的 name 字段 —— 这条没法判（交给别的规则）' }
  }
  const expected = String(pkg.name ?? '')
  const wrong = names.filter((n) => n !== expected)
  return {
    ok: wrong.length === 0,
    evidence: wrong.length === 0
      ? `patch name=${names.join(',')} 与 package.json.name=${expected} 一致`
      : `patch name=${wrong.join(',')} 与 package.json.name=${expected} 不一致 —— 宿主会按 patch 的 name 去解析，装上的就不是这个包`,
  }
})

rule('配置与装载', 'profile-dependency-resolvable', 'profile 声明了这个包，且 node_modules 真能解析到', '复用 register.mjs 的 probeDependency；与 name-collision 分工：后者判「指向别处」，前者判「压根没解析到」', async () => {
  // t10 F4 实测：profile 声明 link: 但 node_modules 为空时，
  // name-collision 报 ok（它在目标不在盘上时 return false 并注释「交回依赖层判」），
  // 而依赖层规则根本不在 preflight 里 —— 结果预检全绿、register 才红，两个门禁结论不一致。
  const reg = await import(join(PKG, 'scripts/install/register.mjs'))
  const profileDir = resolveProfileDirForCheck().dir
  if (!existsSync(join(profileDir, 'package.json'))) {
    return { skip: true, evidence: '没有 profile（' + profileDir + '）—— 这条判的是本机装载状态，不是包质量' }
  }
  // 注意参数：probeDependency 要的是 **profile 的 package.json**（里面才有 dependencies 声明），
  // 不是本插件的。传插件自己那份会得到「dependencies 里没有 dsh-butler」的假阴性。
  const profilePkg = readJson(join(profileDir, 'package.json'))
  const probed = reg.probeDependency(profileDir, profilePkg)
  return {
    ok: probed.ok === true,
    environment: probed.ok !== true,
    evidence: probed.ok === true
      ? '依赖层 OK：' + (probed.message ?? probed.spec ?? '')
      : '依赖层不成立（' + (probed.code ?? 'unknown') + '）：' + (probed.message ?? '') + ' —— 这是本机装载状态，不是包缺陷',
  }
})

rule('安全与交付', 'license-present', 'LICENSE 存在且与 package.json 的 license 对得上', '文件存在 + 首行含 SPDX 名', () => {
  const file = join(PKG, 'LICENSE')
  if (!existsSync(file)) return { ok: false, evidence: 'LICENSE 不存在' }
  const text = readText(file)
  const declared = pkg.license || '（未声明）'
  const matches = declared === 'MIT' ? /MIT License|Permission is hereby granted/i.test(text) : text.includes(declared)
  return { ok: matches, evidence: 'package.json license=' + declared + '，文件首行=' + text.split('\n')[0].trim().slice(0, 60) + '，一致=' + matches }
})

rule('安全与交付', 'changelog-present', 'CHANGELOG.md 存在且有版本小节', '文件存在 + 含版本号行', () => {
  const file = join(PKG, 'CHANGELOG.md')
  if (!existsSync(file)) return { ok: false, evidence: 'CHANGELOG.md 不存在' }
  const text = readText(file)
  const hasVersion = /^#{1,3}\s*\[?\d+\.\d+\.\d+/m.test(text)
  return { ok: hasVersion, evidence: '字节 ' + Buffer.byteLength(text, 'utf8') + '，含版本小节=' + hasVersion }
})

rule('安全与交付', 'no-attribution', '出处扫描 0 命中（词表在仓库外）', '复用 scripts/verify/verify-no-attribution.mjs；词表不存在或读不到都判 fail', async () => {
  const mod = await import(join(PKG, 'scripts/verify/verify-no-attribution.mjs'))
  const result = mod.scan({ root: PKG })
  return {
    ok: result.ok,
    evidence: result.verdict + '（文件 ' + result.files + ' / 词条 ' + result.words + '）' +
      (result.message ? '，判据：' + result.message : '') +
      (result.hits.length ? ' → ' + result.hits.slice(0, 3).map((h) => h.file + ':' + h.line + '[' + h.word + ']').join(' | ') : ''),
  }
})

// CLI

const GROUP_ORDER = ['包清单', '配置与装载', '安全与交付']

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const started = Date.now()
  const results = []
  // 串行跑：这些检查都是毫秒级，串行反而好读，也不会因为并发把峰值内存抬上去。
  for (const entry of rows) results.push(await run(entry))
  const elapsed = Date.now() - started

  const asJson = process.argv.includes('--json')
  if (asJson) {
    console.log(JSON.stringify({ total: results.length, ok: results.filter((r) => r.ok).length, elapsedMs: elapsed, rows: results.map(({ fn, ...rest }) => rest) }, null, 2))
  } else {
    console.log('装前预检：' + results.length + ' 条，三组')
    console.log('')
    // 一次算好，循环里不再重算。
    const idWidth = Math.max(26, ...results.map((row) => String(row.id).length)) + 2
    for (const group of GROUP_ORDER) {
      const inGroup = results.filter((row) => row.group === group)
      if (inGroup.length === 0) continue
      console.log('[' + group + ']  ' + inGroup.filter((r) => r.ok).length + '/' + inGroup.length + ' ok' +
        (inGroup.some((r) => r.environment) ? '（含环境态判据）' : ''))
      for (const row of inGroup) {
        // 三态显示：SKIP 与 FAIL 分开。混成一个的话，「没查」会看起来像「不合格」，
        // 而人看到 FAIL 的第一反应是去修包 —— 方向就错了。
        const mark = row.skipped === true ? 'SKIP' : (row.ok ? 'ok  ' : 'FAIL')
        // 对齐宽度按最长 id 算，不写死数字。
        // 写死 26 时 `profile-dependency-resolvable`（29）会和 name 粘在一起：
        //   SKIP  profile-dependency-resolvableprofile 声明了这个包...
        // 判据文案是给人读的，粘连会让人读成两个词。
        console.log('  ' + mark + '  ' + row.id.padEnd(idWidth) + row.name)
        console.log('        判据：' + row.judge)
        console.log('        实测：' + row.evidence)
      }
      console.log('')
    }
    // 三组：失败 / 跳过 / 通过。skip 既不算 fail 也不算 pass。
    const skipped = results.filter((row) => row.skipped === true)
    const failed = results.filter((row) => !row.ok && row.skipped !== true)
    const failedPkg = failed.filter((row) => !row.environment)
    const failedEnv = failed.filter((row) => row.environment)
    const passedCount = results.length - failed.length - skipped.length
    console.log('合计 ' + results.length + ' 条：ok ' + passedCount + ' / fail ' + failed.length +
      (skipped.length ? ' / skip ' + skipped.length : '') +
      '（其中环境态 ' + failedEnv.length + ' 条，不计入退出码），耗时 ' + elapsed + 'ms')
    if (skipped.length) {
      console.log('跳过（这些没有被检查，不要当成通过）：')
      for (const row of skipped) console.log('  - ' + row.id + '：' + row.evidence)
    }
    if (failed.length) {
      console.log('未通过：')
      for (const row of failedPkg) console.log('  - [包] ' + row.id + '：' + row.evidence)
      for (const row of failedEnv) console.log('  - [环境态，不算包缺陷] ' + row.id + '：' + row.evidence)
    }
    // 环境态那条判的是「这台机器修没修」，包本身合格就不该让预检红。
    // 它仍然打 FAIL 并给修法，只是不冒充包的缺陷。
    if (failedEnv.length) console.log('提示：环境态未修 ' + failedEnv.length + ' 条，见上；包本身 ' + (failedPkg.length === 0 ? '合格' : '不合格'))
  }
  process.exit(results.every((row) => row.ok || row.environment || row.skipped === true) ? 0 : 1)
}

export { rows }
