# Japlos v2 运行时数据库结构报告（routeC 只读勘察）

> 勘察对象：`kernel.orig.sqlite3`（1,028,096 B）+ `auth.orig.sqlite3`（12,288 B）
> 位置：`/Users/joyfon620/.dsh/butler/diag/japlos-routeC/sql/`
> 方式：全程 `sqlite3 -readonly` / `file:…?immutable=1`，未启动应用、未附着进程、未联网、未改动任何文件
> `PRAGMA integrity_check = ok`，`journal_mode = wal`，副本的 `-wal` 为 0 字节（数据全在主库文件里）
> 脱敏规则：密钥/令牌字段一律 `substr(col,1,6)||'…'||length(col)`，全文不含任何明文凭据

---

## 一、库总览

### 1.1 两个物理库

| 文件 | 大小 | 表数 | 角色 |
| --- | --- | --- | --- |
| `kernel.orig.sqlite3` | 1,028,096 B | 53 | 内核主库：配置、信息总线、Agent 运行时、权限/委托 |
| `auth.orig.sqlite3` | 12,288 B | 1 | 凭据库：`auth_profile_store`，只存 secret |

两个库通过「引用字符串」软关联（无外键，见 2.1 节）。凭据库的运行时原件在
`~/Library/Application Support/Japlos/credentials/auth.sqlite`（12288 B，权限 600）。

### 1.2 全局元信息（`metadata` 表，4 行）

| key | value |
| --- | --- |
| `schema_version` | `7` |
| `kernel_version` | `1.1.70` |
| `configuration_revision` | `2` |
| `speech_recognition_configuration_v1` | `{"defaultProvider":"macos.system","resourceID":"volc.seedasr.sauc.duration","revision":1}` |

### 1.3 表清单与行数（53 张，按行数降序；0 行也列全，便于判断「有表无数据」的子系统）

| 表名 | 行数 | 备注 |
| --- | ---: | --- |
| `information_revisions` | 70 | 信息总线的版本流 |
| `agent_runtime_turns` | 48 | 对话/事件流 |
| `capability_delegations` | 40 | 能力委托（30 秒 TTL） |
| `permission_grants` | 24 | 静态授权 |
| `information_heads` | 22 | 信息当前版本游标 |
| `persistence_migrations` | 20 | agent_runtime v1–v20 |
| `information_types` | 11 | 信息类型注册表 |
| `cancellations` | 9 | 取消登记 |
| `agent_runtime_tasks` | 8 | 任务 |
| `agent_runtime_task_plans` | 8 | 计划（1:1 挂任务） |
| `agent_runtime_scheduled_work` | 8 | 调度单元 |
| `agent_runtime_run_attempts` | 8 | 执行尝试 |
| `agent_runtime_speech_replies` | 8 | 语音回复文本 |
| `runs` | 8 | 运行实例 |
| `subscriptions` | 3 | 信息订阅 |
| `configurations` | 2 | 当前配置 |
| `configuration_history` | 2 | 配置历史 |
| `speech_profiles` | 2 | 语音档 |
| `custom_model_routes` | 1 | 自定义模型端点 |
| `agent_runtime_sessions` | 1 | 会话 |
| `agent_runtime_primary_sessions` | 1 | 主会话映射 |
| `agent_runtime_knowledge_library_migrations` | 1 | 值 `legacy-v1` |
| `metadata` | 4 | 见 1.2 |
| `deliveries` | 0 | 订阅投递 |
| `context_snapshots` | 0 | 上下文快照 |
| `modules` | 0 | 模块注册 |
| `information_processors` | 0 | 信息处理器 |
| `generated_tool_artifacts` | 0 | 生成式工具产物 |
| `tool_package_publishers` | 0 | 工具包发布者 |
| `agent_runtime_tools` | 0 | 工具注册 |
| `agent_runtime_tool_projects` | 0 | 工具工程 |
| `agent_runtime_tool_source_revisions` | 0 | 工具源码版本 |
| `agent_runtime_tool_incidents` | 0 | 工具事故 |
| `agent_runtime_tool_packages` | 0 | 工具包导出 |
| `agent_runtime_tool_package_installations` | 0 | 工具包安装 |
| `agent_runtime_memory_embeddings` | 0 | 记忆向量 |
| `agent_runtime_memory_recognition_jobs` | 0 | 记忆识别作业 |
| `agent_runtime_situations` | 0 | 情境 |
| `agent_runtime_task_privacy` | 0 | 任务隐私标记 |
| `agent_runtime_task_desktop_only` | 0 | 仅桌面标记 |
| `agent_runtime_feishu_messages` | 0 | 飞书消息 |
| `agent_runtime_mcp_events` | 0 | MCP 事件 |
| `agent_runtime_mcp_event_cursors` | 0 | MCP 游标 |
| `agent_runtime_knowledge_documents` | 0 | 知识文档 |
| `agent_runtime_knowledge_chunks` | 0 | 知识分块 |
| `agent_runtime_knowledge_terms` | 0 | 知识词项 |
| `agent_runtime_knowledge_vectors` | 0 | 知识向量 |
| `agent_runtime_knowledge_libraries` | 0 | 知识库 |
| `agent_runtime_knowledge_library_documents` | 0 | 库↔文档 |
| `agent_runtime_knowledge_import_receipts` | 0 | 导入回执 |
| `agent_runtime_knowledge_import_library_receipts` | 0 | 库导入回执 |
| `agent_runtime_knowledge_deletions` | 0 | 删除作业 |
| `agent_runtime_knowledge_deletion_aliases` | 0 | 删除别名 |
| `auth_profile_store`（auth 库） | 1 | 凭据 |

