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

## 下载规则

升级后先运行数据库迁移。配置好 qBittorrent 和 DeepSeek 后，在「下载规则」选择一个或多个现有 RSS 源，设置来源顺序、标题条件、分集分类和全集分类。两个 qBittorrent 分类需要配置各自的绝对保存目录，且目录互不包含。规则按列表顺序执行，排除条件优先。同组任意一行匹配即命中，正则按忽略大小写模式处理。

可先预览匹配结果。预览可能调用 DeepSeek，结果不写入下载队列，不会向 qBittorrent 添加种子。规则启用后，新建或修改会触发一次全量扫描，后续默认每 15 分钟检查新增文章及待重试候选。手动执行与定时执行使用同一去重记录和队列。启用多条规则之前，可先预览其匹配范围。

本项目每次只向 qBittorrent 提交一个种子，上一次提交结束后至少等待 5 秒。停机重启会保留队列和间隔。提交结果不明确时，系统在 120 秒内每 5 秒按任务标签查询，超时仍未找到种子则转为「待确认」。点击「重新核对」会开启新的核对窗口。权限或限流响应会暂停对应来源，确认站点恢复后可在「待确认」恢复来源。qBittorrent 的手动添加和原生 RSS 下载规则由 qBittorrent 自己调度。

种子元数据就绪后，系统核对季号和文件，然后启动选中的分集。全集完成后，系统只清理本引擎登记、仍在分集分类及原目录、且已被全集覆盖的旧分集任务和文件。归属、目录或选集无法确认时保留旧任务。

标题标注「剧集(合集)」时，即使没写「全 28 集」这类总集数，也按全集处理。

新下载记录优先显示从 RSS 标题确认的中文剧名，缺少可信中文名时显示识别出的标准作品名。分集去重和全集匹配继续使用标准作品名、年份和季号。

### 全集完成通知

