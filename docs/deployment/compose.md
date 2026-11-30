# Compose 部署说明

## 默认模式
默认部署包含 4 个服务：
- `postgres`：保存资产元数据
- `minio`：保存文字、图片和文件内容
- `api`：提供 `REST API`
- `web`：提供 Apple 风格 Web 界面，并同源反向代理 `/api`

默认只暴露 `web` 容器的宿主机端口，`postgres`、`minio`、`api` 仅在 Compose 内部网络访问。

启动命令：
```bash
docker compose up --build
```

API 镜像按 Docker 构建目标生成可执行文件，导出前校验目标架构。已验证 `linux/amd64` 和 `linux/arm64`。

### 已知冷启动阻塞（2026-11-30）

本次验证环境没有缓存 `minio/minio:RELEASE.2025-02-18T16-25-55Z`，拉取时仓库返回 `pull access denied`。在能取得该镜像之前，此环境无法完成默认四服务的首次启动。正式 Compose 保留上述镜像来源。对象存储回归使用独立测试实例，核对的 MinIO 源码提交为 `90f5e1e5f62cbc47be6d0a3ca0634bfd84c2248c`。

## Go 依赖下载镜像
- `api` 镜像构建默认使用两个 Go 模块镜像，并按优先顺序回退：
  - `GO_PROXY_PRIMARY=https://goproxy.cn`
  - `GO_PROXY_SECONDARY=https://proxy.golang.com.cn`
  - 最后回退到 `direct`
- 代理链使用 `|` 连接，遇到 `502`、超时等错误时也会继续尝试下一个镜像
- 校验服务默认使用 `GO_SUMDB=sum.golang.google.cn`
- 如果当前网络环境更适合其他镜像，可在 `.env` 中覆盖这些值后重新执行 `docker compose build api`

## npm registry 回退链
- `web` 镜像构建默认按顺序尝试三个 npm registry：
  - `NPM_REGISTRY_PRIMARY=https://registry.npmmirror.com`
  - `NPM_REGISTRY_SECONDARY=https://mirrors.cloud.tencent.com/npm/`
  - `NPM_REGISTRY_TERTIARY=https://registry.npmjs.org`
- 会按顺序逐个尝试安装前端依赖，前一个镜像超时或失败后再继续回退到下一个
- 如果当前网络环境对某个镜像更友好，可在 `.env` 中把网络最好的镜像放到更靠前的位置，再重新执行 `docker compose build web`

## 切换到本地磁盘存储
1. 在 `.env` 中把 `STORAGE_DRIVER` 改为 `local`
2. 保留 `api` 服务上的 `./data/local-storage:/data/local-storage` 挂载
3. 可继续保留 MinIO 服务，也可以按需要手动停掉

## 对象回收与故障恢复

API 将待回收对象登记在 PostgreSQL 的 `asset_object_cleanup` 表中。创建和编辑使用新的对象键。数据库事务提交后，新内容才可见。删除记录和登记旧对象在同一事务中完成。既有便签可直接从已提交正文读取，既有文件沿用原对象键。

后台任务随 API 启动并持续处理当前驱动的队列。空闲时每 15 秒检查一次，存储删除失败后至少等待 1 分钟重试。切换驱动时，旧驱动的回收项会保留，使用原存储目录或桶的 API 恢复后继续处理。部署此版本时先结束旧版写入实例，再启动新版。

用 `docker compose logs api` 查看 `asset publish failed` 的资产、阶段及原因，或用 `object cleanup deferred` 定位待重试的对象。可按 `driver` 和 `retry_at` 查询回收积压。历史版本从未登记的孤立对象需单独核实归属。

## 局域网访问
- Web：`http://<你的机器局域网IP>:4173`
- API：默认不映射宿主机端口，由 `web` 同源代理 `/api`
- MinIO：默认不映射宿主机端口，仅供内部服务使用

## 上传大小限制
- 后端默认单文件上限为 `MAX_UPLOAD_BYTES=104857600`，也就是 `100 MiB`
- Web 容器 Nginx 默认 `WEB_CLIENT_MAX_BODY_SIZE=110m`，用于给 multipart 请求边界预留空间
- 在 `.env` 设置这两个变量后执行 `docker compose up -d api web`，使容器采用新值。代理请求体上限需为 multipart 边界预留空间。

## 端口冲突处理
- 如果宿主机 `4173` 已被占用，可在 `.env` 中覆盖：
  - `WEB_HOST_PORT`
- 例如改成 `8081`：
```bash
WEB_HOST_PORT=8081
```

## 持久化目录
- `data/postgres`
- `data/minio`
- `data/local-storage`
