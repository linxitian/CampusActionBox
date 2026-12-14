# 校园行动箱 · 本机验收记录

## 2026-12-15 · 审核复测与修正

本轮从 `b41ec37` 开始，功能代码截至 `8aec244`。复用 DevEco Studio、API 26、原 Mate 90 Pro 模拟器和项目虚拟环境。以下截图来自独立包中的合成事项，取自修正和复测的不同阶段。未在已有三个应用中录入测试资料。模拟器捕获的截图按比例缩至 1100 像素高，未修改画面内容。

### 排程与数据

| 路径 | 核对结果 | 运行记录 |
|---|---|---|
| 正在执行的步骤 | 30 分钟的第一步从 0、1、12 到 29.5 分钟分别重排，覆盖量保持不变，日预算只扣未来部分。硬截止、重叠偏好取最大值和锁定后继的可行与无解情形均通过 | [服务端](../backend/tests/test_scheduler_edges.py) · [本机](../tests/native/planning-edges.test.mjs) |
| 提醒和断网 | 0、3、30、50 个可用名额下只登记最近一批。更早的提醒能补位，保留两天历史。连续离线 9 次、数据库重启、恢复网络后无改善不改动，有改善才应用 | [提醒](../tests/native/reminder-window.test.mjs) · [离线与恢复](../tests/native/maintenance.test.mjs) |
| 导入语义和操作 | 多句日期、跨年及跨午夜、单双周、批内变更、依赖环、保留进度、周期编辑和撤销校验通过。补齐同学期节次时保留无归属的其他课程 | [AI](../backend/tests/test_audit_ai.py) · [课程补全](../backend/tests/test_partial.py) · [编辑](../tests/native/edit-consistency.test.mjs) |
| 单项规划和历史 | 从任务发起只修改该项。已撤销的运行从最近规划中排除。仅改结束时间时显示完整区间，提交、撤销和重新启动后结果一致 | [计划与回读](../tests/native/plan-views.test.mjs) · [草稿](../tests/native/saved-drafts.test.mjs) |

### 模拟器观察

| 路径 | 实际观察 | 证据 |
|---|---|---|
| 作息对话 | 输入“今晚七点到九点休息”，键盘收起。只建议当地 12 月 14 日 19:00–21:00 留空。采用后系统返回和顶部返回都提示未保存，保存重开仍可见 | [建议](evidence/review-20261215/prefNew.jpg) · [离开提醒](evidence/review-20261215/prefBack.jpg) · [重新打开](evidence/review-20261215/prefSaved.jpg) |
| 步骤与详情 | 3 小时报告得到 3 步和 3 个时段。滚动到中段勾选第一步，进度变为 33%，剩下两个时段，标题未跳回顶部 | [拆解](evidence/review-20261215/planIn.jpg) · [勾选前](evidence/review-20261215/partway.jpg) · [勾选后](evidence/review-20261215/completedStep.jpg) |
| 单项重排 | 剩余 1 小时 52 分，显示 1 项参与。输入“明天上午八点到十二点休息”，两步移至 13:30 和 14:36。撤销后同页恢复 10:20 和 13:30 | [单项范围](evidence/review-20261215/planDetail.jpg) · [调整前后](evidence/review-20261215/beforeUndo2.jpg) · [原地撤销](evidence/review-20261215/rolled2.jpg) |
| 暂存与信息待定 | 空问候零事项，可按原文导入。单项草稿用任务名区分，保留完成步骤、对话与未移动时段。仅开始和时间未定可以同时保存。任务页分组并可定位课表 | [草稿栏目](evidence/review-20261215/correctDrafts.jpg) · [问候](evidence/review-20261215/correctGreeting.jpg) · [保留时段](evidence/review-20261215/retainedManual.jpg) · [信息不全](evidence/review-20261215/pendingReview.jpg) · [任务分组](evidence/review-20261215/tasks1.jpg) |
| 学期补全 | 原有 16 周学期只配置了一节，保留原期初日期。恢复先前失败的输入，通过 AI 填入第 1–8 节，确认 3 门课后同步到课表和提醒。已使用节次的修改仍受保护 | [补前](evidence/review-20261215/termRecovered.jpg) · [补后](evidence/review-20261215/reboundNew.jpg) · [编辑入口](evidence/review-20261215/editTermReview.jpg) · [课表](evidence/review-20261215/termGridClean.jpg) · [轴避让](evidence/review-20261215/termAxisClean.jpg) · [教室与提醒](evidence/review-20261215/inboxReview.jpg) |
| 快捷安排 | 键盘弹出时顶部保存可用。选择器将开始时间改动 1 分钟，表单用时从 20 分钟变成 21 分钟 | [键盘](evidence/review-20261215/quickKeys.jpg) · [新增成功](evidence/review-20261215/quickSaved.jpg) · [日期时间](evidence/review-20261215/nativeCombined.jpg) · [更新后](evidence/review-20261215/changedClock.jpg) |
| 拖动与撤销 | 研讨会下边缘从 12:00 调至 11:35，色块和再次打开的表单均同步，撤销恢复。上边缘越界拖动最终保留 20 分钟。在短块上方的空白补充热区仍能打开该项 | [原长度](evidence/review-20261215/newAdjustStart.jpg) · [缩短](evidence/review-20261215/resizeLive.jpg) · [再次打开](evidence/review-20261215/resizeRead.jpg) · [完整差异](evidence/review-20261215/dragRecord.jpg) · [撤销](evidence/review-20261215/dragUndoGrid.jpg) · [短块](evidence/review-20261215/weekFinalPreview.jpg) · [点击](evidence/review-20261215/tapExpanded.jpg) |
| 深色与缩放 | 仅在隔离调试包设置 1.75 倍应用字号。统计、课表、趋势和筛选可读，已完成行左滑不出现取消。2 项完成时峰值数字完整 | [今日](evidence/review-20261215/bigToday.jpg) · [周课表](evidence/review-20261215/bigTime.jpg) · [筛选](evidence/review-20261215/bigHistory.jpg) · [左滑](evidence/review-20261215/swipeDone.jpg) · [峰值](evidence/review-20261215/peak2.jpg) |

