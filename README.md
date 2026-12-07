# z-media-workflow

基于 NestJS 和 TypeScript 的媒体工作流项目。当前提供新后端的工程骨架、MySQL 持久层、Redis 连接和健康检查。管理端使用 Next.js 和 Ant Design，当前首页提供后端健康检查入口。

## 项目布局

`backend/` 是 NestJS 后端，`frontend/` 是 Next.js 管理端。两个子项目各有自己的 `package.json`，通过 pnpm workspace 共享根目录的 `pnpm-lock.yaml`。安装依赖、执行检查和管理 Compose 均从仓库根目录运行。

## 本地启动

需要 Node.js 22.13+、pnpm 12.26.0 和 Docker Compose。以下命令适用于 PowerShell。

```powershell
Copy-Item backend/.env.example backend/.env
docker compose --env-file backend/.env up -d --wait
pnpm install --frozen-lockfile --ignore-scripts
pnpm run dev
```

首次使用本地数据库容器时复制示例配置。已有外部 MySQL 和 Redis 时，沿用 `backend/.env` 并跳过 Compose 启动命令。Docker 运行在 WSL 中时，可在 PowerShell 用 `wsl.exe -e docker compose --env-file backend/.env up -d --wait` 启动数据库容器。

应用默认监听 `http://127.0.0.1:3000`。MySQL 8.4 和 Redis 7.4 通过本地 Compose 启动，并使用独立数据卷。环境变量见 [后端环境变量示例](backend/.env.example)。如需修改 Redis 的宿主机端口，请同步修改 `REDIS_PORT` 和 `REDIS_URL`。已有 MySQL 数据卷会保留初始化时的数据库和账号设置。

本地示例通过 `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true` 支持 MySQL 8.4 的初次认证，应用只允许在 `127.0.0.1` 或 `::1` 使用此设置。远程数据库使用 `MYSQL_TLS=true` 校验服务端证书，如需信任私有 CA，请在 Node.js 进程启动时设置 `NODE_EXTRA_CA_CERTS`。

| 接口 | 用途 |
| --- | --- |
| `GET /health/live` | 检查 HTTP 进程是否可响应 |
| `GET /health` | 查询 MySQL 并向 Redis 发出 PING，两者均可用时返回 200，有依赖异常时返回 503 |

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
pnpm run check
```

`pnpm run build` 编译到 `backend/dist/`，`pnpm start` 启动编译产物。`pnpm run check` 执行 ESLint、TypeScript 构建和离线 HTTP 测试。

分层与数据所有权见 [项目架构](docs/architecture.md)，开发及验证约定见 [开发规范](docs/development.md)。

### 启动管理端

后端启动后，在另一个终端从根目录执行 `pnpm run dev:frontend`，访问 `http://127.0.0.1:3001`。前端将同域 `/api/health` 转发为 NestJS 的 `/health`。后端地址默认是 `http://127.0.0.1:3000`，也可在启动前设置 `BACKEND_URL`。

从根目录运行 `pnpm run build:frontend` 构建前端。`pnpm run check` 检查两个子项目。

## 生产部署

将 [docker-compose.prod.yml](docker-compose.prod.yml) 和 [.env.production.example](.env.production.example) 放到生产主机。复制示例为 `.env.production`，填入已有 MySQL 和 Redis 的连接配置，设置 `DOCKER_IMAGE` 为已发布的镜像标签或摘要。MySQL 库名通过 `MYSQL_DATABASE=z_media_workflow` 注入，Redis 密码中需要转义的字符先做 URL 编码，再填入 `REDIS_URL`。

```sh
chmod 600 .env.production
docker compose --env-file .env.production -f docker-compose.prod.yml pull
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --wait --wait-timeout 120
curl -fsS http://127.0.0.1:3001/api/health
```

Compose 启动 NestJS 和独立的 Next.js 容器，数据库地址须能从后端容器访问。服务默认绑定生产宿主机的环回地址。将反向代理指向 `127.0.0.1:3001` 即可访问管理端和同域 `/api`。`APP_BIND_ADDRESS` 控制绑定地址，`APP_PORT` 和 `FRONTEND_PORT` 分别控制后端和前端端口。MySQL 默认验证 TLS 证书及主机名。使用私有 CA 时，通过 Compose 覆盖文件把 CA 只读挂载到应用容器，并设置 `NODE_EXTRA_CA_CERTS` 指向容器内路径。升级或回滚时可分别修改后端的 `DOCKER_IMAGE` 和前端的 `FRONTEND_IMAGE` 后重新部署。

### GitHub Actions 发布

[镜像工作流](.github/workflows/docker-publish.yml) 仅在 `master` 收到推送时触发。工作流先运行 `pnpm run check`，再构建 Linux amd64 和 arm64 镜像，发布到 `jiuwusan/z-media-workflow`。每次发布更新 `latest` 和 `master`，同时生成 `sha-<完整提交 SHA>`。当 `nest` 合入 `master` 后，NestJS 镜像将替换原 Koa 镜像的 `latest` 和 `master` 标签。Next.js 发布为独立镜像，使用同一仓库的 `frontend-latest`、`frontend-master` 和 `frontend-sha-<完整提交 SHA>` 标签。

在 GitHub 仓库的 Actions Secrets 中配置有 Docker Hub 推送权限的 `DOCKERHUB_TOKEN`。如需指定登录账号，可设置仓库变量 `DOCKERHUB_USERNAME`。生产环境可用提交 SHA 标签或镜像摘要固定版本。