可以在「下载规则」启用「定时补查全集完成状态」，按扫描间隔补查。也可在后端设置独立的 `DOWNLOAD_COMPLETION_TOKEN`，让 qBittorrent 在任务完成时调用管理端域名下的 `POST /api/download-rules/completed`。请求使用 Bearer 凭据和 JSON 请求体 `{"hash":"种子 ID"}`。qBittorrent 外部程序参数用 `%K` 传入种子 ID。可将下面的调用保存为 qBittorrent 容器可执行的脚本，再把完成命令设置为 `/path/to/script "%K"`。在脚本运行环境中注入与后端相同的令牌和管理端 URL。 [qBittorrent 外部程序说明](https://github.com/qbittorrent/qBittorrent/wiki/External-programs-How-to)

```sh
#!/bin/sh
set -eu
payload=$(printf '{"hash":"%s"}' "${1:?missing torrent ID}")
curl -fsS --max-time 10 -X POST \
  -H "Authorization: Bearer ${DOWNLOAD_COMPLETION_TOKEN}" \
  -H 'Content-Type: application/json' --data "$payload" \
  "${MEDIA_WORKFLOW_URL%/}/api/download-rules/completed"
```

## 媒体工作流

升级时先运行数据库迁移。在左侧菜单可以查看任务、待识别媒体、命名检查、种子通知、种子清理和媒体库。

- **任务管理**保存执行阶段、逐项处理结果及候选。自动识别仅应用名称和已知年份能确定的唯一有效候选，其余结果进入待确认。预览只搜索候选。媒体库海报由后端代理，手动纠错需先选择候选。
- **媒体库与入库处理**使用现有 Jellyfin 配置。若 qBittorrent 和 Jellyfin 所见目录不同，在「种子通知」配置绝对路径映射。下载完成后，只刷新映射到的媒体库，并识别该种子对应的电影或剧集。默认等待 10 秒后开始查询，仍未出现时任务会再次检查。原有的下载规则全集完成回调继续生效。
- **命名检查**针对已选剧集分类中的单个种子。先预览修改，确认后通过 qBittorrent 改名，保留原目录、片名、年份和发布信息。新增种子通知可自动排队检查，下载规则引擎管理的种子保留原文件名。
- **种子清理**先固定 `missingFiles` 预览，执行前核对哈希、添加时间、目录和状态。默认只移除种子任务。「同时删除下载文件」需要单独开启，修改开关后应重新预览。结果不明的操作会回读状态，重试不重复发送写请求。

要启用新增和完成通知，将 [notify-workflow.sh](scripts/notify-workflow.sh) 放到 qBittorrent 所在主机或容器可执行的目录，注入 `MEDIA_WORKFLOW_URL` 和 `DOWNLOAD_COMPLETION_TOKEN`，再在「种子通知」填写脚本绝对路径并保存对应开关。面板同时显示应用是否接收通知和 qBittorrent 开关是否同步。之前已安装的完成通知仍可用于下载规则，保存「完成通知」后方可同时触发媒体入库流程。

## 生产部署

从后端服务名仍为 `app` 的版本升级时，先在生产目录使用旧配置执行 `docker compose --env-file .env.production -f docker-compose.prod.yml down`，再安装下面的 `compose.yaml`。这样旧容器会释放宿主机端口，MySQL 和 Redis 由各自的部署继续管理。

将 [docker-compose.prod.yml](docker-compose.prod.yml) 保存到生产目录，文件名使用 `compose.yaml`。将 [.env.production.example](.env.production.example) 复制到同一目录并保存为 `.env.production`，填入已有 MySQL 和 Redis 的连接配置。MySQL 库名通过 `MYSQL_DATABASE=z_media_workflow` 注入，Redis 密码中需要转义的字符先做 URL 编码，再填入 `REDIS_URL`。Compose 中的 `image` 字段直接指定前后端镜像标签，固定版本时可在该字段填写镜像摘要。

```sh
chmod 600 .env.production
docker compose pull backend
docker compose run --rm --no-deps backend node dist/persistence/migrate.js
docker compose up -d --wait --wait-timeout 120
curl -fsS http://127.0.0.1:3001/api/health
```

前后端均使用 `restart: always`。每次执行 `docker compose up` 时，Compose 都会按 `pull_policy: always` 拉取镜像。

生产宿主机须预先存在 Docker 外部网络 `wk`。Compose 将 NestJS 和 Next.js 接入该网络，Next.js 镜像通过 `z-media-workflow-backend:3000` 访问后端。宿主机上的 Nginx 可代理到 `127.0.0.1:3001`，同在 `wk` 的 Nginx 容器可代理到 `z-media-workflow-frontend:3001`。NestJS 监听 3000，Next.js 监听 3001，两者各自映射到宿主机的相同端口。进入生产目录后可直接执行 `docker compose stop` 停止服务，或执行 `docker compose down` 移除容器。

生产内网由后端容器直接连接 MySQL 和 Redis，数据库地址须能从 `wk` 网络访问。部署配置使用 `MYSQL_TLS=false` 和 `redis://`。已有 `administrators` 表的部署升级时，先停旧后端，运行迁移将该表重命名为 `users`，再启动新版后端。已有账号和密码哈希沿用原记录。选择回滚镜像前，请核对目标版本所需的表结构。仍读取 `administrators` 的后端要求先恢复旧版账号表结构。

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

启用 `LOGIN_TRUST_PROXY=true` 前，通过宿主机防火墙或内网访问控制限制对 3000 和 3001 端口的直接访问，确保浏览器只能经受信任的 Nginx 访问管理端与 API。启用后按 Nginx 写入的客户端地址限制登录频率。

### GitHub Actions 发布

[镜像工作流](.github/workflows/docker-publish.yml) 仅在 `master` 收到推送时触发。工作流先运行 `pnpm run check`，再构建 Linux amd64 和 arm64 镜像，发布到 `jiuwusan/z-media-workflow`。每次发布更新 `latest` 和 `master`，同时生成 `sha-<完整提交 SHA>`。当 `nest` 合入 `master` 后，NestJS 镜像将替换原 Koa 镜像的 `latest` 和 `master` 标签。Next.js 管理端发布为独立镜像，使用同一仓库的 `frontend-latest`、`frontend-master` 和 `frontend-sha-<完整提交 SHA>` 标签。

在 GitHub 仓库的 Actions Secrets 中配置有 Docker Hub 推送权限的 `DOCKERHUB_TOKEN`。如需指定登录账号，可设置仓库变量 `DOCKERHUB_USERNAME`。生产环境可用提交 SHA 标签或镜像摘要固定版本。
