# Z Media Workflow

| 目录 | 用途 |
| --- | --- |
| `backend/` | NestJS + TypeScript API。源码按 `controller`、`service`、`util`、`model` 分层，连接配置在 `database`，路由拦截和公开路由标记在 `middleware` |
| `frontend/` | Next.js App Router + TypeScript + Ant Design |
| `prds/` | 需求资料 |
| `scripts/` | PM2 进程配置和冒烟验证脚本 |

## 本地开发

使用 Node.js 22.22+ 和 `package.json` 指定的 pnpm 版本，先在仓库根目录执行 `pnpm install --frozen-lockfile`。在两个终端分别执行 `pnpm dev:backend` 和 `pnpm dev:frontend`。访问 [http://localhost:3000](http://localhost:3000)。Next.js 将同源 `/api/*` 请求转发到本机 NestJS 的 3001 端口。

执行 `pnpm lint` 检查前端，执行 `pnpm build` 构建两个项目。

登录后通过公共菜单访问首页和各管理页。桌面使用左侧菜单，手机使用抽屉菜单。首页的「服务状态」展示 MariaDB 与 Redis 的就绪检查结果，并支持重新检查。

前端图标默认使用 `@ant-design/icons` 的线框图标，业务专用图标可使用 Iconfont。图标与可见文字表达相同含义时，对辅助技术隐藏图标。纯图标按钮需提供无障碍名称。

如果 Windows 上的 Next.js 构建在写入遥测配置时报告 `EXDEV`，可在当前 PowerShell 执行 `$env:NEXT_TELEMETRY_DISABLED = '1'` 后重新构建。

本地执行 `pnpm --filter z-media-workflow-backend db:migrate` 应用待执行的 TypeORM 迁移。迁移命令默认使用 `z_media_workflow_develop`。
`pnpm --filter z-media-workflow-backend db:revert` 回退最近一项迁移。回退创建用户表的迁移会删除该表及其中的用户记录。

迁移文件采用 `13位毫秒时间戳_说明.ts` 命名，说明中的单词用下划线分隔。TypeORM 迁移类名使用相同的时间戳作为后缀。

空库迁移完成后，打开首页会进入首次运行引导。填写用户名和密码即可创建管理员。新密码须为 8–128 个字符，至少包含一个英文字母和一个数字，符号可选。用户表已有记录后关闭引导，禁用和软删除的记录也计入。

创建管理员后进入登录页。登录会话存于 Redis，浏览器通过 HttpOnly Cookie 保持登录，单次会话有效期为 8 小时。会话 Cookie 使用 SameSite=Strict。`compose.env` 默认设置 `AUTH_COOKIE_SECURE=false`，支持通过 HTTP 和主机 IP 登录。仅通过 HTTPS 访问时可设为 `true`。未设置该变量时，后端在生产模式下启用 Secure 属性。

登录通过 MariaDB 校验账号密码。常规请求的会话鉴权仅查 Redis，用于核对会话、账号状态和版本。首次升级到此会话格式后，已有会话需要重新登录。Redis 会话服务不可用时返回业务码 `1503`。

| 接口 | 用途 |
| --- | --- |
| `POST /api/auth/login` | 提交 JSON 格式的 `username` 和 `password` 登录 |
| `GET /api/auth/me` | 获取当前会话对应的账号 |
| `POST /api/auth/logout` | 注销当前会话，需携带 `X-Media-Workflow-Request: 1` 请求头 |
| `GET /api/users` | 管理员查看用户列表，返回 ID、用户名、角色、禁用和删除标记 |
| `POST /api/users` | 管理员提交 JSON 格式的 `username`、`password` 和 `role`（`admin` 或 `user`）创建账号，需携带 `X-Media-Workflow-Request: 1` 请求头 |
| `PATCH /api/users/:id/status` | 管理员提交 JSON 格式的布尔值 `disabled`，设为 `true` 禁用，设为 `false` 启用，需携带 `X-Media-Workflow-Request: 1` 请求头 |
| `DELETE /api/users/:id` | 管理员软删除账号，需携带 `X-Media-Workflow-Request: 1` 请求头 |

管理员登录后可从首页进入用户管理（`/admin/users`），查看账号状态并创建用户。重复用户名返回业务码 `1409`。

禁用或软删除会使该账号的所有现有会话失效。重新启用后需要登录。管理员禁用或删除自己的账号时，接口返回业务码 `1403`。

账号状态通过用户管理接口更新。禁用或删除时先在 Redis 撤销账号会话，再提交数据库变更。如果数据库变更回滚，已经撤销的会话仍然失效，可用账号重新登录后恢复访问。

## 系统配置

管理员可从首页进入「系统配置」，分别保存外部服务及飞书/钉钉 Webhook 通知配置，并检测访问状态或发送测试消息。DeepSeek 的默认模型从最近一次成功检测返回的模型列表中下拉选择。

管理员可通过 `GET /api/system-config` 读取连接配置，通过 `PUT /api/system-config/:service` 保存指定服务。服务标识为 `jellyfin`、`qbittorrent`、`deepseek`、`feishu` 或 `dingtalk`。写请求提交 JSON 并带上 `X-Media-Workflow-Request: 1`。基础服务请求体包含 `baseUrl`，可选 `apiKey`；DeepSeek 可额外提交 `defaultModel`，传 `null` 清空默认模型。飞书/钉钉支持配置 `webhookUrl`、可选加签 `secret` 与 `clearSecret`，并可通过 `POST /api/system-config/:service/test` 发送测试消息。API Key 或签名密钥留空保留旧值，变更协议、主机或端口时需重新填写或显式清空。页面默认脱敏，点击眼睛时只在页面内切换显示。

通用配置表 `system_configs` 按 `name` 保存 JSON `value`，例如 `integration.jellyfin`。后端通过 `SystemConfigService.get(name)` 读取配置，优先查 Redis，缓存缺失、过期或不可用时查 MariaDB。缓存有效期为 5 分钟，保存后使对应缓存失效。API Key 在 MariaDB 和 Redis 中以明文保存。

管理员可通过 `GET /api/system-config/:service/status` 检测已保存配置。响应的 `data` 包含 `service`、`state` 和 `checkedAt`。未配置时状态为 `unconfigured`，检查时间为空。探测成功为 `available`，Jellyfin 或 qBittorrent 返回 `version`，DeepSeek 返回模型 ID 数组 `models`。探测失败为 `unavailable`，并返回 `reason`。探测只发起固定的只读请求，设有 5 秒超时。

## API 响应格式

由后端生成的 API 响应统一使用 HTTP `200`，调用方通过响应体的 `code` 判断结果。成功时返回 `{"code":200,"message":"成功"}`，有返回内容时再添加 `data`。失败时 `message` 说明原因，例如 `{"code":1401,"message":"请先登录"}`。`1xxx` 对应通用 HTTP 错误语义，`2xxx` 用于需要区分处理的业务错误。

| code | 含义 |
| --- | --- |
| `200` | 成功 |
| `1400` | 请求参数或格式错误 |
| `1401` | 未登录或会话失效，前端统一跳转到登录页 |
| `1403` | 无权执行该操作 |
| `1404` | 接口或资源不存在 |
| `1409` | 操作冲突 |
| `1415` | 请求内容类型不受支持 |
| `1429` | 请求次数过多 |
| `1500` | 服务器内部错误 |
| `1503` | 依赖服务未就绪 |
| `2401` | 账号或密码错误，登录页展示响应消息 |

## 镜像发布与部署

GitHub Actions 在 `master` 更新后构建镜像并运行 Compose 冒烟验证。发布前，在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 中设置 `DOCKERHUB_TOKEN`，值为具有 `jiuwusan/z-media-workflow` 推送权限的 Docker Hub 令牌。工作流通过验证后推送 `latest` 和完整 Git 提交 SHA 两个标签。Docker Hub 仓库的可见性单独在 Docker Hub 设置。

在部署主机准备好 `compose.yml` 和 `compose.env`，并用 `docker network inspect wk` 确认外部 Docker 网络已存在。若镜像仓库为私有，先运行 `docker login --username jiuwusan` 并使用有拉取权限的令牌。部署前确认 `compose.env` 指向目标库。

```sh
docker compose --env-file compose.env up -d
```

前端在容器内监听 `0.0.0.0:3000`。Compose 通过 `3000:3000` 将端口发布到主机的所有网络接口，可使用任意可达的主机 IP 访问。在 `compose.env` 设置 `IMAGE_TAG` 可部署指定提交的镜像，默认为 `latest`。PM2 在一个容器中运行 Next.js 和 NestJS。

容器启动时先执行 TypeORM 迁移，成功后再启动 PM2。迁移失败时，容器输出错误并以非零状态退出。用 `docker compose logs app` 查看失败原因。Compose 的 `restart: always` 策略会重新启动退出的容器。

初始数据库结构由迁移 `1796774420000` 创建。已具有当前表结构的开发库可以执行同一条迁移登记基线，已有业务数据与迁移记录会保留。之后的结构调整使用新增迁移。

每次执行 `docker compose up` 都会从 Docker Hub 拉取所选标签的镜像。

`compose.env` 配置外部 MariaDB 11.4 和 Redis 8，Compose 默认使用 `z_media_workflow_release`。本地后端还会读取 `backend/develop.env`，默认使用 `z_media_workflow_develop`。运行环境需要能访问 `compose.env` 中配置的地址。

通知自动配置识别不到可达地址时，可设置 `RSS_QBIT_CALLBACK_ORIGIN` 为 qBittorrent 能访问的服务地址。Jellyfin、qBittorrent、DeepSeek 及飞书/钉钉 Webhook 的连接参数通过「系统配置」页面设置，RSS 下载设置通过「RSS 下载」页面管理。

会话校验使用单节点 Redis。Redis 从旧快照恢复或故障切换可能回退数据时，在恢复应用流量前为所有应用实例设置同一个从未使用过的 `AUTH_SESSION_NAMESPACE` 并重启，使所有用户重新登录。改用新的命名空间时，旧会话会按 TTL 过期。

| 路径 | 用途 |
| --- | --- |
| `/api/health` | 检查 Next.js 到 NestJS 的请求链路，供容器存活检查使用 |
| `/api/health/ready` | 对 MariaDB 执行 `SELECT 1`，对 Redis 执行 `PING`。任一依赖不可用时业务码为 `1503`，`data` 包含各依赖的状态 |