**视图/触发器只有一对**：`audit_log` 是空壳 VIEW（所有列 `CAST(NULL AS …)` 且 `WHERE 0`），
配 `discard_legacy_audit` 这个 `INSTEAD OF INSERT` 触发器，体内只有 `SELECT 1;`。
→ 旧审计表已被降级为「写入被静默吞掉」的兼容壳，库内**不存在任何审计记录**。

### 1.4 schema 设计的两个统一特征

1. **JSON 列为主**：几乎所有业务表都是「少量可索引列（id / state / FK / 时间戳）+ 一个 `record_json`（或 `content_json`）整对象列」。
2. **为 JSON 字段建表达式索引**，例如
   `idx_agent_runtime_turns_task_kind_time ON agent_runtime_turns(task_id, json_extract(content_json,'$.kind'), created_at)`、
   `idx_agent_runtime_tasks_previous ON agent_runtime_tasks(json_extract(record_json,'$.continuity.previousTaskID'))`。
   → 可用 `json_extract` 直接在 SQL 里定位运行时状态，不必解析应用日志。

---

## 二、四个问题的答案

### 2.1 问题 a：`configurations` / `custom_model_routes` 存的是什么？端点、provider、model id 可见吗？密钥什么形态？

**结论：三者全部可见（明文），密钥不在 kernel 库，而在同目录一个独立的、未加密的 SQLite 文件里。**

#### (1) `configurations` —— 只有两条「指针级」配置

表结构：`configurations(scope, path, revision, record_json)`，主键 `(scope, path)`。
`configuration_history` 结构相同、主键 `(scope, path, revision)`。

实际 2 行（`configurations.scope` / `path` / `record_json.value`）：

| scope | path | revision | value |
| --- | --- | ---: | --- |
| `user` | `agents.default.model.provider` | 1 | `custom.e1979986-52e8-4421-8ad6-01820a2d3043` |
| `user` | `agents.default.model.id` | 2 | `deepseek-flash` |

`record_json` 形态统一为 `{path, revision, scope, updatedAt, updatedBy, value}`，
两条都是 `updatedBy="local-user"`、`updatedAt="2026-11-11T13:07:49Z"`。

**`configuration_history` 的 2 行与上表逐字节相同** —— 说明这是库初始化时写入的初值，从未被改过，尚无历史分叉。

关键点：`configurations` 本身**不存端点和密钥**，只存两个名字——provider 记录名 + model id。

#### (2) `custom_model_routes` —— 端点定义就在这里（1 行）

表结构：`custom_model_routes(route_id PK, revision, created_at, created_by, record_json)`。
该行 `route_id = custom.e1979986-52e8-4421-8ad6-01820a2d3043`（与上面 provider 配置值一致），`revision=1`，`created_by="local-user"`。

`record_json` 顶层只有两个键：`profile`(object) + `protocolKind`(text)。展开如下
（读自 `custom_model_routes.record_json` → `$.profile.*`）：

| JSON 路径 | 值 | 说明 |
| --- | --- | --- |
| `$.profile.adapter` | `openai.chat-completions` | 适配器 |
| `$.profile.baseURL` | `https://api.deepseek.com/v1` | **端点 URL（明文）** |
| `$.protocolKind` | `openai.chat-completions` | 协议种类 |
| `$.profile.models` | `["deepseek-flash"]` | **model id（明文数组）** |
| `$.profile.executionLocation` | `remote` | 远端执行 |
| `$.profile.prefersStreaming` | `true` | 流式 |
| `$.profile.requestTimeoutSeconds` | `120` | 超时 |
| `$.profile.version` | `1.0.0` | 记录版本 |
| `$.profile.id` | `custom.e1979986-…3043` | 与 route_id 同值 |
| `$.profile.hostedTools` | `[]` | 空 |
| `$.profile.additionalHeaders` | `{}` | 空（无自定义头） |
| `$.profile.principalID` | 57 字符，前缀 `servic…` | 实测 **等于** `'service.model.' || route_id` |
| `$.profile.credential.reference` | 80 字符，前缀 `store:…` | 指向凭据库的引用 |
| `$.profile.credential.style` | `bearer_authorization` | 认证风格 |
| `$.profile.credential`（内联密钥字段） | **不存在** | 无 `secret`/`apiKey`/`token` 内联字段 |