### 复核方式和边界

- `tools/dev.sh verify` 退出 0。后端 94 项与端侧 94 项通过，包含 Hypothesis、双端交叉校验、Node SQLite、两组主题各 10 对配色检查。契约、SQL 对照和 SDK TypeScript 严格检查通过。测试客户端仍提示 Starlette 与 httpx 的兼容性变化。
- `backend/.venv/bin/python -B tests/live_ai.py text image preference relative history dialogue partial replan` 在原端口 18733 退出 0。9 组真实模型断言通过。混合文字得到 3 项、8 步、6 条依赖和 OPTIMAL 方案。图文课表、临时偏好、问候、历史通知、连续拆分与合并、补充会议时长以及 ASSISTED 重排通过。每次模型结果可能不同，单轮不能代表准确率。
- `backend/.venv/bin/python -B tests/deployment_smoke.py` 退出 0。独立目录内运行真实回环服务。检查 YAML 服务资源配置、SDK 字号配置和归档完整性。未启动 Docker、Caddy 或外网服务。
- 依据下表中的原始 JSON，可用 `backend/.venv/bin/python -B tests/frames_report.py docs/evidence/review-20261215/{dayFinal,weekFinal}.json` 复核。采样使用本机 QA 窗口探针，隔离包测试完成后已移除临时入口。翻页包含操作停顿。重绘事件间隔不能证明物理屏幕稳定 60 fps。

| 场景 | 回调数 | 时长 | 间隔中位数 | 间隔 P95 | 布局 P95 | 超过 100 ms |
|---|---:|---:|---:|---:|---:|---:|
| [今日上下滚动 4 次](evidence/review-20261215/dayFinal.json) | 812 | 13.15 秒 | 15.458 ms | 15.480 ms | 0.520 ms | 0 |
| [左右翻周 4 次](evidence/review-20261215/weekFinal.json) | 417 | 7.59 秒 | 15.462 ms | 15.466 ms | 0.997 ms | 8 |

原模拟器的 default、qa、checks 已覆盖安装并逐一启动，最后打开 checks。各 59 个打包条目通过 HAP 标识、卡片、SQL 和已配置凭据检查。主包大小为 3,430,186 字节，SHA-256 为 `0941cafa0724c0743f7b616abb9d89cfc1d2882a1f431f4d734e867bb3652a7e`。验收包已移除。未覆盖原有三个客户端的私有配置，未手工清空原库。SDK 仍对异常处理、设备摘要能力和剪贴板权限给出提示，未新增常驻剪贴板读取权限。系统代理真实定时投递、完整读屏流程、真机签名和公网 TLS 尚未实测。

## 2026-12-14 · 草稿恢复、信息补全与分步规划

