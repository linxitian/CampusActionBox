# 计算服务部署

日常开发优先在项目根目录运行 `tools/dev.sh server`。宿主机绑定 127.0.0.1，默认端口 18733。模拟器使用项目的 HDC 反向转发。模型、排程和偏好接口校验独立的客户端 Bearer 令牌。完成、编辑、课表查询和本机贪心排程支持离线。

## 远程单用户部署模板

当前提供 Dockerfile、Compose 和 Caddyfile。只在已授权的主机上执行。需要配置可解析到该主机的域名、可用公网证书和入站 TCP 80/443。已有入口代理的主机应先核查端口及证书管理，避免启动第二套冲突的代理。后端容器 8000 不直接发布到宿主机。镜像按根目录构建，构建上下文通过 `.dockerignore` 限制为源码、锁文件和 OpenAPI。无需外接数据库或 Redis。

1. 只在部署主机创建 `deploy/backend.env`，权限设为 600，按 `backend/.env.example` 填写所需值。也可用 `CAB_ENV_FILE` 指向宿主机的专用配置。禁止把本机调试配置、模型密钥、令牌或签名文件加入镜像。
2. 模型使用 HTTPS 兼容接口，`AI_BASE_URL` 为追加 `/chat/completions` 前的根地址。填写 `AI_TEXT_MODEL` 和确实支持图文理解的 `AI_VISION_MODEL`。上线前核对模型价格、图片支持和数据保留协议。
3. 为单用户生成独立、高熵的短期 `DEV_ACCESS_TOKEN`。配置 `ACCESS_TOKEN_EXPIRES_AT` 为含时区偏移的 ISO 8601 有效期，建议数小时内到期。Compose 强制使用 production 模式。缺少有效期会拒绝业务接口，过期返回 401。轮换时替换服务端环境、重新创建 API 容器，再在客户端更新令牌。当前实现为单服务单令牌，不具备多租户账号和自动续签功能。
4. 服务在认证前按每个直接来源每分钟最多 `max(30, 2 × REQUESTS_PER_MINUTE)` 次限流，反向代理可能共享该额度。认证后默认每分钟 60 个受保护请求，单进程求解并发 2，模型调用并发 3。可用 `REQUESTS_PER_MINUTE`、`SOLVER_CONCURRENCY`、`AI_TIMEOUT_SECONDS` 调整。单次最多五张静态 JPEG、PNG 或 WebP，每张最多 10 MiB，JSON 最多 3 MiB。代理请求体上限 56 MB，API 容器限制为 2 个 CPU、2 GiB 内存和 256 MiB 临时文件，代理为 1 个 CPU、256 MiB 内存和 64 MiB 临时文件。Caddy 为当前域名设置一年 HSTS，按帧转发 NDJSON 进度。关闭访问日志，避免代理、日志采集器和调试器记录 Authorization、草稿或正文。
5. 在部署主机设置 `CAB_DOMAIN` 为实际域名后，从根目录验证配置并启动。不要把插值后的完整配置输出到公开日志。

```sh
docker compose -f deploy/compose.yaml config --quiet
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml ps
curl -fsS "https://$CAB_DOMAIN/api/v1/health"
```

健康检查仅表示 HTTP 服务可用。还需在客户端验证能力接口、真实图文识别、合法排程和异常响应。未授权访问 `/api/v1/capabilities` 应返回 401。更新容器前保留可回退镜像版本。停止这一套服务可执行 `docker compose -f deploy/compose.yaml down`，保留 Caddy 证书卷。

本地 `tests/deployment_smoke.py` 复制部署所需源码及契约，在单独回环端口运行真实 Uvicorn，验证鉴权与求解。它不构建镜像，也不验证公网 DNS、TLS 或供应商保留策略。当前实测状态见 [验收记录](../docs/ACCEPTANCE.md)。