#### (3) 密钥形态：不是钥匙串，是明文 sk- key 存在独立 SQLite

`auth.orig.sqlite3` 的全部 schema 只有一句：

```sql
CREATE TABLE auth_profile_store(reference TEXT PRIMARY KEY NOT NULL, secret TEXT NOT NULL);
```

实测 1 行（脱敏）：

| 列 | 形态 |
| --- | --- |
| `reference` | `store:…`（前 6 字符），总长 80 |
| `secret` | `sk-87b…`（前 6 字符），**总长 35** |

判定依据（全部为布尔探测，未输出明文）：

- `secret LIKE 'sk-%'` → **YES**：是标准 API key 前缀
- `secret NOT GLOB '*[^ -~]*'` → **YES**：全部为可打印 ASCII，**无加密二进制噪音**
- `secret GLOB 'sk-[A-Za-z0-9]*' AND secret NOT GLOB '*[^A-Za-z0-9-]*'` → **YES**：形如 `sk-` + 字母数字
- `secret GLOB '*[=+/]*'` → **NO**：不是 base64/PEM
- `kernel` 侧探测：`SELECT COUNT(*) FROM custom_model_routes WHERE record_json LIKE '%sk-%'` → **0**
  → kernel 库内**没有任何**密钥前缀，确实外置

**两库关联已验证为同一凭据**：用 `ATTACH 'file:auth…?immutable=1'` 跨库比对
`custom_model_routes.record_json.$.profile.credential.reference` 与 `auth_profile_store.reference` → **MATCH**（完全相等）。

**所以「密钥以什么形态存的」的准确答案是：**
**明文 API key（`sk-` 开头、35 字符）+ 一个 `store://` 形式的引用索引，存放在 `auth.sqlite` 里；**
**不是钥匙串（Keychain）、不是加密 blob、也不是环境变量。**
`store://` 这个命名容易让人以为走了系统钥匙串，实际只是**另一个 SQLite 文件**（无 `PRAGMA key`、无 SQLCipher 迹象，字段即纯文本）。
运行时原件路径：`~/Library/Application Support/Japlos/credentials/auth.sqlite`（文件权限 600）。
→ 该结论已由文件内容形态 + schema 双重证实；**加密与否的最终确认依赖「文件不是 SQLCipher」这一点，属强证据但非密码学证明**（标：**基本证实，未做解密对抗性验证**）。

#### (4) 运行时自证：这两条配置确实被使用

`agent_runtime_turns.content_json` 中只有 1 条记录同时带 model/provider，即 `batchID="awakening-network"` 的 `tool_result`：

```json
"output": {
  "modelID": "deepseek-flash",
  "providerID": "custom.e1979986-52e8-4421-8ad6-01820a2d3043"
}
```

与 `configurations` 的 `agents.default.model.id`=`deepseek-flash`、`agents.default.model.provider`=`custom.e1979986-…3043` **完全一致**。
→ 配置层 → 路由层 → 运行时实际调用，三者闭环可证。

---

### 2.2 问题 b：`information_types`(11) 与 `information_heads`/`information_revisions` 是不是「提示词/知识条目」存储？

**结论：不是。这是「信息总线」（event/information bus）的类型注册表 + 版本流，与 `RT/Prompts` 的 60 份 md 没有任何关系；提示词完全不入库。**

#### (1) `information_types` = 11 条「类型定义」，不是内容

表结构 `information_types(type_id, schema_version, record_json)`，主键 `(type_id, schema_version)`。
11 条 `type_id` 全部是 `core.*@1`：

`core.agent.inbox@1`、`core.configuration.changed@1`、`core.device.state@1`、
`core.mcp.event@1`、`core.memory.item@1`、`core.message@1`、`core.notification.requested@1`、
`core.schedule@1`、`core.self-healing.startup@1`、`core.system.resource@1`、`core.task.item@1`

`record_json` 是**类型描述**，字段固定为
`description` / `schema{type,properties,required}` / `schemaVersion` / `searchableFields` / `sensitiveFields` / `identityFields` / `defaultProcessors` / `typeID`。

例（`information_types.record_json`，`core.task.item@1`）：
`{"description":"A durable item representing something a user intends to complete.","schema":{"properties":{"description":{"type":"string"},"status":{"type":"string"},"title":{"type":"string"}},"required":["title","status"],"type":"object"},...}`

