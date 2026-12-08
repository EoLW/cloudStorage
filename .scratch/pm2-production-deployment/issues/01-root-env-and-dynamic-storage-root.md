# 01: 单一根目录 `.env`、动态 `STORAGE_ROOT` 与环境 Schema 收敛

**What to build:** 全仓的 Web、API、Worker 与数据库迁移工具统一从仓库根目录读取单个 `.env` 配置文件，不再依赖分散在子应用目录的 `.env`。所有带默认值的可选环境变量在配置校验层允许缺省，`STORAGE_ROOT` 未配置时运行时自动解析为当前项目根目录下的 `storage` 目录，配置自定义路径后自动覆盖默认位置。

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Server、Web、Worker 与数据库迁移工具均统一从仓库根目录加载 `.env`，不配置子目录 `.env` 时可正常启动与执行迁移。
- [ ] `STORAGE_ROOT` 未配置时，本地 **存储连接** 默认读写当前项目根目录下的 `storage` 目录；配置自定义 `STORAGE_ROOT` 后自动切换至指定目录。
- [ ] 可选环境变量缺省时，环境变量类型生成与运行时校验均正常通过，不因可选变量未填写而报错。
- [ ] 自动化测试覆盖单根 `.env` 加载以及 `STORAGE_ROOT` 的动态默认解析与自定义覆盖，全仓类型检查与既有测试通过。
