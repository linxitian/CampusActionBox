# 核心算法实现规格

## 1. 识别与预览
```
analyze(input, snapshot):
  preprocess images; extract facts/evidence via multimodal structured LLM
  normalize titles, relative dates (reliable referenceAt), course grid/periods/weeks
  validate structure and domain; mark ambiguous fields, never invent dates
  dedup candidates; detect updates/cancellation
  breakdown complex items -> steps + DAG; estimate durations
  overlay proposed changes on snapshot; compute plan with real availability
  return Draft(operations, dependencies, ambiguities, plan)
refine(draft, instruction, snapshot):
  parse allowed scoped operations; CAS draftRevision
  preserve unrelated manual modifications; update affected plan; validate
  return new draft; failure preserves prior draft
confirm(draft, latest):
  check latest revision, target versions, current time, duplicate and constraints
  if material difference: refresh preview and ask confirmation
  else atomic write + change log + outbox; update UI
```
课程截图识别表头、行列、合并单元格、名称、教师、地点、教学周，映射本地实际节次；必要时分区放大识别。不强制端侧 OCR，真实模拟器支持后再接入。去重：SHA-256 及操作 ID 精确检测，标题/时间/课程/内容结构化比对；RapidFuzz + 可选嵌入余弦相似度候选。初始评分 0.45标题+0.30时间+0.15课程+0.10内容；0.90/.65仅候选阈值，缺失不作匹配证据，明确不同课程或时间禁止合并；用户确认预览。

## 2. DAG、估时、优先级
Kahn 拓扑排序 O(V+E)：入度为0进队，移除节点并更新后继；处理数不足表示循环，拒绝缺失/自引用。计划时前置完整安排方可排后继；执行前需真实完成。父任务不与步骤重复排程。AI 三点估时 O<=M<=P，PERT=ceil((O+4M+P)/6)，用户值优先；至少5个真实同类耗时样本后可 EWMA(alpha=.2) 校正实际/估计比例，初始夹在0.5–2，无可靠时间记录不学习。所有参数待数据评估。
优先级 P=round(.35U+.25I+.20R+.10B+.10H)，各0–100。U=100*clip(1-距截止小时/168,0,1)，无截止20，逾期100；R=100*clip(剩余分钟/max(截止前真实空档,1),0,1)，无截止用窗口；B=100*clip(可达未完成后继数/5,0,1)；I,H来自明确重要度/语义偏好，默认50。用户明确优先级覆盖自动值。权重是初始策略而非实测模型。

## 3. 课程周期与空闲区间
```
for week in rule.weeks:
  date = semester.week1Monday + 7*(week-1) + weekday-1
  occurrence_id = rule.id + ':' + date
  cancel -> skip; move -> exact exception interval; otherwise map periods
  if intersects query range: yield occurrence
```
须检查由窗口外调入的例外，稳定 occurrence ID。日期在当地时区展开，跨日按当地午夜切分用于计算，不复制正式对象。歧义/不存在的 DST 时间需明确解析；主要覆盖 Asia/Shanghai、Asia/Taipei。时间区间 [start,end)，合并排序 O(n log n)，差集双指针 O(n+m)。
```
free = subtract(merge(available ∩ [now,horizon)),
                merge(course + fixed + locked + protected + preserved))
```
重叠固定/课程求并集；本次可重排块从 preserved 排除；未知偏好用可修改保守默认；保持不参与重排的有效块，检查每日剩余预算。锁定冲突 BLOCKED 仍保守占用但不计成功工作量。

锁定后若用户提前任务或步骤的截止时间，按两者中较早的截止时间检查整个时段。超出时原位保留，标记为 `BLOCKED`，停止该时段的开始提醒。放宽截止时间时，先核对课表和其他固定占用，再计算剩余工作量，避免为恢复的锁定时段重复排程。

## 4. CP-SAT 调度
默认滚动7日，必要时最多30日；候选开始以5分钟网格为主并保留真实窗口边界，整数分钟时长、显示分钟级。每个工作单元为无步骤任务或未完成步骤。待安排量等于剩余分钟扣除保留的有效计划分钟。已结束时段不参与覆盖量，父任务与步骤不重复计量。未打断的 ACTIVE 时段若满足 `startAt ≤ now < endAt`，从起点到终点的完整计划分钟都参与覆盖量和前置完整度计算。每日预算只扣未来部分和可靠的实际用时。已开始的时段默认保护，若被不可移动安排挤占，保留历史、释放冲突部分并提示核对。
- 每工作单元 i 建会话 j：present、start、duration、end、optional interval；K<=ceil(remaining/minSession)，不可拆 K=1。present 时正时长，未选为0；最短/最长会话、唯一短尾段、顺序破对称；候选必须完全位于合法单窗口、不跨当地午夜。不可拆分全量或0。
- 合并不可移动占用后限制候选窗口；AddNoOverlap 仅可移动会话，不能将相互重叠的原课程/固定放在同一个 NoOverlap 中。相邻学习会话预留 breakMinutes，使用扩展区间或条件先后约束；休息不计工作时长。每日工作量不超过硬上限，扣保留计划及可靠实际量、不重复计。不得超过硬截止，步骤与父截止取早者；逾期保留未安排原因。可拆任务总安排量<=剩余量，full 等价完整安排。
- 依赖 A→B：若 A 未真实完成且 B 有安排，A 必须完整安排（含保留块），最后结束<=B最早开始。A无完整安排，B不得排。移动权限限制仅未完成 FLEXIBLE/PROJECT 的 MOVABLE 未来块；课程、固定、LOCKED、已完成/历史块不生成自动修改。
- 分层优化：1最大化高优先级完整安排；2最小化优先级加权未安排分钟；3最小化变动块数和移动距离；4最小化软偏好偏离、碎片与切换。每阶段仅在证明上一目标最优后固定目标继续；超时返回当前可行解，不称全局最优。也可严格上下界设计权重，防溢出。合理早做、降低截止风险或符合偏好时才移动原计划，不能强行填满。
- 局部预算建议3秒，复杂10秒，受限并发及规模，实测调整。OPTIMAL/FEASIBLE 通过最终校验后可应用；UNKNOWN/INFEASIBLE 不返回可应用操作。保留未安排量及原因。合法贪心回退标 FALLBACK。
- 差分 CREATE/MOVE/REMOVE，稳定 ID，移动/移除带 expectedRevision；移除软失效。最终校验全部占用、依赖、日限、休息、截止、范围、权限、工作量、版本，整批拒绝非法结果。