注意 `core.mcp.event@1` 的 `sensitiveFields` 是 **`["payload"]`** —— 全库唯一标了敏感字段的类型。
→ 这是**数据契约注册表**（类似 Avro/Protobuf schema registry），不含任何提示词文本。

#### (2) `information_revisions` = 实际内容，但内容是「宿主设备状态」，不是知识

70 行，按 `information_revisions.type` 分布：

| type | 行数 | namespace | owner |
| --- | ---: | --- | --- |
| `core.system.resource@1` | 69 | `system` | `agent-runtime` |
| `core.configuration.changed@1` | 1 | `configuration` | `local-user` |

`record_json` 统一信封：`confidence` / `correlationID` / `exportClassification`（值 `"local_only"`）/
`informationID` / `namespace` / `observedAt` / `owner` / `payload` / `revision`。

`payload` 实际形态（`core.system.resource@1`）：
`{path, present, resource{availability, capabilities[], completeness, id, kind, name, path, permission, properties{…}}}`
—— 即**本机硬件/设备状态快照**（电源、电池、显示器、音频、HID 键盘鼠标）。

那条唯一的 `core.configuration.changed@1`：
```json
"informationID": "97A72516-35A1-4BE5-8506-672026C1EA14",
"payload": {"modelRevision":2, "path":"agents.default.model", "providerRevision":1,
            "revision":2, "scope":"user",
            "value":{"modelID":"deepseek-flash","providerID":"custom.e1979986-…3043"}}
```
→ 改配置时会向信息总线发一条变更事件。**仍然不是提示词。**

#### (3) `information_heads` = 当前版本游标（22 行）

表结构 `information_heads(information_id PK, revision_id REFERENCES information_revisions)`。
22 个 `information_id` 全部是 `system://` 设备路径，例：
`system://system.power.battery.internalbattery-internalbattery-0-0`、
`system://system.displays.1`、
`system://system.devices.audio.builtinspeakerdevice`、
大量 `system://system.devices.hid.*`；
另有 1 条 UUID `97A72516-…`（即上面那条 configuration 事件）。

验证「是不是最新版本指针」：
`22 / 22` 个 head 的 `revision_id` 都等于该 `information_id` 在 `information_revisions` 中 `observed_at` 最大的那一版 → **heads 确为最新版游标**。

revision 分布（`information_revisions` group by `information_id`）：
19 个 id 各 1 条；1 个 5 条；1 个 7 条；**1 个 39 条**。
churn 最高：`battery` ×39、`displays.1` ×7、`builtinspeaker` ×5
→ 高频轮询的设备状态正是 revision 数暴涨的来源，与「知识条目」的使用模式不符。

#### (4) 与 app 包里 `RT/Prompts` 60 份 md 的关系：**无关系**

app 包内提示词实际位置（两个 bundle，**内容逐字节完全相同**，`diff -r` 输出 0 行差异、文件清单相同、各 60 份 `.md`）：

```
/Applications/Japlos-v2.app/Contents/Resources/Bailongma_BailongmaAgentRuntime.bundle/Prompts/            (60 md, 12 子目录)
/Applications/Japlos-v2.app/Contents/Helpers/JaplosDaemon.app/Contents/Resources/Bailongma_BailongmaAgentRuntime.bundle/Prompts/  (60 md)
```

子目录与份数：`awakening`(3)、`communication`(11)、`context`(4)、`core`(6)、`delivery`(4)、
`environment`(2)、`execution`(13)、`knowledge`(2)、`media`(2)、`runtime`(0)、`tools`(12)、`variants`(2)。

**排除「库里还有第二份」的四项证据（均为全库扫描）：**

| 探测 | SQL / 命令 | 命中 |
| --- | --- | --- |
| 提示词原文首句 | `SELECT COUNT(*) FROM information_revisions WHERE record_json LIKE '%You are one Agent%'` | **0** |
| 提示词原文次句 | `… LIKE '%Task contexts report your progress%'` | **0** |
| 另一份提示词首句 | `… LIKE '%runtime.model.select%'`（`tools/model-select.md` 首句） | **0** |
| 任意 md 文件名引用 | `sqlite3 .dump \| grep -oE '[a-z0-9-]+\.md'` | **0** |
| 同文本在 turns 里 | `SELECT COUNT(*) FROM agent_runtime_turns WHERE content_json LIKE '%You are one Agent%'` | **0** |

再查 `information_heads.information_id` 是否含 prompt/knowledge/memory/md 字样：
`WHERE information_id LIKE '%prompt%' OR '%knowledge%' OR '%memory%' OR '%md%'` → **0 行**。

应用支持目录侧（`~/Library/Application Support/Japlos/`）：
`find … -name '*.md' | wc -l` → **0**。目录只有 `Caches`、`DownloadStaging`、`credentials`、`feishu`、
`self-healing`、`kernel.sock`、`kernel.sqlite3`、`preferences.plist`。**不存在提示词覆盖目录。**

