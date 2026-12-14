# 校园行动箱 CampusActionBox

[English](README.md) | 简体中文

面向大学生的 HarmonyOS 原生应用。把通知文字、截图和课程表整理成可编辑的安排，结合学期、作息和任务依赖安排时间。今日、任务、课表和我的共用本机加密数据库。应用首次启动为空，测试数据只在独立 QA 包或测试库中创建。

## 先体验

1. 在 DevEco Studio 打开 `frontend/`。本机使用既有 SDK API 26 和 Mate 90 Pro 模拟器。主包名为 `com.linxitian.campusactionbox`。
2. 首次使用可以选择学习时长与休息间隔，也可以跳过。课表缺少学期或节次时可先保存，之后在「信息待定」补充，或进入「我的 → 设置与个人偏好 → 学期与节次」。
3. 在「今日 → AI 导入」粘贴通知或选图。旧截图可补充发布时间。试用文字可填「明天 15:00 到 16:00 在明德楼 A302 开班会，周五 17:00 前交计算机网络实验报告。」相对日期按设备当地时间解析。
4. 核对预览，试试「把第二步拆成两步」「刚才后一步再加十分钟」。点「暂存」后从「今日 → AI 导入 → 暂存的草稿」继续。草稿在输入区下方。同名时可用日期、地点和对话轮数区分。只有确认后才写入日程。
5. 只有一句话或一张图时也可直接导入。没有时间的事项可在「信息待定」单选或多选批量补全、忽略、恢复或删除。只知道起点时，课表显示开始标记。要为无截止任务安排时间，可在预览点「自动规划步骤」，或在「时间规划」选中要参与的任务。
6. 在任务详情打开「计划安排」只规划这一项，输入「明天上午休息」或「待排的从9点往后延长即可」可让 AI 按明确指令调整剩余步骤与单日可用时段。全局调整从「我的 → 时间规划」进入。日常作息页会区分单日规则和长期规则，需要采用并保存后生效。
7. 点击课表空白处快捷添加。长按时段拖动，拖动上下边缘修改时长。重叠较多时可点开分组。点空心圆完成，撤销或在完成记录恢复。完成记录支持自行填报实际用时。

## 本机启动

命令均从项目根目录执行。现有开发环境已就绪时跳过依赖准备。脚本沿用当前工具链，无需更改系统 SDK、创建新模拟器或安装全局 Python 包。

- 将 `STUDIO` 设置为已安装 DevEco Studio 的 `Contents` 目录，或使用已有 `DEVECO_SDK_HOME`、`JAVA_HOME` 和工具 PATH。优先沿用本机设置的 `HVIGOR_USER_HOME`、uv 缓存和临时目录。
- 首次在其他检出目录准备环境时，使用已有的 Python 3.12 执行 `uv sync --project backend --locked --python 3.12 --no-python-downloads`。在 `frontend/` 执行 `ohpm install`。本机测试使用 Studio 自带 Node 24。
- 已有 `backend/.env` 时保留该文件。新环境按 `backend/.env.example` 在本机配置兼容接口的模型根地址、密钥、两个模型名和独立的客户端访问令牌。模型地址应包含供应商要求的路径前缀。访问令牌与供应商密钥须不同。不要上传配置文件。未配置模型时，离线业务仍可用。

第一个终端启动服务，默认仅监听宿主机回环地址。

```sh
tools/dev.sh server
```

另一个终端确认已有设备在线，再用实际目标替换参数。运行 install 会增量构建、核验 HAP、覆盖安装对应调试包、配置 HDC 回环转发，写入应用私有目录并重启对应应用。只在信任的本地模拟器上执行。

```sh
hdc list targets -v
tools/dev.sh install 127.0.0.1:5555
```

- `tools/dev.sh build` 仅构建和检查调试包。默认产物在 `frontend/entry/build/default/outputs/default/entry-default-unsigned.hap`。模拟器已验证可装未签名调试包，真机和发布需另行签名。
- 重启模拟器后，若转发已断开，执行 `tools/dev.sh connect 127.0.0.1:5555`。通过 `CAB_PORT` 可统一改用其他本地端口。服务健康检查为 `http://127.0.0.1:18733/api/v1/health`。
- `CAB_PRODUCT=qa tools/dev.sh install 127.0.0.1:5555` 安装独立包 `com.linxitian.campusactionbox.qa`。已有 `com.linxitian.campusactionbox.checks` 的设备可用 `CAB_PRODUCT=checks` 更新对应副本。不同包的日程和草稿相互隔离，继续已有工作时请使用原来的包。
- App 内可在「设置与个人偏好 → AI 服务」填写自有服务的 HTTPS 地址，末尾包含 `/api/v1`，以及客户端令牌。网络服务不会替代本机数据库。
- 数据与隐私支持清理原图、查看完成记录和本机备份。JSON 文件是明文，恢复会在确认后替换本机数据。请妥善保管。

## 验证与开发

```sh
tools/dev.sh verify
backend/.venv/bin/python -B tests/deployment_smoke.py
```

`verify` 覆盖契约、pytest、Hypothesis、Node SQLite 和 SDK TypeScript 严格检查。原生编译、模拟器及模型是独立验证项。运行 `backend/.venv/bin/python -B tests/live_ai.py` 会对当前服务发起真实模型调用并可能产生费用，仅用合成样本。图片样本默认使用 macOS 字体，可指定 `CAB_TEST_FONT`。额外执行 `backend/.venv/bin/python -B tests/live_ai.py relative dialogue partial replan` 可实测单日偏好、问候零事项、分步规划、多轮编辑、提醒和时长分离以及模型辅助重排。可用 `CAB_PORT` 指定同机测试端口。

修改协议或 SQL 后执行以下命令，同步两端 DTO、应用校验目录和原始迁移资源。迁移按编号追加。

```sh
backend/.venv/bin/python -B contracts/generate_schemas.py
backend/.venv/bin/python -B tools/sync_contracts.py
tools/dev.sh verify
```

| 入口 | 内容 |
|---|---|
| [开发记录](docs/DEVELOPMENT_LOG.md) · [验收记录](docs/ACCEPTANCE.md) | 每阶段结果、截图、真实验证范围和限制 |
| [实施顺序](docs/DEVELOPMENT.md) · [需求](docs/PRD.md) · [交互规范](docs/UI_DESIGN.md) | 产品行为与页面布局，设计参考在 `design/` |
| [架构](docs/ARCHITECTURE.md) · [数据库](docs/DATABASE.md) · [算法](docs/ALGORITHMS.md) | 数据模型、命令、排程、提醒与恢复 |
| [接口说明](docs/API.md) · [OpenAPI](contracts/openapi.json) · [业务规则](contracts/business-rules.md) | 共享输入输出与硬约束 |
| [测试计划](docs/TEST_PLAN.md) · [部署](deploy/README.md) | 验收项目、容器文件和远程配置 |

后端是无状态 FastAPI 计算服务。自动重排请求移除事项标题、描述、地点和教师等内容。用户主动发起识别或调整会发送本次输入和所需日程，实际处理范围请见 [接口说明](docs/API.md)。系统通知、桌面卡片和后台能力受设备和应用授权约束。

## 贡献者

欢迎通过 Issue 与 Pull Request 参与改进，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

- [@linxitian](https://github.com/linxitian) — 项目作者与维护者
