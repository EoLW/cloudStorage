# 使用 Node.js 运行生产服务并使用 Bun 管理工具链

生产环境使用 Node.js LTS 运行 Hono 服务端与 Next.js，Bun 负责依赖安装和开发脚本。现有服务端入口基于 `@hono/node-server`，Next.js 的生产构建也更适合走 Node.js；这样做牺牲了统一 Bun 运行时的简单性，但降低生产兼容风险。

## Consequences

- `cli.sh`、`cli.ps1` 和 `bun run setup` 可以依赖 Bun 执行安装与管理命令。
- 生产进程必须由用户提供的服务管理器启动，项目不附带 Docker 或容器编排配置。