**补一个容易被误解的表**：`agent_runtime_knowledge_*` 共 11 张表全部 **0 行**
（唯一有值的是 `agent_runtime_knowledge_library_migrations` = `legacy-v1`）
→ 知识库/知识分块/RAG 子系统**已建表但从未启用**，也不是提示词的落点。

**结论**：
- 提示词是 app 包内的**签名资源**（`Contents/Resources/….bundle/Prompts`），运行时按需读取，**不写库、不落应用支持目录**；
- 因此**不存在「运行时第二份」**，也就**不存在「被运行时覆盖写」**的情况（未证实有写回：只有「库里查无此文本」+「盘上无覆盖目录」两个反向证据，未见直接写入路径）；
- `information_types` / `heads` / `revisions` 服务的是**设备状态与事件总线**，与提示词系统在数据层面完全隔离。

> 补充观察：同 bundle 下还有 `Injection/scenes.json`，是**场景路由配置**（`id`/`name`/`pattern` 正则/
> `responsePrompt`/`sources`/`tools`，如 music 场景 `pattern="播放|帮我播放|…|\\b(music|song|playback)\\b"`）。
> 这份同样是**包内磁盘资源，不在数据库里** —— 对路线 C 的「C3 场景路由判定」是个重要提示：判定表在盘上，判定发生在内存。

---

### 2.3 问题 c：`agent_runtime_task_plans` 与 `agent_runtime_tasks` 的「计划→任务」数据模型

**结论：这是一套「1 任务 : 1 计划 : N 步骤（当前 N=1）: 1 调度单元 : 1 执行尝试 : 1 run」的单线流水线；本库 8 条全部是同一个目标（`Handle transient awakening control`）的重复执行。**

#### (1) 字段与类型

`agent_runtime_tasks`（8 行）

| 列 | 类型/约束 | 语义（本库实测） |
| --- | --- | --- |
| `id` | TEXT PK | `task-<UUID>` |
| `session_id` | TEXT NOT NULL FK→`agent_runtime_sessions(id)` | 全部同一会话 |
| `source_turn_id` | TEXT NOT NULL FK→`agent_runtime_turns(id)` | 触发该任务的 turn（实测 = 该任务的 `agent_event` turn） |
| `parent_task_id` | TEXT（可空） | **8/8 全为 NULL**，无父子树 |
| `state` | TEXT NOT NULL | **8/8 = `succeeded`** |
| `plan_id` | TEXT（可空） | 全部 = `plan-`+id |
| `run_id` | TEXT（可空） | 全部 = `run-work-`+id |
| `idempotency_key` | TEXT NOT NULL，`UNIQUE(session_id,idempotency_key)` | `task:agent-event:<UUID>` |
| `updated_at` | REAL | epoch 秒 |
| `record_json` | TEXT | 见下 |

`agent_runtime_tasks.record_json` 完整键集（`json_tree` 枚举）：
`causationID`、`correlationID`、`createdAt`、`dependencyTaskIDs`(array)、`goal`、`id`、
`idempotencyKey`、`planID`、`runID`、`sessionID`、`sourceTurnID`、`state`、`updatedAt`

`agent_runtime_task_plans`（8 行）

| 列 | 类型/约束 | 语义 |
| --- | --- | --- |
| `id` | TEXT PK | `plan-task-<UUID>` |
| `task_id` | TEXT NOT NULL **UNIQUE** FK→`agent_runtime_tasks(id)` | **计划与任务严格 1:1** |
| `created_at` | REAL NOT NULL | epoch 秒 |
| `record_json` | TEXT NOT NULL | 见下 |

`agent_runtime_task_plans.record_json` 完整键集：
`createdAt`、`decomposerID`、`decomposerVersion`、`id`、`steps[]`、`taskID`
其中 `steps[i]` 键集：`dependencyStepIDs`(array)、`id`、`instructions`、`sequence`(integer)、`state`、`title`

#### (2) 样本语义（原文，未改动）

任务（`agent_runtime_tasks`）：
```json
{"causationID":"76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "correlationID":"8CEAAB57-BE94-470B-9907-DA3E587EDA26",
 "createdAt":"2026-11-11T13:08:00Z",
 "dependencyTaskIDs":[],
 "goal":"Handle transient awakening control",
 "id":"task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "idempotencyKey":"task:agent-event:8CEAAB57-BE94-470B-9907-DA3E587EDA26",
 "planID":"plan-task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "runID":"run-work-task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "sessionID":"B23FE44F-581C-4481-AD54-63DD35B4A290",
 "sourceTurnID":"76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "state":"succeeded","updatedAt":"2026-11-11T13:08:00Z"}
```

