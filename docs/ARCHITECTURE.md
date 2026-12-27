# 技术架构与实现方案

## 总体架构
采用本地优先的鸿蒙原生客户端 + Python FastAPI 无状态计算服务。正式数据仅存客户端 ArkData RDB/SQLite；后端接收本次所需快照并返回草稿或排程差分，不另建任务数据库。无需 PostgreSQL、Redis 或向量数据库。多模态 LLM 负责语义理解、拆解、估时及偏好解析；确定性算法负责空档、依赖、排程、校验、状态与统计。客户端最终事务提交，首次预览需确认，后续自动重排直接生效。

```
ArkUI pages / components / Navigation
  ↓ ViewModel / reactive AppStore
CommandBus → application services → Domain engines
  ↓ Repository → RDB (official + drafts + outbox)
  ↓ event consumer → replan / reminders / UI projections
  ↔ HTTPS REST ↔ FastAPI → model adapters + CP-SAT + validator
```

## 技术选择及环境原则
- 前端：ArkTS、ArkUI、Stage、Navigation/NavPathStack、状态管理 V2（@ObservedV2/@Trace 或本机 SDK 对应能力）、MVVM/Repository；ArkData RDB、Preferences、Network Kit、系统图片选择/文件服务、提醒、通知、Form Kit、TaskPool/Worker、Hypium。先核对本机真实 SDK、工具链及模拟器支持，不盲目指定未安装的版本或依赖。
- 后端：优先复用本机可用 Python 3.12 兼容环境（若已有其他受支持 Python，先验证依赖兼容性），uv 管理项目隔离依赖；FastAPI、Pydantic、Uvicorn、HTTPX、OR-Tools、NetworkX（可用轻量 DAG 实现）、RapidFuzz、Pillow、zoneinfo、pytest、Hypothesis。锁定已实测依赖，避免全局升级。云端多模态识别优先，鸿蒙端侧 OCR 仅在本机模拟器/目标设备验证后作为可选增强。
- 部署：开发阶段本机 FastAPI，模拟器连接可达宿主机地址；不假定模拟器 localhost 即宿主机。发布/远程访问阶段才配置 Docker、Caddy/Nginx、HTTPS、受限令牌及限流。真实模型供应商、密钥、访问地址均由本机配置提供，不写死，不提交密钥。

## 模块与职责
| 模块 | 实现 |
|---|---|
| ImportEngine | 输入、图片预处理、导入流程及来源 |
| RecognitionEngine | 模型适配、结构化抽取、日期/课程校验、去重 |
| DraftEngine | 独立草稿、结构化 Patch、预览确认、版本校验 |
| TaskEngine | 统一 CRUD、优先级、状态、取消、删除 |
| CourseEngine | 教学周周期展开、节次、单次调停课 |
| DependencyEngine | DAG、拓扑排序、依赖验证 |
| EstimationEngine | PERT、可验证历史 EWMA |
| AvailabilityEngine | 区间并集差集、每日预算 |
| SchedulingEngine | 服务端 CP-SAT、本地合法贪心、统一校验 |
| ReplanningEngine | 业务事件、影响范围、局部重优化及 CAS |
| CompletionEngine | 完成事务、释放、撤销、父步骤进度 |
| ReminderEngine | 期望状态/实际状态、代理提醒适配、对账 |
| StatisticsEngine | 有效完成事件聚合、真实趋势 |
| PreferenceEngine | 结构化约束、自然语言解析及重排 |

基础层 CommandBus/EventBus/Repository/AppStore；业务规则集中在 domain/application，不放入页面。UI 根据稳定 ID 派生 TodayView、TaskView、CalendarView、ProfileView。课程周期与例外动态展开，避免持久化重复实例。时间戳 Unix 毫秒，接口 ISO 8601 带偏移；课程与作息使用 IANA 时区、本地日历，区间左闭右开。详情见 DATABASE、ALGORITHMS、API 和共享规则。

