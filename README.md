# z-media-workflow

基于 NestJS 和 TypeScript 的媒体工作流项目。管理端使用 Next.js 和 Ant Design，支持首任管理员初始化、登录，以及 qBittorrent、Jellyfin 和 DeepSeek 的服务配置。MySQL 持久化账号和配置，Redis 管理登录会话。

## 项目布局

`backend/` 是 NestJS 后端，`frontend/` 是 Next.js 管理端。两个子项目各有自己的 `package.json`，通过 pnpm workspace 共享根目录的 `pnpm-lock.yaml`。安装依赖、执行检查和管理 Compose 均从仓库根目录运行。

## 本地启动

需要 Node.js 22.13+、pnpm 12.26.0 和 Docker Compose。以下命令适用于 PowerShell。

```powershell
Copy-Item backend/.env.example backend/.env
docker compose --env-file backend/.env up -d --wait
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run db:migrate
pnpm run dev
```

首次使用本地数据库容器时复制示例配置。已有外部 MySQL 和 Redis 时，沿用 `backend/.env` 并跳过 Compose 启动命令。Docker 运行在 WSL 中时，可在 PowerShell 用 `wsl.exe -e docker compose --env-file backend/.env up -d --wait` 启动数据库容器。

应用默认监听 `http://127.0.0.1:3000`。MySQL 8.4 和 Redis 7.4 通过本地 Compose 启动，并使用独立数据卷。环境变量见 [后端环境变量示例](backend/.env.example)。如需修改 Redis 的宿主机端口，请同步修改 `REDIS_PORT` 和 `REDIS_URL`。已有 MySQL 数据卷会保留初始化时的数据库和账号设置。

本地示例通过 `MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL=true` 支持 MySQL 8.4 的初次认证，应用只允许在 `127.0.0.1` 或 `::1` 使用此设置。在 Windows 开发机上访问 NAS 时，在 ProxyBridge 启用 SOCKS5 规则，使 `node.exe` 发往 NAS 的 TCP 3306 和 6379 流量经代理转发。`backend/.env` 继续填写数据库和 Redis 的目标地址，并设置 `MYSQL_TLS=false`、`REDIS_URL=redis://…`。在 Windows 本机启动后端，以匹配该进程规则。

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

首次访问管理端会打开「创建管理员」。填写用户名、密码和确认密码即可，首次初始化无需登录或一次性密钥。账号保存后会进入首页，初始化接口随后停止接受创建请求。部署到多人可访问的内网时，可在开放访问前先完成账号设置。从根目录运行 `pnpm run build:frontend` 构建前端，运行 `pnpm run check` 检查两个子项目。

从首页打开「配置」，使用已有管理员账号登录。三个服务共用 MariaDB 或 MySQL 的 `system_configs` 表。qBittorrent 和 Jellyfin 可填写服务地址和 API Key，DeepSeek 还可填写模型名称。编辑时将 API Key 留空即可保留原值。升级时先执行数据库迁移，已有 `settings` 表会重命名为 `system_configs`。若浏览器通过 HTTPS 访问反向代理，请设置 `SESSION_COOKIE_SECURE=true`。

在「配置」保存 qBittorrent 地址和 API Key 后，从左侧打开「订阅管理」。页面读取 qBittorrent 的 RSS 订阅和文章，支持添加、手动刷新和删除订阅源。添加时可填写完整的订阅路径，使用反斜杠分隔目录。刷新由 qBittorrent 异步执行，稍后可重新读取文章。删除订阅会保留已下载的文件。qBittorrent API Key 认证需要 qBittorrent 5.2.0 或以上版本。

## 生产部署

将 [docker-compose.prod.yml](docker-compose.prod.yml) 和 [.env.production.example](.env.production.example) 放到生产主机。复制示例为 `.env.production`，填入已有 MySQL 和 Redis 的连接配置，设置 `DOCKER_IMAGE` 为已发布的镜像标签或摘要。MySQL 库名通过 `MYSQL_DATABASE=z_media_workflow` 注入，Redis 密码中需要转义的字符先做 URL 编码，再填入 `REDIS_URL`。

```sh
chmod 600 .env.production
docker compose --env-file .env.production -f docker-compose.prod.yml pull
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm --no-deps app node dist/persistence/migrate.js
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --wait --wait-timeout 120
curl -fsS http://127.0.0.1:3001/api/health
```

Compose 启动 NestJS 和独立的 Next.js 容器，数据库地址须能从后端容器访问。服务默认绑定生产宿主机的环回地址。将反向代理指向 `127.0.0.1:3001` 即可访问管理端和同域 `/api`。`APP_BIND_ADDRESS` 控制绑定地址，`APP_PORT` 和 `FRONTEND_PORT` 分别控制后端和前端端口。生产内网由后端容器直接连接 MySQL 和 Redis，部署配置使用 `MYSQL_TLS=false` 和 `redis://`，数据库连接不启用 TLS。已有 `administrators` 表的部署升级时，先停旧后端，运行迁移将该表重命名为 `users`，再启动新版后端。已有账号和密码哈希沿用原记录。选择回滚镜像前，请核对目标版本所需的表结构。仍读取 `administrators` 的后端要求先恢复旧版账号表结构。

### 通过外部 Nginx 部署到独立二级域名

将二级域名解析到 Nginx 所在主机，在该域名的 `server` 块中把根路径转发给 Next.js。以下以同机部署和 `media.example.com` 为例，已有 HTTPS 站点时，将 `location /` 加入对应的 HTTPS `server` 块。

```nginx
server {
    listen 80;
    server_name media.example.com;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

使用域名根路径访问管理端，首次运行进入 `/setup`。浏览器的 `/api/` 请求先到 Next.js，再由它转发给 NestJS。域名由 Nginx 决定，前端镜像可直接复用。

若用户只能经上述 Nginx 访问管理端和 API，可以设置 `LOGIN_TRUST_PROXY=true`，按 Nginx 写入的客户端地址限制登录频率。默认使用直接连接到后端的地址。

### GitHub Actions 发布

[镜像工作流](.github/workflows/docker-publish.yml) 仅在 `master` 收到推送时触发。工作流先运行 `pnpm run check`，再构建 Linux amd64 和 arm64 镜像，发布到 `jiuwusan/z-media-workflow`。每次发布更新 `latest` 和 `master`，同时生成 `sha-<完整提交 SHA>`。当 `nest` 合入 `master` 后，NestJS 镜像将替换原 Koa 镜像的 `latest` 和 `master` 标签。Next.js 管理端发布为独立镜像，使用同一仓库的 `frontend-latest`、`frontend-master` 和 `frontend-sha-<完整提交 SHA>` 标签。

在 GitHub 仓库的 Actions Secrets 中配置有 Docker Hub 推送权限的 `DOCKERHUB_TOKEN`。如需指定登录账号，可设置仓库变量 `DOCKERHUB_USERNAME`。生产环境可用提交 SHA 标签或镜像摘要固定版本。