计划（`agent_runtime_task_plans`）：
```json
{"createdAt":"2026-11-11T13:08:00Z",
 "decomposerID":"com.bailongma.task-decomposer.deterministic",
 "decomposerVersion":"1.0.0",
 "id":"plan-task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B",
 "steps":[{"dependencyStepIDs":[],
           "id":"step-task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B-1",
           "instructions":"Handle transient awakening control",
           "sequence":1,
           "state":"pending",
           "title":"Complete the requested goal"}],
 "taskID":"task-76E8D91E-02BD-4AE3-BDD1-C88F5C17A16B"}
```

#### (3) 模型形状（可直接照此建模）

```
agent_runtime_sessions (1)
   └─ agent_runtime_turns (N, 事件流: agent_event → tool_activity → tool_activity_call
   │                              → tool_execution_claim → tool_result → speech_reply)
        └─ agent_runtime_tasks (source_turn_id 指向触发 turn; parent_task_id 支撑树但未用)
             ├─ agent_runtime_task_plans (1:1, task_id UNIQUE)
             │     └─ steps[]            ← 计划步骤，依赖用 dependencyStepIDs（未用）
             └─ agent_runtime_scheduled_work (1:1, task_id UNIQUE)
                   └─ agent_runtime_run_attempts (UNIQUE(scheduled_work_id, attempt_number))
                         └─ runs (run_id)
```

ID 命名规律（可用于日志↔DB 互查，**这是最有价值的定位线索之一**）：
`task-<UUID>` / `plan-task-<UUID>` / `work-task-<UUID>` / `run-work-task-<UUID>` /
`attempt-work-task-<UUID>-<n>` / `step-task-<UUID>-<n>`（同一 UUID 贯通全链）。

#### (4) 顺手发现的两个运行时异常（可作调试切入点）

1. **计划步骤状态从不回写**：8/8 条 `agent_runtime_task_plans.record_json.$.steps[0].state` 仍为 `"pending"`，
   而对应 `agent_runtime_tasks.state` 已为 `"succeeded"`。
   → plan 层是**创建时快照 + 永不更新**的投影（或漏了终态回写）。
2. **依赖与父子结构建了但没用**：`dependencyTaskIDs` 8/8 为空数组、`parent_task_id` 8/8 为 NULL、
   `steps[0].dependencyStepIDs` 8/8 为空 —— 表结构支持 DAG，实际全部退化为**单点串行**。
   `scheduled_work.retryPolicy.maximumAttempts=1`、`run_attempts.retryable=0`、`attempt_number` 全为 1
   → 全库**零重试**。

---

### 2.4 问题 d：`persistence_migrations`(20 行) 能否推出 schema 演进顺序？

**结论：能证明「schema 迭代了 20 轮」，但不能用它证明「时间上的演进顺序」——因为 20 条迁移是在同一次初始化里 0.009 秒内批量跑完的。**

证据（`persistence_migrations.namespace` / `version` / `applied_at`）：

- `namespace` 全部为 `agent_runtime`；`version` = 1,2,3,…,20，**连续无缺口**
- `MIN(applied_at)=1794398980.02389`、`MAX(applied_at)=1794398980.03304`
  → `MAX-MIN = 0.00916 秒`，换算北京时间 `2026-11-11 12:09:40`
- 与 `persistence_migrations` 同期：`configurations.updatedAt`=`2026-11-11T13:07:49Z`、
  `information_revisions.observed_at` 最小=`12:09:40`、`agent_runtime_sessions.created_at`=`13:07:49`

**含义**：这是**全新库的首次建库**，迁移器从 v1 顺次跑到 v20 一气呵成。
`applied_at` 只能告诉你「这 20 轮存在」，**不能**告诉你每一轮各改了什么、也没有时间间隔可供倒推版本节奏。

**但「仍在迭代的内部模型」这个判断仍有多条旁证：**

| 证据 | 出处 | 说明 |
| --- | --- | --- |
| 迁移已到 v20，但 `metadata.schema_version` 只有 7 | `metadata` vs `persistence_migrations` | 两套版本号并行，说明迁移是细粒度补丁流，非大版本对齐 |
| `kernel_version=1.1.70` | `metadata` | 与 schema_version=7 独立演进 |
| `agent_runtime_knowledge_library_migrations` | 该表 1 行 `legacy-v1` | **第二条迁移轴**，说明知识库子系统有自己的版本线 |
| `audit_log` 退化为空 VIEW + 吞 insert 的 TRIGGER | `sqlite_master` | 旧表被「留壳下线」，典型的迭代痕迹 |
| 全表采用 `record_json` 整对象列 | 绝大多数业务表 | 用 JSON 换 schema 弹性，正是快速迭代期的选择 |
| 大量表达式索引 `json_extract(...)` | `sqlite_master` 索引定义 | 为不稳定的 JSON 结构**事后补索引**，也是迭代痕迹 |
| 11 张 `agent_runtime_knowledge_*` 表全空 | 行数统计 | 已建表的能力尚未启用 |
| `agent_runtime_feishu_messages` / `_mcp_events` / `_memory_embeddings` 全空 | 行数统计 | 同样是「先建表、后启用」 |