使用现有 Mate 90 Pro 模拟器，在独立应用中录入合成数据。以下图片来自该次运行。测试完成后移除临时应用，已有主应用和两个调试副本分别增量更新。

| 验收路径 | 实际观察 | 证据 |
|---|---|---|
| 暂存两份同名日程 | 从 AI 导入下方的栏目交替打开。东厅一份保留修改后的地点、提前 15 分钟提醒、两轮对话和未发送文字。北门一份保留次日 10:00–11:00 的时段 | [原栏目](evidence/drafts-inline.jpg) · [东厅](evidence/drafts-east.jpg) · [对话](evidence/drafts-chat.jpg) · [北门](evidence/drafts-north.jpg) |
| 独立确认 | 保存北门一份后，另一份仍显示原预览，明确点更新才重新核对。打开组会补全页后直接退出，草稿数仍为 1 | [待核对](evidence/drafts-refresh.jpg) · [剩余草稿](evidence/drafts-one-left.jpg) |
| 纯文字输入 | 不识别，暂存两份输入，切换时分别恢复还书和整理笔记的原文 | [输入列表](evidence/drafts-text.jpg) · [第一份](evidence/draft-text-first.jpg) · [第二份](evidence/draft-text-second.jpg) |
| 只有任务标题 | 原文直接导入「制作校园社团招新短片」，选择自动规划得到 6 步、12 个时段。整体规划中临时避开 14:00–16:00，预览列出 4 处移动 | [自动拆解](evidence/plan-from-title.jpg) · [规划差异](evidence/plan-avoid.jpg) |
| 修改后重启 | 两小时报告拆成 5 步。仅追问原因未改变规划。将第 2 步拆为两步各 15 分钟，暂存后重启，保留 6 步、6 个时段、3 轮对话，依赖和总时长一致 | [原方案](evidence/plan-original.jpg) · [解释](evidence/plan-explained.jpg) · [暂存](evidence/drafts-steps.jpg) · [重开](evidence/plan-edited.jpg) |
| 列表复用 | 首次导入时发现任务列表错行，修复后插入临期任务并切换筛选，5 项均对应正确详情，报告可展开全部 6 步 | [重排后](evidence/tasks-sorted.jpg) · [详情](evidence/task-saved.jpg) · [步骤](evidence/tasks-expanded.jpg) · [应用内提醒](evidence/reminders-steps.jpg) |
| 缺少学期 | 未配置学期时可确认。输入本周第 15 周、共 18 周和 4 节的规律，得到 9 月 7 日第一周周一。大学物理不同周次教师分别保留，英语同步进入第 15 周课表 | [缺少学期](evidence/missing-term.jpg) · [补充后](evidence/term-supplied.jpg) · [课表](evidence/term-applied.jpg) |
| 只有起点 | 15:30 的组会在周视图以标记显示。另一组用例忽略补全、恢复，再补全到 16:15，日视图显示完整区间 | [开始标记](evidence/start-point.jpg) · [已忽略](evidence/ignored-info.jpg) · [完整时段](evidence/event-filled.jpg) |
| 初始设置 | 干净首次启动提供可跳过引导。保存 4 小时、45 分钟、5 分钟，重新进入时数值与高亮一致 | [引导设置](evidence/setup-choice.jpg) |

### 本轮结果

- `tools/dev.sh verify` 退出 0，契约校验、后端 66 项、客户端 54 项与 SDK 严格类型检查通过。临时服务部署冒烟测试通过。真实模型默认图文测试和 `dialogue partial replan` 均退出 0，重排来源为 ASSISTED。
- default、qa、checks 三份 HAP 各 58 个条目，均通过标识、入口、卡片、SQL 和配置凭据扫描。原模拟器覆盖安装并启动成功。三个应用的数据目录彼此独立。
- 主包为 3,122,711 字节，SHA-256 为 `ed0f1f4ef80c8d6c09c1159cdc0a77083b4b81d2c28ea5d68f21b897c46edd58`。
- 仍有 SDK 异常处理、摘要算法设备能力和剪贴板权限提示，未新增常驻剪贴板权限。旧通知发布时间改为直接读取当前草稿，已通过数据库回读测试和重新编译，未在用户数据上重演。旧版未持久化的内容无法凭空恢复。此轮未验证系统代理推送或真机高刷新率。

## 2026-12-13 · 初次验收存档

