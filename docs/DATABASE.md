# 数据库实施说明

`frontend/database/001_init.sql` 是可执行 SQLite 逻辑 DDL，19张业务表。实际 ArkData 迁移用本机 SDK 支持的事务与逐条 executeSql，验证外键/部分索引/事务；外键在每个连接事务前启用。迁移失败回滚，不删库。技术迁移编号和数据 revision 用于兼容与一致性，非产品发布标记。

| 表 | 用途 |
|---|---|
| items | 统一事项，内部 kind、状态、截止、估时、优先级、软删除 |
| task_steps / step_dependencies | 步骤与同父依赖边 |
| schedule_blocks | 执行区间、引用、移动权限、状态 |
| semesters / periods | 学期与真实节次 |
| course_rules / course_rule_weeks / course_exceptions | 周期及单次调停课 |
| user_preferences / availability_rules | 结构化偏好与时间窗 |
| reminders | 逻辑提醒及系统实际状态 |
| completion_events | 完成与撤销，部分唯一索引 |
| import_sources / import_drafts | 来源、原图引用和隔离草稿 |
| plan_runs | 排程与差分历史 |
| change_logs / outbox_events / app_metadata | 补偿、可靠事件、迁移与规划 revision |

API camelCase 对 SQL snake_case；时间 ISO 转毫秒；布尔0/1；SessionPolicy 展开。settings_json 保存非时间窗配置，availability_rules 为窗唯一来源；course_rule_weeks 映射 weeks；JSON 在应用层校验。课程实例只展开不存重复 block；固定安排以 IMMUTABLE block 表示。Snapshot 仅投影必要范围及引用闭包。items 与 steps/blocks 为1:N；步骤 N:N 依赖（同父），提醒、完成事件及计划变化关联原 ID。排程状态根据有效块和剩余量派生。

DDL 保证基础引用、枚举、时间顺序及唯一完成；跨行约束（DAG、类型、软删除、保护时间、合法排程、剩余量、课程周期、版本）由业务 Validator 保证。每个正式命令 operation_id 唯一，重试返回已执行结果；事务内 CAS、更新对象 revision 及 change_logs/outbox。撤销写 revoked_at，重新完成生成新事件。软删除优先；硬删除前可靠取消外部提醒，不能级联丢失系统 ID。草稿 draft_json 独立；外部提醒 desired/actual 分离，逻辑键稳定；恢复过期租约并对账，事件消费状态不增加 planning_revision。实际耗时无真实记录不统计。

在 001 基线之上顺序执行 002_planning.sql。启用加密和外键，禁用异常时自动重建。写入使用同一 RdbStore 连接的 beginTransaction / commit / rollBack，事务内写前取得已提交版本，写入后再发布状态。不得通过 querySql 读池判断刚写入的未提交结果。迁移源打包前用 tools/sync_contracts.py 同步。

## 增量迁移和备份

- 002 增加单项执行时间约束、提醒覆盖、重要程度、完成实际用时和提醒已读状态。003 在完成事件中保存固定安排原结束时间，可跨重启及备份恢复提前截断的时段。迁移在同一写连接检查外键，启动后复核 user_version 和 foreign_key_check。
- app_metadata 中的 missed 只记录自上次进度确认后的过期轮次。一次恢复前台发现多个过期块，只对同一事项计一轮。首次可自动补排，再次错过时保留未完成状态，等待核对剩余分钟、编辑或实际完成。不会凭时间推测完成或实际用时。
- 备份使用版本化 JSON，限制为 16 MiB。只包含已确认的日程、学期及偏好、有效完成事件和删除标记。恢复之前进行字段白名单、引用、日期、课程、依赖、完成事件一致性检查。用户明确确认后核对当前版本，取消本应用的旧代理提醒并验证，写入本机原子事务。提交后按当前时间重新生成提醒和排程事件。保留客户端连接，丢弃原始资料、本机头像、草稿和旧撤销日志。失败时保留旧库并重新对账。
- 明确删除已完成事项的历史会清除其完成事件及步骤统计，事项保留归档删除标记。普通归档保留完成记录。清除导入原文和原图只处理本应用私有副本，保留去重指纹。全量删除经过确认后也会移除服务访问配置。

## 不完整日程、草稿和对话

迁移 004 保留既有数据库，增加事项的待补信息。没填完整的日程与正式日程使用同一条事项记录和 ID，补齐后在一次确认中绑定时间块或课次。忽略仅改变提示可见性，已有开始标记仍保留。

`import_drafts` 的 JSON 保存输入、图片路径、通知发布时间、上次识别输入、编辑后的业务草稿、预览时段行、最近一次可撤销版本、分开的对话和未发送内容。打开时按 ID 读取最新有效记录。内容没有变化时不重复写库或重排列表。修改已识别来源另建一份输入，两个草稿共用原图时须等全部引用解除才删除。旧记录没有时段行时使用原有排程差分恢复，可用信息取决于旧版本实际保存的字段。

多个事项一起导入的会话只留在该草稿内。确认后单项、整体规划、长期偏好的会话按独立键留在本机。每份最多 12 轮，本机保留最近 24 个会话并限制序列化长度。对话不进入明文备份。清除已保存对话与清除某份在编草稿中的对话分别处理。
