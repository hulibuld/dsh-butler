# 参考调研：Super-agent 与 Butler（2026-11 检索）

> **取证等级：候选级。** 本轮 `web_search` 与 `web_fetch` 所走的 DeepSeek 端点均返回 HTTP 401（`Authentication Fails, your api key: ****c80e is invalid`），正文没有抓下来；以下全部来自 `multi_search`（bing/ddg）与 `advanced_search`（exa）返回的**标题 + 摘要**。引用前请二次打开原文核对，不要把本文当最终事实。

---

## 0. 先拆一个同名歧义：superagent ≠ Super-agent

| 名字 | 是什么 | 与本插件的关系 |
|---|---|---|
| `superagent`（npm） | 浏览器/Node 通用的 HTTP 请求库，50KB 压缩版 | 无关 |
| **Super-agent**（DeepSeek，2026-10 提出） | 一种「常驻、事件驱动、主动找活」的智能体形态与系统架构，Router + Worker 双层 | **高度相关**：与本插件「派活 / 被唤醒 / 不主动心跳」的取舍直接对照 |

搜索里两类结果混在一起，读的时候先分清是哪一类，否则会把 HTTP 库的文档当架构文档。

---

## 1. Super-agent：Router + Worker 双层

摘要层面的要点（来自 eogee 实战教程、CSDN 解读、IT之家报道、百度百科词条、B 站讲解）：

- **双层结构**：Router 负责接收与分派，Worker 负责执行；不是单个会话里「你问一句、它答一句」。
- **常驻在线**：不再绑定单次手动会话，跨会话持续存在。
- **事件驱动**：由事件触发工作，而不是靠用户每次开口。
- **主动找活**：会主动发现可做的事，而不是纯被动响应。
- **并行与持久**：多 Worker 并行、状态持久化。

与本插件的关系有两面：

1. **反面**：本插件明确「不做主动心跳、不做定时轮询、不自造第二套调度」（任务书第二节、第三节），Super-agent 的「主动找活」正是本版刻意不做的部分。这不是遗漏，是边界。
2. **正面**：「事件驱动」与「被唤醒」是同一件事的两种说法——本插件用宿主终态报告唤醒 Butler，恰好落在 Super-agent 的「事件驱动」这一半，只是不承担「主动找活」那一半。

---

## 2. Butler：至少四类实现，别混为一谈

| 来源 | 它是什么 | 可借鉴的点 |
|---|---|---|
| 《Butler AI: how my personal agent team decides, remembers and learns》 | 个人 agent 团队的定位与分工（「COO × 导师 × 教练」） | 「一个 bot 干不完所有事」的分工思路；决策 / 记忆 / 学习三段 |
| Butler Docs · Brain | Alfred 的记忆系统：Cards 式保存文件、资源、产出与工作文档 | 「最小任务记忆」的对照物：本插件只存 must_hold / not_doing 摘要，不做 Cards 式全量记忆 |
| Teycir/Butler | 本地优先的后台协调引擎，注册多个 AI agent，维护 event-sourced 共享记忆 | **event-sourced 共享记忆** + 「注册活跃 agent」两件事，和本插件的「状态落盘 + 派活」是同一类问题 |
| BMB「Be My Butler」 | Claude Code 多代理编排系统，强调 worktree 隔离 | **worktree 隔离** 与本插件的「写面互斥」对应 |
| fantasyxxj/aibutler | 多 AI 人格协同（数据、代码、运营、翻译各一个人格，可互相 ask） | 「人格隔离 + 互相可问」；本版不做用户画像，只借它的隔离思路 |

---

## 3. 映射到 dsh-butler 本版

| 概念 | 本插件现状 | 可借鉴 / 差距 |
|---|---|---|
| Router / Worker | `router.js` 六链路由 + 派活给执行体 | 已有 Router 的雏形；Worker 由 AgentTeams 承担，本插件不自造 |
| 事件驱动唤醒 | `host/terminal-events.js` 用宿主真实事件 `subagent/end` 承载终态，零定时器 | 与 Super-agent 的「事件驱动」同向；「主动找活」不做 |
| 共享记忆 | 最小任务记忆只存 must_hold / not_doing，8KB / 20 条 / 80 字上限 | Teycir/Butler 的 event-sourced memory 是更重的方案；本版按任务书只做最小记忆 |
| 多 agent 隔离 | 写面互斥（`assertWriteScopesDisjoint`）+ 对外只提示（`hintWriteScope`） | BMB 的 worktree 隔离是更强隔离；本版靠写面约束 |
| 审计留痕 | history 记录推进者；F-01 修掉了「模型自报用户确认」 | Butler Docs 的 Brain 更偏内容归档；本插件偏状态审计 |

---

## 4. 结论与后续可做

1. **本版边界是对的**：Super-agent 的「常驻 + 主动找活」与本插件「不做主动心跳、不造第二套调度」相冲突，按任务书第十一节保持不做。
2. **事件驱动这一半已经落地**：终态报告走宿主真实事件，不轮询、不定时。
3. **可借鉴但本版不做**：Cards 式全量记忆（本版只做最小任务记忆）、event-sourced 共享记忆（需要更大的存储与回放设计）、worktree 级隔离（本版用写面互斥）。
4. **下一步值得调研**：Teycir/Butler 的 event-sourced 实现细节、BMB 的 worktree 隔离做法、Super-agent 的 Router-Worker 消息协议——这些需要读正文，本轮只到摘要级。

---

## 4.5 GitHub 仓库级线索（2026-11-08，platform_search 摘要）

> 以下星标数与简介来自 GitHub 搜索摘要，未打开仓库正文；只作「有哪些现成实现、值不值得读」的索引，引用前需二次核对。