记录日期为 2026-12-13，时区 Asia/Shanghai。环境为现有 Apple Silicon Mac、DevEco Studio 26.0.0、HarmonyOS SDK 26.0.0.105 和 Mate 90 Pro 模拟器，系统 7.0.0.107，1280 × 2832，560 dpi。截图来自运行中的应用。业务样本由测试构造，模型请求使用真实服务。不同截图对应不同测试时刻和开发阶段。

## 可直接体验的主包

主应用 `com.linxitian.campusactionbox` 已在该模拟器启动。覆盖安装没有清除主包数据，也没有导入 QA 样本。进入 [今日空态](evidence/main-empty.jpg) 后点击下方 AI 导入即可使用。应用内 [连接检查](evidence/service.jpg) 返回文字、图片和规划可用。主机 FastAPI 监听回环地址 18733，模拟器通过 HDC 反向映射访问。

| 构建产物 | 实测 |
|---|---|
| `frontend/entry/build/default/outputs/default/entry-default-unsigned.hap` | 2,572,168 字节，主包构建、检查、安装并重启成功 |
| SHA-256 | `f1d1c3a79c6a4fac73baeaf16a68d26a1b39ed6d97015fce58d9b4f52594f0ff` |
| 独立 QA 产品 | `com.linxitian.campusactionbox.qa`，使用单独的加密数据库，不与主应用共享测试记录 |
| 包内容复核 | 两个包均检查了应用标识、EntryAbility、CampusForm、原始 SQL 与文件完整性，未发现本地配置的两项凭据 |

## 四页实测

四个主页面共享标题基线、20 vp 内容边距与底栏。课表网格结合七列实际宽度向左右延伸。时间线与统计由本机已提交记录派生。

| 今日 | 任务 | 课表 | 我的 |
|---|---|---|---|
| [![今日](evidence/today.jpg)](evidence/today.jpg) | [![任务](evidence/tasks.jpg)](evidence/tasks.jpg) | [![课表](evidence/week.jpg)](evidence/week.jpg) | [![我的](evidence/profile.jpg)](evidence/profile.jpg) |

## 关键场景

| 场景及关联用例 | 实际操作与观察 | 证据 |
|---|---|---|
| 初次导入、草稿隔离与手改 A01、A06、A11 | 模拟器导入含班会、网络实验报告和鸿蒙课程设计的合成通知，识别 3 项。报告从 90 分钟调整为 120 分钟，步骤从 25、45、20 变为 33、60、27，保留人工标题。取消另一份聚餐预览，任务数保持不变。重启能继续草稿。 | [原预览](evidence/preview-original.jpg) · [调整后](evidence/preview-refined.jpg) |
| 图文和课程 A02、A12 | 合成课程图经系统分享进入 QA 私有目录，Network Kit 提交 multipart。识别高等数学和数据结构、教师、教室与教学周。手改高数为周一第 2 节，AI 把数据结构改成双周，确认后按实际节次展开。另验证班会和课程允许重叠、合并计算占用。 | [图片导入](evidence/shared-image.jpg) · [课表](evidence/week.jpg) |
| 调停课和局部重排 A02、A12 | 对“12 月 14 日的高等数学调至 12 月 15 日 14 点，结束另行通知”保留待补结束时间，人工填写 14:45。预览显示编程任务由 13:30 移至 14:45，确认后周一原课次移除、周二课程和任务相接。另实测第 16 周数据结构从周三横拖至周五。 | [补充课次](evidence/course-edit.jpg) · [差异](evidence/course-diff.jpg) · [确认后周视图](evidence/week.jpg) |
| 完成、依赖和撤销 A03、A05、A07 | 跳过前置步骤时被拒绝。依序完成使目标进度从 33% 到 67% 再到 100%，父任务有效完成一次，后续时段清零。撤销最后一步后恢复到 67% 和一个合法执行时段。 | [依赖拦截](evidence/dependency.jpg) · [完成](evidence/completion.jpg) · [撤销](evidence/undo.jpg) |
| 离线、拖动和提醒 A04、A08、A09 | 后端停止期间，班会移入原任务的 11:00–12:00。TaskPool 把撰写、校对安排在 09:00–10:00 和 10:10–10:37。联网重启后未重复。模拟器验证了长按拖动、边缘调时和提醒跳转。锁定冲突与单块删除另有自动化测试。 | [离线变更](evidence/offline-changes.jpg) · [提醒中心](evidence/reminders.jpg) |
| 偏好与日上限 A10 | 模型解析“每周日早上九点到十点休息，每天最多安排四小时任务”。采用并保存后，校对改至 10:00–10:27。240 分钟减去用户录入的 180 分钟和未来 27 分钟，剩余 33 分钟。 | [建议核对](evidence/preferences.jpg) · [保存后](evidence/preferences-schedule.jpg) |
| 系统卡片 | 由系统卡片管理器临时添加。卡片显示实际下一步，点击进入报告详情。完成第二步后桌面显示校对并提交。测试后已移除该卡片。 | [系统预览](evidence/widget.jpg) · [打开详情](evidence/widget-detail.jpg) |
| 隐私与恢复 | 系统文件选择器完成 26,047 字节合成备份的导出、读取、确认和恢复。预检 8 项、1 学期、0 个父完成事件。异常文件、过期版本、代理取消失败和数据库故障另由自动化覆盖。 | [数据管理](evidence/privacy.jpg) · [替换确认](evidence/restore-review.jpg) |
| 外观和动效 | 修复横滑误开面板及正常动效下数字翻转组件崩溃。实测深浅切换、减少动效、冷启动和再次切换，修复后同进程持续运行。 | [深色今日](evidence/today-dark.jpg) · [深色设置](evidence/settings-dark.jpg) · [浅色设置](evidence/settings-light.jpg) |