## 5. 自动重排与离线
```
onCommand:
  tx: mutate, invalidate conflicting movable blocks, revision++, log, outbox
  publish Store
worker:
  coalesce pending events, single-flight, lease recovery
  affected = changed intervals ∩ movable blocks + dependency descendants
  if released free: include unscheduled and high-risk candidates
  if preferences changed: inspect relevant horizon
  try direct -> dependencies/day -> broader horizon, preserve unrelated plans
  get optional bounded model advice for affected automatic-priority units
  CP-SAT on latest snapshot; offline greedy if needed
  transaction: CAS revision & target versions; validate; apply diff
  reconcile reminders; update views; no self-trigger loop
  stale -> discard and bounded fresh retry
```
自动重排先校验最新快照、扣除保留工作量，再向文字模型提供最多 16 个可调整单元的临时序号、剩余分钟、空档容量、依赖数量、截止余量及原时段数等统计。模型给出 0–10 的顺序建议，乘以 10 作为 H，相对中性值最多改变 5 分。7 分及以上在软偏好层增加少量延后成本。用户指定优先级的单元不参与。模型不能生成或决定时间、修改权限、工作量、截止或依赖。模型禁用、忙碌、超时（3.5 秒）或建议不合法时，仍使用原规则求解。规划接口和自动重排共用服务端与客户端结果校验。

离线拓扑 ready 集合按风险、优先级、截止、稳定ID排序，在真实空档按偏好/保留/碎片成本最佳适配，更新预算；依赖完整、所有硬约束同主规划；失败不破坏无冲突旧计划。不是全局最优，网络恢复仅有实质改善时重优化。完成先本地状态、完成事件、释放、提醒/outbox事务；撤销补偿基于现状重排，不覆盖后来的修改。

## 6. 动态课表和统计
分钟坐标 y=(start-viewStart)*scale，h=duration*scale；重叠扫描线按开始/结束/ID排序，结束先释放列，连通组以最大并发分配等宽独立列，过窄聚合。拖动仅视觉临时坐标，松手一次命令；手工输入替代。今日定时刷新必要时间字段，跨零点/恢复前台重新派生。真实完成事件按当地日期聚合；有效父事件计一次，步骤单列，撤销排除；不可把计划时长当实际时长。

## 实施补充

1. 维护器先校验受影响事项的局部解。仍有工作量时，才会进一步尝试扩大可移动集合或将范围从 7 天延长到 30 天。逐工作单元比较未排分钟数，至少一个改善且其他单元无损失时采用。硬截止、锁定和固定安排的校验始终保留。
2. 手动指定时间或锁定前，独立检查完整日历上的所属步骤、区间、剩余用时、单次策略、前后依赖、日限和休息。手动指定日期可超出自动规划的 30 天范围，硬约束仍生效。
3. 初次估时在本地按内部属性、关联课程和归一化标题匹配可靠样本。显式填报的整项和分步用时互斥。只有全部步骤均完成并具备实测值时才合并成整项样本。撤销事件不参与学习。
4. 为了防止持续错过后循环补排，第一次过期可自动重试，第二次过期时先核对进度。变更记录保留每次事实，提醒中心按事项合并。统计及每日额度仅使用有效的真实完成事件和用户填报分钟。

5. PREFERRED 只影响软目标。单个会话完全落入多个偏好时段时取最大权重，每点折算 15 分钟的提前奖励。贪心同时尝试可用窗口与偏好时段的起点，锁定后继限制前置最晚结束。无法满足前置时锁定时段进入 BLOCKED 并继续保留占用，其他任务可独立调整。
6. 离线有效方案以 LOCAL_APPLIED 标记为待联网复核，恢复前台或达到下一复核时间时重新比较。同一范围下不能减少任何工作单元的已安排量。若已安排量相同且允许改动旧计划，才比较偏好匹配和碎片成本。错过两次的任务单独暂停。
7. 单项规划只允许修改指定任务的时段，即使扩展到 30 天也保持同一范围。其他课程和时段仍参与占用计算。草稿记录这次变动和保留的步骤时间，重新打开时保留当时的预览。确认前基于当前日程重新核对。
