# Spoken 生产发布与回退

## 首次切换前

本方案把发布放进 [CI 工作流](../.github/workflows/ci.yml)。合并这组配置前先准备好生产环境。仅在本地修改这些文件不会改变已上线的服务。已有部署需要一次平台设置切换，不能只凭仓库配置推断生产已被保护。

1. 在数据库副本上按[迁移说明](../backend/migrations/README.md)演练升级、重复执行和失败恢复。保留可恢复备份，记下上一版 Render 实例提交和 Vercel 部署。新数据库变更必须让上一版应用仍能读写，删除旧列等破坏性操作另行规划。
2. Render 保留 main 为来源分支，关闭服务的 Git 自动部署。仓库的 [Blueprint](../render.yaml) 对受管服务使用 `autoDeployTrigger: "off"`。配置 `SPOKEN_MIGRATE_ON_START=0`，让容器只检查迁移结果。确认现有命令未覆盖 Docker CMD，旧服务若单独设置了根目录、构建过滤或启动命令也要核对。使用 [Render Deploy Hook](https://render.com/docs/deploy-hooks) 的原始私密 URL，工作流会在请求中指定 `ref` 为已检查提交。[Render 的自动部署选项](https://render.com/docs/blueprint-spec#autodeploytrigger)支持关闭推送即部署。
3. 在 Vercel 确认项目的 Root Directory 是 `frontend`，生产环境的 `VITE_API_BASE_URL` 等于后端源地址。按 [Vercel 外部流水线指南](https://vercel.com/docs/git/external-pipelines)，使用 CLI 拉取配置、构建生产产物并发布预构建结果。[Git 配置](https://vercel.com/docs/project-configuration/git-configuration) 在 `frontend/vercel.json` 对 main 关闭自动部署，其他分支的预览配置保持原样。切换前检查项目实际读取的配置路径和其他部署钩子，避免有第二条发布通道。
4. 在 GitHub 的 `production` 环境限制可部署分支为 main，按下表配置。最后再把**仓库变量** `SPOKEN_RELEASE_ENABLED` 设成 `true`。开关在分配 runner 前判断，不能只在 environment 内设置。未打开时 CI 仍运行，production 作业跳过。
5. 首次使用先在独立预发布项目和数据库演练完整流程。确认普通的新提交不会在自动检查结束前上线，再切正式配置。不得在 PR 或普通测试作业中注入生产凭据。

| GitHub 配置 | 内容 |
|---|---|
| Secret `MIGRATION_DATABASE_URL` | 具备 DDL 权限、与 Render 指向同一个库和 schema 的 PostgreSQL 连接。使用支持事务与迁移的连接，确保托管 runner 可达 |
| Variable `MIGRATION_CA_PEM` | 需要专用信任根时提供数据库服务商的公开 CA 证书 PEM，禁止包含私钥。工作流将其安装到 libpq 的默认位置。迁移连接保留 `sslmode=verify-full`，去掉仅在 Render 上存在的 `sslrootcert=/etc/secrets/…` 路径。Render 的连接配置不变 |
| Secret `RENDER_DEPLOY_HOOK` | 目标后端独有的 HTTPS 部署钩子，含密钥 |
| Secret `VERCEL_TOKEN` | 有权构建并发布目标前端的凭据 |
| Variables `VERCEL_ORG_ID`、`VERCEL_PROJECT_ID` | Vercel 团队和项目标识 |
| Variables `SPOKEN_API_ORIGIN`、`SPOKEN_SITE_ORIGIN` | 正式后端和前端的 HTTPS 源地址，不带末尾斜杠、路径或查询参数。使用实际服务域名，避免跳转 |

使用 Blueprint 管理的现有服务要在首次合并前额外关闭 Blueprint 的 [Auto Sync](https://render.com/docs/infrastructure-as-code#disabling-automatic-sync)，避免环境变量随推送先行变化。独立创建的服务只需核对服务本身。首次迁移验证完成后再手动同步核准的配置。若迁移与运行使用不同数据库身份，确认应用身份可以读取 `alembic_version`，并能访问新增表及其序列。

Vercel 凭据只授予目标项目所需的权限。[预构建](https://vercel.com/docs/cli/build)步骤会执行仓库内的构建脚本，因此发布环境只允许受保护的 main 使用。用测试项目验证变量和部署顺序，不把凭据写入仓库。

## 每次发布

- main 的推送和 main 上手动重跑工作流都要先通过后端、PostgreSQL 专项、前端测试与生产构建、入口体积、保活及发布流程检查。PR 只能运行验证。
- 发布串行进行。用 GitHub Actions 的[多任务排队](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency#example-queueing-multiple-pending-runs)保留已通过验证的候选，避免旧任务晚到挤掉新任务。先生成 Vercel 预构建产物，检查入口中的发布标记和后端地址。迁移前、触发后端前以及切换前端前复核 GitHub 当前 main。若 main 已变化，过期任务停止，等待新提交的独立检查。
- [发布脚本](../ops/release/gate.mjs)执行 `python -m app.migrate upgrade` 和 `python -m app.migrate check`。只有 Render 的 `/api/ready` 返回数据库正常、`X-Spoken-Release` 与 CI 的 SHA 相同、旧客户端的生词本读取仍返回数组，才允许发布前端。该兼容性探针使用随机空游客和测试标记，无写入。
- 正式站入口的 `spoken-release` 也必须等于该 SHA。发布后再验收真实业务流程，在运行看板按版本分开看测试批次和未标记流量。页面检查失败可能发生在域名已切换之后，先确认线上状态。

## 停止与回退

- 关掉仓库发布开关可阻止后续作业，已经启动的作业需要单独确认状态。若外部服务已收到请求，停止工作流并不会撤销那次部署。
- 迁移失败时先检查事务、权限、锁和目标库。后端未就绪时保留当前前端。若后端已切换且不兼容，先恢复到上一个与数据库可兼容的后端部署，再检查就绪和旧页面读写。
- 仅前端异常时，将生产域名恢复至先前已验证的 Vercel 部署，保留兼容的后端。必要时回退前后端，先撤回依赖新增接口的前端。
- 不自动降级数据，不通过清库或手动修改版本号绕过检查。含有新写入时先隔离并核对数据，不能直接把旧备份覆盖到现库。旧版若也检查迁移版本，须确认其接受当前版本，否则通过前向修复发布。