**→ 判定：确系仍在迭代的内部模型；但「按 v1→v20 时间顺序演进」这一点仅由 version 计数支撑，具体每版改动内容未证实。**

---

## 三、可直接用于动态调试定位的线索

### 3.1 「最近一次请求用的 model 名 / provider」查哪张表

**首选 `agent_runtime_turns.content_json`，路径 `$.data.output.modelID` + `$.data.output.providerID`。**

本库只有 1 条命中（其余 turn 的 output 不带 model 字段）：

```sql
SELECT json_extract(content_json,'$.data.output.modelID')    AS model,
       json_extract(content_json,'$.data.output.providerID') AS provider,
       json_extract(content_json,'$.data.batchID')           AS batch,
       datetime(created_at,'unixepoch')                       AS at
FROM agent_runtime_turns
WHERE json_extract(content_json,'$.data.output.modelID') IS NOT NULL
ORDER BY created_at DESC;
```

实测输出：`deepseek-flash` / `custom.e1979986-52e8-4421-8ad6-01820a2d3043` / `awakening-network`。

**次级来源**（当前默认值，非「最近一次」）：`configurations.record_json.$.value`，
配合 `custom_model_routes.record_json.$.profile.{baseURL,models,adapter}`。

**注意**：`modelID` 只出现在「联网搜索」类 tool_result 里，说明 **model 名不是每个 turn 都记**。
若要抓「每次请求」，需靠注入/代理（路线 C 的 C2），DB 只在特定工具结果里留痕。

### 3.2 「端点在哪儿」查哪张表

`custom_model_routes.record_json.$.profile.baseURL` = `https://api.deepseek.com/v1`
（配 `$.protocolKind` = `openai.chat-completions`、`$.profile.prefersStreaming` = `true`、
`$.profile.requestTimeoutSeconds` = `120`）。

**出网白名单**另有一份，在 `capability_delegations.record_json` 的 `$.scope.permissions[*].resourcePatterns[*]`：

```sql
SELECT DISTINCT p.value
FROM capability_delegations d, json_tree(d.record_json) AS p
WHERE p.fullkey LIKE '%.resourcePatterns[%]' ORDER BY p.value;
```

实测只有两个网络宿主被放行：`network.api.deepseek.com.443`、`network.api-docs.deepseek.com.443`。
其余为本地资源：`secret.store://com.japlos.model-connections/<route_id>`、
`model.custom.<route_id>.deepseek-flash`、`web.search.public`、`command.shell`、
`filesystem.root.user-home`、`software.manager.host`、`speech.synthesizer.host` 等。
→ **对 C2 的价值**：如果抓包看到除这两个 DeepSeek 域名之外的出网目标，即为异常，可立即定位。

### 3.3 「密钥取用链路」怎么追

三段可串：
1. `custom_model_routes.record_json.$.profile.credential` = `{reference:"store://…", style:"bearer_authorization"}`
2. `capability_delegations.record_json.$.scope.permissions` 中 `secret.use@1` + `network.connect@1` 的
   `resourcePatterns` 同时包含 `secret.store://com.japlos.model-connections/<route_id>` 与 `network.api.deepseek.com.443`
   （即「读这把密钥」与「发到这个域名」被绑在同一次授权里）
3. `auth_profile_store`（**auth 库**）按 `reference` 取 `secret`

委托的 TTL 仅约 **30 秒**（`capability_delegations.expires_at` − `issued_at`：`13:08:19Z` − `13:07:49Z`），
`parentRequestID` 可用于把一次请求的全部委托串起来。
→ 动态调试时，抓「`delegation.created`」日志 + `parentRequestID`，即可还原某一请求的授权快照。

### 3.4 「一次请求的全链」怎么串（ID 贯通表）

| 想定位 | 用哪张表哪列 | 关联 |
| --- | --- | --- |
| 原始请求 | `cancellations.request_id` | 与日志里 `request=<UUID>` 同值 |
| 该请求的授权 | `capability_delegations.parent_request_id` | = 上面 request_id |
| 该请求触发的任务 | `agent_runtime_tasks.idempotency_key` = `task:agent-event:<correlationID>` | `record_json.$.correlationID` |
| 任务的事件流 | `agent_runtime_turns.task_id` | 按 `sequence` 排序 |
| 任务执行尝试 | `agent_runtime_run_attempts.task_id` | → `run_id` |
| 运行实例 | `runs.id` | `run-work-task-<UUID>` |
| 该轮的语音输出 | `agent_runtime_speech_replies.turn_id` | `UNIQUE` |
| 该轮产生的配置/设备信息 | `information_revisions.correlation_id` | `$.correlationID` |

