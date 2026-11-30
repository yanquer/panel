# 开发文档

## 目录结构
- `apps/api`：Go 后端，按 `app / auth / config / domain / metadata / preview / repository / service / storage / transport` 分层
- `apps/web`：React 前端，按 `app-shell / api / features / shared / theme / tests` 分层
- `docs`：接口、部署、设计文档
- `compose.yaml`：局域网部署入口

## 本地运行
### 后端
```bash
cd apps/api
go run ./cmd/server
```

### 前端
```bash
pnpm install
pnpm --dir apps/web dev
```

前端开发服务器将同源 `/api` 请求转发到 `127.0.0.1:8080`。先启动本机 Go 服务，再打开前端地址。需要单独验证代理时，释放 8080 端口后，在 `apps/web` 下运行 `node --test tests/dev-proxy.mjs`。

## 测试
```bash
cd apps/api && go test ./...
pnpm --dir apps/web test
pnpm --dir apps/web test:e2e
```

对象发布与回收的集成用例复用真实 PostgreSQL，可通过以下命令在独占测试实例上运行。端口仅连接本机回环地址。测试库名为 `panel_review`，测试用户为 `postgres`，密码为 `panel-review-only`。每个用例创建独立 schema 并在结束时删除。

```bash
cd apps/api
go test -race ./internal/repository/postgres -args -panel-test-pg-port=<测试端口>
```

缺省对象驱动使用临时磁盘目录。验证 MinIO 时追加 `-panel-test-minio-port=<测试端口>`，使用独占、可销毁的测试服务，账号为 `review-local`，密码为 `review-local-only`，桶为 `panel-review`。用例覆盖数据库拒绝、写入中断、并发读取与编辑、删除及回收重试。

## 当前工作区形态
- 首页采用顶部操作区 + 双列工作区：顶部是圆形工具按钮和状态信息，下方是共享流与内容画布
- 共享流收敛为单一列表，不再维护卡片 / Finder / 大缩略 / 表格多视图切换
- 管理解锁、主题切换、快捷新建都从顶部右侧工具栏进入，对应弹窗统一由通用弹窗壳承载
- 快捷新建弹窗同时承载便签创建和文件上传，桌面端双列、移动端纵向堆叠
- 文字资产在列表与详情区统一使用复制动作，成功或失败都通过顶部浮层反馈
- 管理态解锁后支持编辑所有共享项标题，并支持编辑便签正文
- 详情区保存采用显式提交，前端测试与端到端测试都需要覆盖保存成功后的列表同步
- 文件上传默认单文件上限为 `100 MiB`，Nginx 代理默认 `WEB_CLIENT_MAX_BODY_SIZE=110m`，两者调整时需要同步验证 413 提示
- 快捷新建上传入口由控制器类封装点击选择和拖拽上传，功能变更必须覆盖真实 file chooser、drop 与上传失败提示

## 环境变量
- `DATABASE_URL`：PostgreSQL 连接串
- `MAX_UPLOAD_BYTES`：后端允许保存的单文件最大字节数，默认 `104857600`
- `GO_PROXY_PRIMARY` / `GO_PROXY_SECONDARY`：Docker 构建 Go 依赖时使用的两个模块镜像源
- `GO_SUMDB`：Docker 构建时使用的 Go 校验服务地址
- `NPM_REGISTRY_PRIMARY` / `NPM_REGISTRY_SECONDARY` / `NPM_REGISTRY_TERTIARY`：Docker 构建前端依赖时按顺序尝试的 npm registry
- `STORAGE_DRIVER`：`minio` 或 `local`
- `STORAGE_BUCKET`：对象存储桶名
- `LOCAL_STORAGE_DIR`：本地磁盘模式目录
- `ADMIN_PASSWORD`：管理态口令
- `AUTH_SECRET`：Cookie 签名密钥
- `MINIO_ENDPOINT` / `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`：MinIO 参数
- `WEB_HOST_PORT`：Compose 对外暴露的前端宿主机端口
- `WEB_CLIENT_MAX_BODY_SIZE`：Web 容器 Nginx 允许代理的请求体大小，默认 `110m`

## 开发约束
- 新增函数尽量控制在 30 行内
- 新增函数和方法加中文注释
- 前端颜色、圆角、间距、动效统一走 `src/theme/tokens.css`
- 文字、图片、文件共用统一资产模型，不再拆分三套接口
- 顶部操作按钮、弹窗壳和快捷新建内容区优先复用，不要把业务动作直接写死在页面容器里
- 功能变更时同步更新 `docs/api/openapi.yaml`、`README.md`、`CHANGELOG.md` 与相关测试
