# 项目架构

后端位于 `backend/`，使用 NestJS 11 和 TypeScript，以 `backend/src/main.ts` 为运行入口，`backend/src/app.module.ts` 为模块装配入口。下表路径以 `backend/` 为基准。`frontend/` 使用 Next.js App Router 和 Ant Design。外部 Nginx 将独立二级域名的根路径转发给 Next.js。浏览器通过同域 `/api` 访问 NestJS，业务、认证和数据由后端管理。

| 目录 | 职责 |
| --- | --- |
| `src/controller/` | 声明 HTTP 路由，处理请求参数和响应状态，调用服务 |
| `src/service/` | 执行业务用例和操作编排，通过依赖注入访问持久层 |
| `src/persistence/` | 维护 MySQL、Redis 连接，负责实体和数据访问 |
| `src/config/` | 集中读取并校验应用配置 |
| `src/util/` | 可独立复用的通用工具 |

请求方向为 `controller → service → persistence`。服务接收普通值，HTTP 请求和响应对象由控制器负责。通用工具层避免依赖应用模块和数据库客户端。

## 数据和运行边界

MySQL 是业务持久数据的来源，使用 TypeORM 和 mysql2，关闭自动同步。实体和迁移在 MySQL 配置中登记，表结构通过显式迁移管理。首次运行通过免登录的 `GET /setup/status` 和 `POST /setup` 完成初始化。状态接口只返回是否已初始化。管理员密码使用独立盐值进行 scrypt 哈希，MySQL 主键确保并发请求最多创建一个首任管理员。Redis 用于缓存等可重建状态，缓存策略由各业务用例定义。

健康检查分别查询 MySQL 和 Redis，设置超时，响应只包含依赖状态。应用停机时由 Nest 生命周期关闭连接。

旧业务需求和设计文档供重新设计参考。当前工程没有定义旧 API 或 SQLite 数据的迁移方案。
