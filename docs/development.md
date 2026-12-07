# 开发规范

## 工具与检查

使用 Node.js 22.13+ 和 pnpm 12.26.0。pnpm 版本由 `package.json` 的 `packageManager` 固定，后端和前端各自声明依赖，并共享根目录 `pnpm-lock.yaml`。在仓库根目录执行以下命令。

| 命令 | 用途 |
| --- | --- |
| `pnpm install --frozen-lockfile --ignore-scripts` | 安装锁定的依赖 |
| `pnpm run dev` | 监听 TypeScript 文件并重新启动 |
| `pnpm run build` | 运行 Nest 构建和 TypeScript 类型检查 |
| `pnpm run db:migrate` | 对后端当前环境配置的数据库执行已编译迁移 |
| `pnpm test` | 先构建，再用 Node 测试运行器执行离线测试 |
| `pnpm run dev:frontend` | 在环回地址的 3001 端口启动 Next.js |
| `pnpm run build:frontend` | 构建和检查 Next.js 类型 |
| `pnpm run check` | 执行后端检查、前端 ESLint 和生产构建 |

自动测试使用虚构配置、环回地址和注入替身。开发调试和联调使用 `backend/.env` 中已配置的 MariaDB 和 Redis，不启动额外的隔离数据库或缓存。验证时记录实际命令、结果和环境限制。

## 代码与数据

按 [项目架构](architecture.md) 组织控制器、服务、持久层和通用工具。使用 UTF-8，文件末尾保留换行。通过 Nest 模块和依赖注入组织资源所有权，在停机时释放连接。业务失败路径需有可观测结果，HTTP 响应和日志只输出脱敏信息。

后端本地配置从 `backend/.env` 或进程环境变量加载，应用层统一读取经过校验的配置。真实凭据只通过运行环境注入。持久化数据由 MySQL 管理，结构变更随代码维护迁移并在独立部署步骤执行。

Nest CLI 和 TypeORM 的 glob 间接依赖由根包统一锁到已修复版本。升级前运行 `pnpm audit`，升级后重跑构建和测试。

工作区默认沿用当前分支。提交、推送、发布需用户授权。