日志侧的对应关系（`log/run1.log` 实测）：`store.open` → `agent.runtime.registered` →
`kernel.request.started` → `delegation.created`（含 `capabilities`/`delegationID`/`resourceCount`）→
`runtime.request.succeeded`。日志里的 `request=<UUID>` 正是 `cancellations.request_id` / `capability_delegations.parent_request_id`。

### 3.5 「信息总线」怎么查当前设备状态

```sql
SELECT h.information_id, r.observed_at, r.record_json
FROM information_heads h
JOIN information_revisions r ON r.revision_id = h.revision_id
ORDER BY r.observed_at DESC;
```

`information_heads`（22 行）已是「当前状态」视图，不必自己算 max(revision)。
若要看变更历史，查 `information_revisions WHERE information_id = 'system://…' ORDER BY observed_at`。
**注意 `information_revisions.record_json.$.exportClassification` 恒为 `"local_only"`**，
内含 `Hardware Serial Number` 等本机标识，外发前需按 `information_types.sensitiveFields` 处理。

### 3.6 语音侧（若调 TTS/口播链路）

- `speech_profiles`：默认档 `japlos.onboarding.macos`（`is_default=1`、`provider_id=macos.system`、`rate=180`）；
  另有 `system.macos`（`isDefault=false`）。
  唯一性由**部分唯一索引**保证：`CREATE UNIQUE INDEX idx_speech_profiles_default ON speech_profiles(is_default) WHERE is_default = 1`。
- `agent_runtime_speech_replies`：`task_id` PK + `turn_id` UNIQUE、`original_text` / `spoken_text` / `state` / `revision`。
  本库 8 行 **`original_text` 长度全为 0**，`spoken_text` 有内容，`revision` 已到 5–8
  → 说明 `spoken_text` 被反复修订覆写，而 `original_text` 这条管道未被使用。
- 语音识别配置在 `metadata` 的 `speech_recognition_configuration_v1`：
  `{"defaultProvider":"macos.system","resourceID":"volc.seedasr.sauc.duration","revision":1}`
  —— **默认 ASR 是 macOS 本地，但 resourceID 却指向火山（volc）**，两者不一致，作调试重点核查项。

### 3.7 副本时效性警告（**重要**）

本副本的数据**停在 2026-11-11**：

| 数据点 | 最新时间 |
| --- | --- |
| `agent_runtime_turns.created_at` | 2026-11-11 13:08:46 |
| `runs.updated_at` | 2026-11-11 13:08:46 |
| `information_revisions.observed_at` | 2026-11-11 15:37:27 |
| `persistence_migrations.applied_at` | 2026-11-11 12:09:40 |

而活库 `~/Library/Application Support/Japlos/kernel.sqlite3`（933,888 B）拖着 **1,528,552 B 的 `-wal`**，
`-shm` 在勘察当天 12:50 仍在更新 —— 说明**活库当天还有活动**，但**副本 `-wal` 是 0 字节，未包含这些新写入**。

→ 用此副本定位「最近一次」时，务必知道它最多只能追到 11-11；
若需当天活动，必须先对活库做一次**一致的**快照（`VACUUM INTO` 或先 checkpoint），不要直接拷 `.sqlite3` 而漏掉 WAL。

---

## 四、附：本次未能证实 / 明确的边界

| 项 | 状态 | 说明 |
| --- | --- | --- |
| `auth.sqlite` 未加密 | **基本证实** | 字段全为可打印 ASCII 的 `sk-` 串、无 SQLCipher 迹象；未做密码学对抗验证 |
| v1→v20 各版迁移的具体改动 | **未证实** | `persistence_migrations` 只有 `(namespace, version, applied_at)`，无 DDL 文本 |
| 提示词是否曾被运行时写回 | **未证实（倾向于否）** | 反向证据：库内 0 命中 + 盘上无覆盖目录；未见写入路径 |
| `scenes.json` 的运行时判定时机 | **未证实** | 仅确认该文件存在于包内、字段为 `pattern`(正则)/`responsePrompt`/`tools` |
| `parent_task_id` 的实际用途 | **未证实** | 本库 8/8 为 NULL，无法从数据判断它何时会被填 |
| `agent_runtime_task_privacy` / `_situations` 等空表语义 | **未证实** | 仅有 schema，无样本 |

---

*本报告全部结论均标注了来源表与列；未作任何写入、未启动应用、未联网。*
*密钥相关字段已按 `substr(col,1,6)||'…len='||length(col)` 规则脱敏，全文不含明文凭据。*