## 可复验结果

- `tools/dev.sh verify` 退出 0。后端 pytest 共 40 项通过，含 Hypothesis、求解器、跨语言校验、迁移、模型替身、输入异常和鉴权。Node 的客户端逻辑及 SQLite 共 37 项通过，含 500 条事项及提醒的筛选和关联。SDK TypeScript 严格检查通过。保留 Node SQLite 实验特性提示和 Starlette TestClient 的 HTTPX 弃用提示。
- [契约验证输出](../tests/validation-report.txt) 覆盖 19 张表、13 条 HTTP 路径、45 个组件结构和共享样本。原生 RDB 探针另有记录。
- `backend/.venv/bin/python -B tests/live_ai.py` 最近一轮退出 0。6 次本机 HTTP 请求均返回 200，依次约 11.83、10.44、1.04、0.56、0.47、0.54 秒。含真实模型及求解器总耗时。文本例 3 项、6 步、4 条依赖，求解状态 FEASIBLE。另有图片与文字混合、课程周次修改、偏好、历史通知缺结束时间。模型结果存在波动，不用单次样本宣称准确率。
- `backend/.venv/bin/python -B tests/deployment_smoke.py` 退出 0。独立部署目录、真实 Uvicorn、回环端口、鉴权、能力、排程和校验通过。Compose YAML 和 API 端口范围已检查。
- 构建及安装命令见 [README](../README.md)。QA 帧探针仅在 debug QA 产品显式启用，采集窗口重绘回调。用以下命令复核保留的原始测量值。

```sh
backend/.venv/bin/python -B tests/frames_report.py docs/evidence/todayFrames.json docs/evidence/weekFrames.json
```

| 测量场景 | 回调数 | 跨度 | 间隔中位数 | 间隔 P95 | 布局 P95 |
|---|---:|---:|---:|---:|---:|
| 今日连续上下滚动 4 次 | 490 | 7.58 秒 | 15.49 ms | 15.50 ms | 0.66 ms |
| 课表左右翻周 4 次，含操作停顿 | 245 | 5.54 秒 | 15.49 ms | 30.95 ms | 1.63 ms |

窗口静止或渲染服务独立处理动画时可能没有回调。第二组有 11 个大于 100 ms 的间隔。上述数据只证明本机窗口重绘行为，不代表设备实际显示帧率，不能据此承诺真机稳定 60 fps。

## 未通过或未覆盖

- QA 已授权通知，模拟器代理能力返回可登记数量 0。已验证应用内提醒、跳转、期望状态与失败回退。系统级定时投递、终止进程后投递仍需具备代理能力的设备复核。
- 系统分享通过构造真实 HarmonyOS Want 和合成图片验证。未从用户私人相册选图，未验证第三方相册对所有分享格式的兼容性。未做多设备、系统大字号全路径或上百份人工标注图文的精度评测。
- 当前产物为模拟器调试 HAP。未配置真机发布签名，未上架。本机没有 Docker 运行环境，未实测容器启动、公网域名和证书。服务保持本地监听，未对外部署。
- 详细排查和各阶段限制见 [开发记录](DEVELOPMENT_LOG.md)。