## 数据流与异常恢复
正式命令在单个 RDB 事务更新对象、时间块、完成事件、变更记录、planning_revision、outbox；提交后发布响应式状态并处理提醒/重排。外部系统通知无法参与 DB 原子事务，使用 desired/actual、逻辑键、启动对账及有限重试。单设备 single-flight 合并事件、租约恢复、CAS 拒绝过期结果，防止循环重排。草稿独立保存，确认时重新检查版本及硬约束。撤销是补偿命令，不回滚全库。AI 超时不阻塞普通操作。恢复前台补算过期计划与提醒，不宣称应用被终止后可持续执行 AI。

## 前端具体实现
页面统一使用响应式投影，Navigation 保存各 tab 的滚动、周次和筛选。跨页使用对象 ID/occurrence ID 定位。动态时间线定时刷新必要字段，不每秒重读 DB。课表分钟坐标、扫描线并列列布局；拖动仅临时状态，松手一次命令保存。长列表懒加载、稳定 ID、局部更新；图片预处理及网络异步；共享元素转场和 MotionTokens，动效与业务解耦。系统提醒统一 provider 接口 schedule/cancel/reconcile，先实测 reminderAgentManager 等可用能力；权限受限降级应用内，不将前台模拟提醒冒充后台系统提醒。

## 后端实现
FastAPI 负责 API、错误映射、请求约束；模型适配层支持可替换多模态供应商及明确测试替身，结构化输出经 Pydantic 和业务校验，有限修复。图片方向/尺寸/MIME 校验、临时文件及时清理。CP-SAT 不调用 LLM 决定硬约束，真实占用由程序计算，返回合法差分和未安排原因。同步 HTTP 为首选；不伪造精确流式进度，后续需要时再扩展协议。服务端不直接写客户端数据。安全：最小快照、HTTPS、上传限制、限流、日志脱敏、模型输入不可信、防提示注入、短期访问令牌；正式公网部署前明确认证方式。模型数据保留政策及成本需实测/核实。

## 草稿与排程的代码入口

| 修改目标 | 实现位置 | 需要保留的行为 |
|---|---|---|
| 初次识别 | `backend/campus/ai/draft_import.py`、`partial.py` | 保留原文证据，区分时间点、时段和缺少日期的事项 |
| 多轮修改 | `drafts.py`、`batch.py`、`item_edits.py`、`course_edits.py`、`steps.py` | 以本轮开始时的序号定位对象，校验版本和依赖后返回新草稿 |
| 日期和临时作息 | `draft_time.py`、`draft_windows.py` | 用原通知的日期解析相对时间，只在有明确依据时调整可执行窗口 |
| 草稿操作与预览 | `draft_ops.py`、`draft_projection.py`、客户端 `domain/Draft.ts` | 在快照副本上合并变更，确认时重新检查正式数据 |
| 客户端导入 | `app/ImportFlow.ets`、`data/DraftSession.ts`、`domain/SavedDrafts.ts` | 页面状态与草稿持久化分离，保存期间继续输入也要保留新内容 |
| 客户端识别与规划 | `domain/ImportRequests.ts`、`ImportProgress.ts`、`RawNotice.ts`、`DraftPlanner.ts` | 按操作状态处理取消和回复，旧请求无法覆盖当前草稿 |
| 服务端排程 | `backend/campus/scheduler/problem.py`、`constraints.py`、`solver.py`、`validate.py` | 依次构建问题、建立 CP-SAT 约束、求解并独立校验 |
| 设备排程 | `domain/PlanProblem.ts`、`LocalPlanner.ts`、`PlanValidation.ts`、`Planner.ts` | 离线求解与在线结果使用相同的端侧校验，应用时复核最新时间与版本 |

客户端相对路径以 `frontend/entry/src/main/ets/` 为起点。调用方仍可从 `ai/drafts.py` 和 `domain/Planner.ts` 使用原有入口。跨端时间规则的合成样本见 [behavior-cases.json](../contracts/fixtures/behavior-cases.json)。

## 目录建议
frontend/ 为现有工具链创建的原生工程与本地数据库；backend/ 为 FastAPI 应用（api、schemas、ai/providers、recognition、breakdown、estimation、refinement、scheduler、services、tests）；contracts/ 为规范、样本与生成器；docs/ 为需求、UI、算法、测试；design/ 为原设计图及 tokens；deploy/ 为部署说明。不要覆盖本机已有项目或擅自重装开发环境。
