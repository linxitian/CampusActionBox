# 样本说明

## 跨端行为回归

[behavior-cases.json](behavior-cases.json) 由 [Python 测试](../../backend/tests/test_behavior.py) 和 [客户端测试](../../tests/native/behavior.test.mjs) 共同读取。运行 `tools/dev.sh verify` 会执行两端测试。

- `notice` 同时指定原通知发布时间和稍后的导入时间。每条用例给出原文、当地日期、从午夜算起的分钟数，以及该时刻是否表示截止。
- `lock` 提供一份可直接求解的请求。各用例只改变任务或步骤的截止时间，检查锁定时段应计入多少工作量。结束时间恰好等于截止时间时有效。跨过截止时间时保留整个锁定时段并标记冲突。

## 其他样本

所有数据均为合成示例，不是用户实际课表。plan-request 中重叠的 report-b 表示预览 overlay 中待修复旧块；正式自动重排应先失效因固定安排受影响的块，后端可为剩余量 CREATE。课表实例为快照只读投影，不重复持久化。plan-result 是一个合法结果，不要求优化器固定选择13点。draft-example 仅识别、尚未初次规划。acceptance-cases 是待实际应用验收的规格，不表示已经通过。参考校验器只覆盖示例中的部分硬约束，完整实现仍需全部规则。
