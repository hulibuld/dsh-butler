# dsh-butler

一句话进来，一个可开工的活派出去，一个结果回到眼前。

DSH 里的开发请求大多死在第一步：不知道这件事该走哪条链。这个插件把选路、派活、收结果做成一条线，默认只判定不动手。

## 装

```bash
dsh plugin --profile desktop add /path/to/dsh-butler
```

装完重启 DSH。宿主按 `package.json` 里的 `dsh.bundle.patch` 找到 `cordis.patch.yml`，只插入一个 group，不动根配置。

要求 Node `^22.19.0 || >=24.0.0`，DSH `>=0.2.0-rc.1 <0.3.0-0`。

npm 装的用户拿不到 `examples/` 与 `tests/`，自检只能打导出面：

```bash
node -e "import('dsh-butler').then(m=>console.log(Object.keys(m).sort().join(',')))"
```

期望看到 `apply,describeFailure,inject,name`。有 `apply` 就说明宿主能装载。

## 三个命令

| 命令 | 干什么 |
| --- | --- |
| `/dev-hub` | 把一句请求路由到十条链之一（开发六条 + 办公四条），只判定不实现，默认 `dryRun` |
| `/dsh-plugin-team` | `team` 链的执行体：出任务书与任务图、按就绪集派活、收终态报告 |
| `/butler` | 管家入口：不带参看全部工单，带一句话直接开工 |

`/butler` 另有四个短写：`show`、`pin`、`unpin`、`cleanup`，`doctor` 自检桌面那份使用说明（`--rewrite-guide` 重写一份）。

两条命令共用同一份路由表、错误码表、任务书存储和 `pluginTeam` 服务，不存在「另一个插件没装」这种状态。

## 十条链

| 你说什么 | 走哪条 | 产出 | 副作用 | 加载 |
| --- | --- | --- | --- | --- |
| 这个项目被 AI 改乱了，我不敢动 | `checkup` | 项目整理方案（哪里乱、按什么顺序收） | 草稿 | `vibe-check` |
| 帮我把这个插件发到 npm 上 | `publish` | 发布前体检清单 → 当次确认 → 派活 | 不可逆 | `npm-publish` |
| 把这个文件夹传到 GitHub | `repo` | 上传方案草稿 → 当次确认 → 派活 | 不可逆 | `github-upload` |
| 按老流程建个团队把这个插件写出来 | `team` | 团队 DAG + 成员编制 → 派活（走 pluginTeam 服务） | 草稿 | `dsh-plugin-team` |
| cordis 里 effect 该怎么写 | `constraint` | 技术约束清单（ENTRY / FLOW / BOOST 三层） | 无 | `dsh-plugin-guide` |
| 我想做一个剪贴板历史搜索插件，值不值得做 | `sourcing` | 立项卡（一句话价值 + MVP 边界 + 用户流程 + 上线前要定的事） | 无 | `vibe-check` |
| 把昨天那场会的记录整理成会议纪要 | `minutes` | 会议纪要草稿（议题 / 结论 / 待办三栏，每条待办带负责人与期限占位） | 草稿 | `office-docx` |
| 把这周的工单整理成周报 | `report` | 周期汇报草稿（做了什么 / 卡在哪 / 下一步），数字只取工单与审计里的实数 | 草稿 | `office-hub` |
| 查一下公司知识库里关于报销的规定 | `kbsearch` | 按岗位知识域检索后的引用清单（只查本岗位可见的域；未接入就说未接入，不拿空结果冒充"没命中"） | 无 | `kb-retriever` |
| 这张报销单给不给过 | `approval` | 按岗位权限矩阵判一次：放行 / 要你确认一次 / 这个岗位不许（三条互斥，只给结论不给建议） | 草稿 | （不加载 skill，当场判） |

改路由只改 `src/services/router.js` 一处：帮助文本与这张表都由 `src/services/chain-catalog.js` 从同一份数据渲染，`tests/suite-im-v2.mjs` 会逐字比回本文件的表格，漂了会红。

前六条是**开发链**（`dev_hub_route` 的主场）；后四条是**办公链**，挂在同一条命令与同一张判定表上，但不进 `chainsEnabled` 的取值域——配置里少写一项就会拒掉整份配置，所以那个开关仍然只管开发六条。办公四条全是 `none` / `draft` 副作用，没有一条会写盘或对外发。

## 四个模型工具

`dev_hub_route` 走十条链（开发六条 + 办公四条）。`plugin_team` 出任务书与派活。`butler_board` 读工单看板。`butler_route` 管分层选路。

分层选路回答的是「这件事该按哪一层的规矩办」，一次只答一层：

| 层 | 给什么 |
| --- | --- |
| `catalog` | 手上有哪些本事，每棵树每个分支一行摘要，不含任何 SKILL.md 正文 |
| `domain` | 这是文学还是非文学，带置信度与理由，判不准时给一句现成的反问 |
| `branch` | 落在哪一类，附候选 skill 名单 |

上一层的产出是下一层的输入，正文按需读，不整包塞上下文。

## 确认卡

不可逆动作要先过一张卡，只有三样：要动什么、动完什么样子、我不想动。看完点确认才派活。

默认 `requireConfirmEachTime` 为真，同一个动作每次都要当场确认，不记「上次点过」。

## 界面

五种小组件、一条灯柱细条、一个侧栏入口。卡片可以自由拖动，位置记在本机，第 6 版布局的坐标会自动迁移，老数据不丢。

工单看板分三段，卡底有「下一张」，按阻塞与「需要你动手」优先。行尾与卡底的「取消」都要点两次，第二次才真执行。

管家界面挂在宿主原生设置页里，不另造一页。语音朗读走云端合成，取不到时回落到系统语音。

## 配置

全部可省，默认值在 `src/config.js`。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `chainsEnabled` | 六条全开 | 关掉某链只影响路由，不卸载 skill |
| `security.allowIrreversible` | `false` | 关着时 `repo` / `publish` 只出草稿 |
| `security.requireConfirmEachTime` | `true` | 不可逆动作每次都要当次确认 |
| `teams.maxMembers` | `3` | 单次派活批次的成员上限 |
| `teams.defaultTemplate` | `standard` | `standard` / `slim` / `scaled` |
| `teams.reviewRound` | `1` | 四审轮次，修复后为 2 |
| `workOrderRoot` | 空 | 空则取 `$DSH_HOME/butler/work_orders`；两处都没有就报 `E_DSH_HOME_MISSING`，不退化成内存 |
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` |

配置校验失败返回 `E_CONFIG_INVALID` 与字段名，不抛；`apply` 装配期才转成异常并中止，避免半装配。

## 落盘

每张单一个目录：`index.json` 是指针，`<rev>.json` 是那一版快照，写入期间多一个 `.lock`。顺序是先落快照再原子换指针，中途崩掉只留一个没人指向的孤儿快照。

锁是文件级互斥，等锁上限 120ms、每 5ms 试一次。拿不到就返回结构化失败，带持有者 pid 和时间，标 `retryable`。残留锁超过 30s 直接抢。

## 桥

`/api/dsh-butler` 下十三条端点，十条 exact 路由加 advance、beacon、session。只注册 `127.0.0.1`，校验 `Host` 头。

## 卸载

```bash
dsh plugin --profile desktop remove dsh-butler
```

卸载不删工单目录。

## 已知边界

- `routing.provider` / `model` / `reasoningEffort` 是预留键，本版不生效，空串表示继承宿主运行时路由。
- `skillsRoot` / `paths.docsRoot` 同样是预留键。
- 招人、派活、四审都在宿主内完成，不吃外部队列。

## 许可

MIT。
