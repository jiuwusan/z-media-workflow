# 项目架构

后端位于 `backend/`，使用 NestJS 11 和 TypeScript，以 `backend/src/main.ts` 为运行入口，`backend/src/app.module.ts` 为模块装配入口。下表路径以 `backend/` 为基准。`frontend/` 使用 Next.js App Router 和 Ant Design。外部 Nginx 将独立二级域名的根路径转发给 Next.js。浏览器通过同域 `/api` 访问 NestJS，业务、认证和数据由后端管理。

生产 Compose 将前后端加入已存在的外部 Docker 网络 `wk`，通过固定的容器名称提供访问地址。Next.js 通过 `z-media-workflow-backend:3000` 访问 NestJS。同网络的 Nginx 可通过 `z-media-workflow-frontend:3001` 访问 Next.js。

| 目录 | 职责 |
| --- | --- |
| `src/controller/` | 声明 HTTP 路由，处理请求参数和响应状态，调用服务 |
| `src/service/` | 执行业务用例和操作编排，通过依赖注入访问持久层 |
| `src/persistence/` | 维护 MySQL、Redis 连接，负责实体和数据访问 |
| `src/config/` | 集中读取并校验应用配置 |
| `src/util/` | 可独立复用的通用工具 |

请求方向为 `controller → service → persistence`。服务接收普通值，HTTP 请求和响应对象由控制器负责。通用工具层避免依赖应用模块和数据库客户端。

## 数据和运行边界

MySQL 是业务持久数据的来源，使用 TypeORM 和 mysql2，关闭自动同步。实体和迁移在 MySQL 配置中登记，表结构通过显式迁移管理。首次运行通过免登录的 `GET /setup/status` 和 `POST /setup` 完成初始化。状态接口只返回是否已初始化。账号存储在 `users` 表，管理员密码使用独立盐值进行 scrypt 哈希，MySQL 主键确保并发请求最多创建一个首任管理员。登录复用该账号，Redis 保存带有效期的会话和登录频率计数。

应用配置统一持久化到 `system_configs` 表。`name` 是主键，`value` 存放 JSON，`created_at` 记录首次写入时间，`updated_at` 记录更新时间，`deleted` 为软删除标记，默认值为 `0`。新增创建时间字段时，已有记录使用原有的 `updated_at` 回填。配置模块目前使用 `qbittorrent`、`jellyfin`、`deepseek` 三个名称。读写接口校验管理员会话，响应仅返回密钥保存状态。读取跳过已删除记录。更新有效配置时合并提交的字段，重新保存已删除的配置时以本次提交的字段重建。

健康检查分别查询 MySQL 和 Redis，设置超时，响应只包含依赖状态。应用停机时由 Nest 生命周期关闭连接。

订阅管理复用 `system_configs` 中的 qBittorrent 地址和 API Key。订阅源及文章由 qBittorrent 持有。管理员通过 `GET /subscriptions` 浏览列表、`POST /subscriptions` 添加、`POST /subscriptions/refresh` 请求刷新、`DELETE /subscriptions` 删除单个订阅源。浏览器经 Next.js 的同域 `/api` 使用这些接口。列表只返回订阅名称、路径和供浏览的文章字段，订阅 URL 和 API Key 留在服务端。

下载规则复用现有订阅源、qBittorrent 分类和 DeepSeek 配置。MariaDB 的 `download_rule_state` 持久化有序规则、扫描请求与记录、分集占位、识别缓存、队列及来源暂停状态。行锁保护状态写入，独立的数据库会话锁分别协调跨进程扫描和派发。派发以数据库时钟记录全局冷却时间，每次添加请求只包含一个种子，结束后至少间隔 5 秒。未知的提交或清理结果通过原 qBittorrent 实例回查。

下载规则接口位于 `/download-rules`，管理操作校验管理员会话。`POST /download-rules/completed` 使用独立的 `DOWNLOAD_COMPLETION_TOKEN`，只接收完成种子 ID。清理逐条核对已经完成的全集和本引擎持有的旧分集任务，以持久化意图记录每次删除。

媒体工作流管理接口统一位于 `/workflow`。MariaDB 的 `workflow_tasks` 持久化任务队列、候选、子任务结果及外部写入意图，`workflow_media_progress` 按 Jellyfin 实例和媒体 ID 保存自动识别的确认进度。工作流会话锁协调多进程消费者，未核验的写入意图对同一实例和资源保留唯一占位。规则引擎和媒体工作流共用 qBittorrent 派发互斥锁，避免自动选集与改名或清理同时执行。

「种子通知」将目录映射、刷新等待、命名分类、删除文件开关和通知激活状态保存在 `system_configs` 的 `workflow` 项下。新增回调使用 `POST /workflow/events/added`，完成回调沿用 `POST /download-rules/completed`，两者复用独立回调凭据。完成任务固定接收通知时的 qBittorrent 与 Jellyfin 实例，核对已完成视频的实际映射路径后，只刷新和识别匹配的媒体。海报由认证接口从 Jellyfin 流式代理。

旧业务需求和设计文档供重新设计参考。当前工程没有定义旧 API 或 SQLite 数据的迁移方案。