### Super-agent 类

| 仓库 | 星标 | 简介要点 | 与本插件的关系 |
|---|---|---|---|
| [bytedance/deer-flow](https://github.com/bytedance/deer-flow) | 85110 | 长程 SuperAgent harness：沙箱、记忆、工具、skill、子代理、消息网关 | 「子代理 + 记忆 + 消息网关」三件事与本插件的派活 / 记忆 / 唤醒同构，最值得读 |
| [iflytek/astron-agent](https://github.com/iflytek/astron-agent) | 8921 | 企业级 agentic workflow 平台，面向 SuperAgent 构建 | 工作流平台化的参照；本版不做平台，只做单机闭环 |
| [superagentxai/superagentx](https://github.com/superagentxai/superagentx) | 207 | 策略驱动的自治 agent，统一控制面（工具 / MCP / 模型 / 数据 / 策略） | 「统一控制面 + 策略」的命名可借鉴到 Butler 的动态选择策略表 |
| [AlekseiUL/openclaw-superagent](https://github.com/AlekseiUL/openclaw-superagent) | 41 | 记忆、自愈、自我改进、语音、自动化 | 自愈与本版 `interrupted` 标记同向；本版不做自我改进 |
| [KangPossessEnergy/AI_SuperAgent](https://github.com/KangPossessEnergy/AI_SuperAgent) | 18 | 对齐 OpenClaw 核心能力 | 参考价值有限 |

### Butler / 管家编排类

| 仓库 | 星标 | 简介要点 | 与本插件的关系 |
|---|---|---|---|
| [XHXIAIEIN/orchestrator](https://github.com/XHXIAIEIN/orchestrator) | — | 「AI butler orchestrator」：24/7 自治 agent、六部门、SOUL 人格、实时面板 | 「六部门」对应本插件六链路由；「实时面板」本版不做 |
| [Garrettc123/autonomous-butler-core](https://github.com/Garrettc123/autonomous-butler-core) | 2 | 企业级自治编排平台，多 agent 零人工干预 | 与本版「人在环、不可逆必须确认」相反，只作反例 |
| [zoro-jiro-san/butler](https://github.com/zoro-jiro-san/butler) | — | AI Agent Treasury & Orchestration（黑客松项目） | 金融场景，参考价值低 |
| [ShadowKnightMK4/ButlerSDKPreview-GoldSource](https://github.com/ShadowKnightMK4/ButlerSDKPreview-GoldSource) | 3 | C# AI Chat/Agent 库，多 LLM 供应商切换 | 「多供应商切换」对应动态选模型；本版不做自动路由 |

### Agent 大脑 / 记忆控制类

| 仓库 | 星标 | 简介要点 | 与本插件的关系 |
|---|---|---|---|
| [AnubisQuantumCipher/sia](https://github.com/AnubisQuantumCipher/sia) | 31 | 持久、联想、自巩固记忆：本地嵌入、类型化知识图谱、确定性认知核、结果学习 | 比本版「最小任务记忆」重得多；本版只存 must_hold / not_doing 摘要，不引入图谱 |
| [EdJb1971/Emergent_Cognitive_Architecture_bob](https://github.com/EdJb1971/Emergent_Cognitive_Architecture_bob) | 10 | 脑启发认知架构：基底核 RL、海马记忆巩固、前额叶元认知 | 研究向，与本插件工程目标距离远 |
| [aviralmathur/enterprise-brain](https://github.com/aviralmathur/enterprise-brain) | 5 | 受治理的 agent 舰队：append-only 输出账本、来源级联、计算作用域、agent 注册表、审计轨迹 | **append-only 账本 + 审计轨迹**与本插件的 history / evidence 最接近，值得读 |
| [shashank-sn/organisation.md](https://github.com/shashank-sn/organisation.md) | 6 | 以 git 仓库为后端的组织记忆层（MCP server） | 「记忆放版本控制」可用于最小任务记忆的备份形态 |
| [danieljustus/symaira-brain](https://github.com/danieljustus/symaira-brain) | 1 | 便携 agent 上下文与控制：记忆、技能、配置、MCP 网关 | 参考价值有限 |

**小结**：三组里最值得读的是 `bytedance/deer-flow`（子代理 + 消息网关）、`aviralmathur/enterprise-brain`（append-only 审计账本）、`XHXIAIEIN/orchestrator`（六部门对应六链）；全部为摘要级证据，正文未读。

## 5. 来源清单（候选级，未抓正文）

- https://github.com/superagent-ai/superagent —— prompt injection / 数据泄漏防护（另一个 superagent 项目）
- https://www.npmjs.com/package/superagent —— HTTP 请求库
- https://eogee.com/article/302 —— Super-agent 架构详解与 dsh-superagent 原型实战教程
- https://blog.csdn.net/aidoudoulong/article/details/169731044 —— DeepSeek 开源 Super-agent：双层架构、主动找活
- https://www.ithome.com/1/020/615.htm —— DeepSeek 提出 Router + Worker 双层架构
- https://baike.baidu.com/item/Super-agent/69584268 —— 百度百科词条
- https://www.bilibili.com/video/BV1LYxd6EEAH/ —— 20 分钟讲清楚 DSH-SuperAgent
- https://www.varunchoraria.com/butler-ai/ —— Butler AI：个人 agent 团队如何决策、记忆、学习
- https://docs.butler.now/ai/brain/ —— Butler Docs · Brain 记忆系统
- https://github.com/Teycir/Butler/blob/master/README.md —— 本地优先后台协调引擎
- https://project820.github.io/be-my-butler/index.zh-TW.html —— BMB 多代理编排
- https://github.com/fantasyxxj/aibutler —— 多 AI 人格协同
