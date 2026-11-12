# dsh-butler 与 DeepSeek Super Agent 对齐说明

> 依据：两条抖音视频的本机逐字稿（2026-11-08 用 `~/douyin/one-video.mjs` 转写，产物在 `~/douyin/work/单条/media/`）。
> 边界：任务书规定不做用户画像记忆、不做主动心跳、不建远端、不 push、不 publish；本文只写映射与改动计划。

## 0. 两条视频的论点

### 第二条（小白debug《Super-agent 是什么？》，468 秒，2986 字）
七个机制：双层架构（Router 轻模型判断分发、Walker 强模型从头跟到尾）；事件驱动（群 / GitHub / CI 的 Trigger，先规则过滤再模型判断）；订阅与直通（同一 PR、同一话题、同一邮件串的后续直接送 Walker，Router 少做 30% 判断、省 30% Token）；批处理（消息越多每条越便宜，6.4 秒 → 1.6 秒）；全双工（派活异步化，跑长任务时仍能接话）；存算分离（思考上云、环境留本地）；Watchdog（独立 Agent 定期检查卡住或跑偏）。结论：Super Agent = 连续 + 主动 + 高效 + 持久，DeepSeek 开源的只是研究原型。

### 第一条（小天fotos《锐评！DeepSeek 开源的 Super Agent 还差点意思》，528 秒，3437 字）
接受问题与机制，批评根因分析不够深：三代 AI 演进但 session 列表没变，AI 越强越想多开并发，瓶颈变成人自己；核心批评是「共同上下文」——任务可并行，但背景仍要人一遍遍补，Walker 越多上下文入口越忙；出路是个人上下文持续跟着人、不属于某个 session，用 Ontology（实体、关系、行动、状态、有效期）做个人语义层，区分「记忆」（以前发生过什么）与「本体」（现在有哪些人事物、什么关系、什么状态）；评价基准上，GitHub/CI 是已结构化场景，那是工程赢了不是 Agent 赢了；三个检查项是数字本体、场景专属 harness、专属模型。

### 共识与分歧
共识：瓶颈是人的注意力；解法是加一层 Router；事件驱动与订阅直通必要；汇报必须短。
分歧：根因（调度 vs 上下文）、解法重点（工程机制 vs 本体与上下文治理）、评价基准（工程实测 vs 通用 PA）。
一句话：第二条给机制清单，第一条指出机制之后缺「上下文跟谁走」。

## 1. 四层映射

### 1.1 任务抽象
Work Order = SuperAgent 的 Task：11 状态机、23 条推进边、磁盘为真源；`attention`（blocked / done / running）与 `digest`（状态人话 + 目标句前 24 字）是派生字段，不动 16 字段契约；排序为 钉住 > 卡住 > 完成 > 运行中。

### 1.2 拓扑：Butler = Router，成员 = Walker
Butler 服务层只判断与分发；`session/launcher.js` 调宿主 `ctx.agents.create`（六个失败码、重试一次写在调用点、审计一行、孤儿会话）；`model/policy.js` 按 P1–P8 选模型与思考强度（Router 轻、Walker 强）。

### 1.3 注意力：三条闸 + 中断预算
只有三类动作打断人：不可逆、对外可见、执行第三方代码。同一时刻最多一次主动打断，其余聚合排队，用户回来给 digest。气泡交互仍是设计稿；左上角退出按钮等宿主 UI slot，没有就先 `/butler exit` 兜底。

### 1.4 可恢复：状态、会话、审计三者对齐
工单落盘 `<rev>.json` 快照 + `index.json` 指针；审计 `audit/<UTC 日期>.jsonl` 独立于快照；`meta.created_session_ids` 与重启后会话接回尚未接。

## 2. 已落地（实测）
- P0：`attention` / `digest` 派生；`SUMMARY_CHAR_MAX = 200` 硬上限（超限按 `E_TASK_CONTRACT_INVALID` 打回、不静默截断）。
- P1：`model/policy.js`（P1–P8，八行探针 8/8）；`core/audit.js`（JSONL 写入与读回验证，纯内存降级）；`session/launcher.js`（六失败码，五路探针）；`service.createSession` 接线 + `suite-team` 两条断言。
- 数字（2026-11-10 t11 收尾实测，逐套失败数为 0，已定稿）：`smoke` 349/349（hub 78 + team 157 + t41 26 + wechat 19 + repair2 20 + 接缝 37 + 接线 12）、`acceptance` 15/15、`check:all` 61 文件、`npm pack --dry-run` 59 文件 151.8 kB（unpacked 471.3 kB，含 README / CHANGELOG 字节，文档再改会小幅抖动）。相对 t7 的 325/325 与 148.9 kB，`suite-hub` 74→78 来自 t10 新增的 4 条能失败的断言，`suite-team` 保持 157；同日更早的 317 / 324 与 145.2 / 147.5 kB 只是过程值。四项输出原文与八行 sha256/mtime 见 `docs/交付报告.md` 第 7 节。

## 3. 待办
1. P2：被动 watchdog（启动扫描 + 停滞标记，不加定时器）、通知聚合与 digest —— 停滞标记**已完成**（`listWorkOrders` 派生 `stalled`：24 小时判据、整 24 小时判 false、时间缺失或非法不抛；排序 钉住 > 卡住 > blocked > done > 其余；t4，8 条 mock store 断言）。通知聚合**已接入**：判据是 `src/services/attention-budget.js` 的 `budgetAttention()` → `interrupt / queued / digest`（t5，7.6 节 16 条用例），接线在 `src/services/team-service.js:737`（`listWorkOrders` 返回体新增 `attentionBudget`）与 `src/commands/butler.js:26`（面板首屏 interrupt → digest → 列表），接线断言见 `tests/suite-team.mjs` 455–548 行。
2. 文档计数同步 —— **已完成并定稿**：246/246、306/306、133.6 kB、133.4 kB、56 文件、57 文件已从「当前口径」段落清掉，只在标注「当时快照」的历史段落保留；当前口径见第 3 节（2026-11-10 t19 终稿实测：smoke 349/349、acceptance 15/15、check 61 文件、pack 59 文件 154.3 kB）。
3. 气泡交互数据面与左上角退出按钮（等宿主 UI slot）。
4. 不做：云端数字本体、用户画像、常驻心跳/定时器、自动安装/升级插件。
