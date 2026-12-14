# API 契约说明

`contracts/openapi.json` 为规范性接口（OpenAPI 3.1），生成源 generate_schemas.py，独立 JSON Schema 位于 schemas/。无正式任务 CRUD 后端。字段 camelCase，时间 ISO 8601 带偏移，ID 不透明字符串。JSON Schema 校验形状，跨对象约束由 Domain Validator 完成。

前缀 /api/v1 是技术路由，不是产品发布版本；本机地址配置，不使用 example.invalid。同步 HTTP 与异步 UI 状态，首版不要求 SSE。/health 公开，其余受限 Bearer token；开发令牌通过本地配置，生产认证/短期令牌/限流另行实测，不能把服务端固定密钥打进 HAP。

| 接口 | 语义 |
|---|---|
| GET /health | 健康状态 |
| GET /capabilities | 真实已启用能力及限制 |
| POST /ai/import/analyze | 统一识别、拆解、估时、初次排程，返回 Draft |
| POST /ai/recognize/text | 文本识别 |
| POST /ai/recognize/image | 图片识别 |
| POST /ai/recognize/mixed | 混合识别 |
| POST /ai/task/breakdown | 步骤、DAG |
| POST /ai/task/estimate | 三点估时 |
| POST /ai/draft/refine | 自然语言修改草稿 |
| POST /ai/preferences/parse | 结构化偏好预览 |
| POST /schedule/plan | 初次规划 |
| POST /schedule/replan | 自动局部重排 |
| POST /schedule/validate | 辅助合法性校验 |

主导入支持 JSON 文本和 multipart（snapshot 为 JSON 字符串，images最多5张，建议每张10MiB上限）；服务端检查 MIME/解码/尺寸。识别接口可 plan=null；refine 接收当前完整草稿与快照，保护未涉及修改，返回新 draftRevision。Draft.operations 是相对于 baseRevision 的完整草稿差分，UPSERT_* 带对象与 expectedRevision（null 新增），DELETE_OBJECT 带目标和版本；依赖仅替换 dependencyReplaceItemIds 所指父任务完整依赖集。草稿临时 ID 使用无冲突 UUID 或一次性映射。计划在 overlay（正式快照+草稿）上校验，确认仅客户端事务。

PlanRequest.baseRevision 必须等于 snapshot.revision；affectedItemIds 非空为可修改白名单，空为允许范围全部候选。ScheduleOperation 只 CREATE_BLOCK / MOVE_BLOCK / REMOVE_BLOCK，移动带 expectedRevision，移除软失效，创建 AI/MOVABLE/ACTIVE 且新 ID。UNKNOWN/INFEASIBLE 不返回可应用操作；FALLBACK 为合法贪心；未安排列表保留剩余分钟和原因。任何非法操作整批拒绝。客户端应用前重新校验所有约束及版本。模型解释不作为校验依据。

错误 requestId/code/message/retryable/details；429、502、503、504 可有限退避，400、401、409、422 按原因处理；无状态后端不保证跨重启调用去重，客户端本地幂等及单飞。测试替身明确标记，不能宣称真实 AI；提示注入防护、日志脱敏。修改契约生成源后重新生成并跑验证；完整 SDK/HTTP 兼容性需实现后测试。

## 对齐 PRD 的可选字段
Item 与 Step 的 earliestStartAt 和 executionWindows 表达最早允许开始时间及已知可执行区间。非空窗口须完全容纳执行块，同时满足父任务与步骤限制。Item.importance 是重要程度，prioritySource=USER 时 priority 直接覆盖排序分值。reminderMinutes 为 null 或缺省时用全局提前量，-1 禁用。Preferences.bufferMinutes 用于课程和固定安排前后移动，maxSessionMinutes 与 defaultSplittable 用于会话。Snapshot.dailyUsage 只接收可信实际分钟。Draft.temporaryPreferences 仅用于本次方案，notices 用于记录重复等处理结果。ValidateRequest 可带 affectedItemIds。同步生成器见 tools/sync_contracts.py。

## 校正与补充资料

