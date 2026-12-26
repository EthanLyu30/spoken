# 数据库迁移与恢复

从 `backend/` 执行命令。迁移命令与 API 读取相同的 `DATABASE_URL`，默认值为 `sqlite:///./spoken.db`。相对路径取决于工作目录。运行前核对目标数据库、分支和 schema，避免把路径或连接配置错误当成新安装。

```bash
python -m app.migrate upgrade
python -m app.migrate check
uvicorn app.main:app --reload
```

- `upgrade` 获取数据库锁后检查 Alembic 版本，只执行尚未应用的修订。首次运行会创建缺少的表，对已存在的 Spoken 表按基线补齐已知的历史变更，保留原有数据和进度导入标记。结构不兼容或版本未知时停止。
- `check` 只读核对数据库版本与当前代码的迁移头。成功时输出版本号，数据库不可用、缺失版本或版本不匹配时返回非零退出码。导入 `app.main` 不连接数据库。FastAPI 启动时先执行版本检查，通过后才启动后台任务。
- `pytest` 使用临时 SQLite，并在会话开始时执行同一迁移。若设置 `SPOKEN_TEST_POSTGRES_URL`，务必指向专供测试的可丢弃数据库。测试会写入数据并创建和清理隔离 schema。

## 升级已有库

1. 先生成可恢复的备份。SQLite 可使用在线备份接口，或停写并关闭连接后备份。PostgreSQL 可使用隔离分支或恢复到独立测试库。禁止把含用户数据的副本放入仓库或 CI 日志。
2. 在副本上连续运行两次 `upgrade`，再运行 `check`。核对升级前后的用户、练习、词条和进度记录，用旧客户端验证读取、保存与重试。无版本记录的旧库也走同一命令。不要手动标记为最新版本、删除版本表或重建已有库。
3. 通过演练后，使用待部署提交在单独的发布任务中执行 `upgrade` 和 `check`。Web 容器设置 `SPOKEN_MIGRATE_ON_START=0`。验证 `/api/ready` 和 `X-Spoken-Release` 与待发布提交一致，并检查旧客户端读写后，再切换前端。若主机未注入 `RENDER_GIT_COMMIT` 或 `GIT_COMMIT`，响应头为 `unknown`。
4. 本地 Compose 或没有独立发布任务的单容器环境可使用镜像默认命令。它先在独立 Python 进程中执行 `upgrade`，成功后启动 Uvicorn。重启时若已是最新版本，命令只取锁并核对版本。直接启动 Uvicorn 永远不会自动迁移。

## 失败处理

迁移在同一事务内执行建表、历史数据修补和版本写入。SQLite 使用 `BEGIN IMMEDIATE`，PostgreSQL 使用事务级 advisory lock，锁等待上限为 15 秒。在低写入时段安排首次迁移，预留足够的回填时间。

若迁移失败，保留原服务，先核对连接、锁等待与数据库结构。在副本重现并修复原因后重新执行 `upgrade` 与 `check`。连接中断导致提交结果不明确时，先用 `check` 核实版本。基线不支持破坏性降级。若迁移成功但新服务异常，可回退到已验证能读写新结构的服务版本。必须还原数据库时，先停写并保留故障现场和新增写入，再从已验证的备份恢复并核对增量。

## 新增迁移

在 `backend/` 运行 `python -m alembic revision -m "describe change"`，在生成的修订中显式编写与旧服务兼容的升级操作。已发布修订及其依赖的历史数据处理逻辑需要保持兼容。使用 Alembic 提供的连接完成所有写入，禁止自行提交事务。发布时统一运行 `python -m app.migrate upgrade` 以保证先加锁再读取版本。

验证可运行 `python -m pytest tests/test_migrations.py`，分别在 SQLite 和专用 PostgreSQL 测试库上检查空库、旧库、并发升级、事务中断恢复和模型一致性。
