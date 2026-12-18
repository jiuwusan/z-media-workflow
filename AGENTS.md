# Z Media Workflow 项目协作规范

## 需求、开发与验收

1. **先确认需求。** 修改前定位所属项目，阅读工作区、项目和目标目录的适用规范。梳理功能范围、角色权限、业务规则、异常场景和验收标准，等用户确认后再开发。缺陷先排查并说明复现结果、原因和修复方案，等用户明确确认后再修复。
2. **把需求落到文档。** 已确认的功能需求整理为 `prds/` 下的 HTML 文档。涉及新增或变更界面的需求必须包含「页面设计」章节，用页面示意或原型说明入口、布局、关键交互和主要状态。按内容需要用表格列明角色权限、接口或验收场景。后续确认的规则变更同步到对应需求、接口文档和测试。
3. **拆分交付步骤。** 按依赖拆成可单独验证的步骤，写明每一步的交付内容、验收条件与确认节点。每次只做已确认的步骤，完成后提供实际改动、验证结果、未覆盖项和可用的本地预览地址。用户确认后再进入下一步。
4. **按需求逐项验收。** 功能完成后核对 HTML 文档，说明每项通过、存在差距或尚未验证的依据。用户要求只检查或先讨论方案时，只进行相应的检查或讨论。

## 工程结构与实现

| 目录 | 约定 |
| --- | --- |
| `backend/src/controller/` | NestJS + TypeScript 路由入口、请求格式及参数校验 |
| `backend/src/service/` | 业务规则、数据访问、事务和会话处理 |
| `backend/src/util/`、`backend/src/model/` | 通用工具、实体、数据模型和迁移 |
| `backend/src/database/` | MariaDB、TypeORM 和 Redis 的连接配置及数据源入口 |
| `backend/src/middleware/` | 路由拦截、鉴权 Guard、统一响应和异常处理 |
| `frontend/` | Next.js App Router + TypeScript + Ant Design |
| `prds/`、`scripts/` | HTML 需求文档、项目脚本和冒烟检查 |

- 统一使用 pnpm，版本以根目录 `package.json` 为准。依赖变更同步 `pnpm-lock.yaml`。
- 方法注释至少说明用途。Entity 注释注明实体用途及各字段含义。并发控制、缓存一致性和异常处理应说明关键原因。
- 保持简洁的界面风格。优先使用 Ant Design 组件与官方线框图标，业务专用图标可使用 Iconfont。装饰图标对辅助技术隐藏，纯图标按钮提供无障碍名称。

## API 与会话

- 前端通过同源 `/api` 访问后端。本地 Next.js 使用 `3000`，NestJS 使用 `3001`。用户身份和权限以 NestJS 的校验结果为准。
- 后端生成的 API 响应统一使用 HTTP `200`。响应体为 `{ code, message, data? }`，成功使用 `code: 200` 和 `message: "成功"`。失败使用既定业务码和失败原因，完整码表见 [README.md](README.md)。
- `1401` 专用于未登录或会话失效，由前端统一跳转登录。权限不足用 `1403`，账号或密码错误用 `2401` 并在登录页提示。受保护的写请求遵循现有 `X-Media-Workflow-Request: 1` 校验。
- 保留单管理员 + HttpOnly Cookie 登录方式。唯一管理员凭据维护在 `system_configs` 表的 `auth.admin` 键中（不在 `/api/system-config` 暴露）。登录时查 MariaDB 验证凭据，常规请求的会话鉴权仅查 Redis。

## 数据库与缓存

- MariaDB 11.4 使用 TypeORM + mysql2。每个后端进程共用一个 `DataSource` 和连接池，当前上限为 5。通过 `DatabaseService` 获取仓储或开启事务，事务中的查询使用该事务的仓储。Redis 操作通过 `RedisService` 复用客户端和环境键前缀。
- 表结构变更使用显式迁移，保持 `synchronize: false`。迁移文件使用 `13 位毫秒时间戳_说明.ts`，说明中的单词用下划线分隔，迁移类使用相同时间戳作为后缀。已执行的迁移保留原记录，后续结构变化新增迁移。
- 开发使用 `z_media_workflow_develop`，部署使用 `z_media_workflow_release`。会修改账号或回退迁移的验收使用隔离数据库和 Redis 命名空间。执行迁移前核对目标库。部署容器启动时执行迁移，成功后启动应用。

## 验证、提交与发布

- 按改动范围执行 `pnpm build`、`pnpm lint`、`pnpm --filter z-media-workflow-backend test`。本地服务启动后可用 `node scripts/smoke.mjs http://127.0.0.1:3000` 验证首页和 `/api` 转发。界面改动使用浏览器验收，数据库迁移在隔离库验证升级与回退。
- 在当前分支工作。新建分支或 worktree 需用户明确要求。仅提交本次批准范围的文件，提交摘要使用 `<类型>: <中文摘要>`，例如 `feat: 实现账号状态管理`。提交、推送和发布分别按用户授权执行，仅要求提交时保留本地提交。
- 部署使用 Docker Compose + PM2，在一个容器内运行前后端。沿用外部网络 `wk`、端口映射 `3000:3000`、镜像 `jiuwusan/z-media-workflow` 和 `pull_policy: always`。GitHub Actions 负责构建和发布镜像。用户要求确认发布时，核对该提交对应的工作流和发布结果。