- Draft.autoEstimateItemIds 标明由模型估算的新增事项，客户端首次处理后清空。用户明确提供分钟数的事项不在其中。设备本地按同类可靠完成记录校正，无需将历史记录发送给模型。
- Ambiguity.courseChange 保留待核对的调停课目标、原上课日、调整后起止时间和地点。字段可为空，必须先关联到有效教学周和真实节次。缺失时段不写入课表。
- PlanResult.horizonDays 为可选值。客户端默认校验未来 7 天，实际扩大范围时保存对应的天数，最大 30 天。读取旧方案时继续按原范围核对。
- `tools/sync_contracts.py` 也把 `contracts/backup.v1.json` 的本机结构合入应用端的 SchemaCatalog。备份不通过计算服务传输，不在 HTTP 接口数量中计算。

## 请求范围

自动排程仅发送活动日程和约束，客户端在发出请求前用 ID 替换标题并清空说明、地点、教师、学期名和作息原因。用户主动识别时，计算服务需要本次输入及活动日程来做语义比对、去重和排程。模型收到指定文字、经解码检查的本次选图、日期和学期节次上下文。后续调整使用当前草稿摘要和用户指令。服务不建立用户任务库，不把原图存入服务端的长期目录。第三方模型供应商的数据政策需单独核实。

## 信息补充和对话

- 用户使用的 `/ai/import/analyze`（含 NDJSON）和 `/ai/draft/refine` 接受不完整的新事项。原始识别接口仍可给出待核对字段。缺少结束时间、学期、节次、截止或估时本身不会阻止保存。无法确认对象的取消和调课保持独立核对。
- `pendingTime` 分别记录实际已知的日期、开始和结束分钟、持续时间以及未能锚定的相对日期。只有开始时间的标记不创建 Block。提醒提前量不作为时长。明确提供截止、执行窗口或主动选择自动规划后，适用的任务才进入求解。
- `pendingCourses` 保存教师、教室、星期、节次、周次、单双周和学期关联。草稿 `calendar` 支持实际第一周周一、本周教学周、总周数、具体节次与给定时长及课间的节次规律。未完成的共享信息保存在 `pendingCalendars`。按课表最大周次暂取的周数通过 `inferredWeekCount` 提示。
- `Draft.conversation`、`PreferenceRequest.conversation` 和 `PreferenceResult.conversation` 保存不超过 12 轮，模型仅接收最近 8 轮、每轮问题 900 和答复 480 字以内，当前结构化状态优先。只回答问题时 `replyOnly=true`，客户端只接收对话和递增的草稿版本，保留先前的排程编号和撤销记录。
- `/ai/preferences/parse` 可选传入含偏移量的 `referenceAt`，以当前作息时区计算“一次”规则。缺省使用服务当前时刻。解析结果不会自动覆盖设置。
- `/ai/import/analyze` 默认 JSON。客户端声明接受 `application/x-ndjson` 时按行返回阶段，最后一行是草稿或错误。完整帧定义见 OpenAPI 的 `x-ndjson-frame-schema`。客户端只重试临时的 429、502、503、504，最多两次，已开始的流不重放。
- `wholePlan` 表示用户主动规划。可选 `planItemId` 将本次预览、后续指令和求解范围绑定到所选任务，其他日程作为已有占用。语义编辑可以按当前步骤序号增删、修改、重排、拆分、合并、指定前置。已保存步骤的移除必须携带原始版本，排除父任务会同时移除所属删除请求。模型不直接操作数据库。
- `plan=null` 允许无时间事项直接保存。`planDeferred=true` 表示当前未能拿到可用的求解结果，具备有效业务变更时允许先保存、随后重试。任何已有方案在确认前都必须校验版本和可行性。

## 自动重排

`/schedule/replan` 和主动的 `/schedule/plan` 可调用模型建议顺序。模型只看至多 16 个候选的临时序号、剩余分钟、空档、依赖个数和距离截止的分钟等汇总信息。用户指定优先级的单元不参与。建议分值变化限于 ±5，等待上限 3.5 秒。实际时段由求解器计算并校验。`replanMode` 区分 ASSISTED、RULES 和 DEVICE。主动要求拆解会把相关任务标题、说明、预计用时及截止传给模型，后台维护不会主动拆改步骤。
