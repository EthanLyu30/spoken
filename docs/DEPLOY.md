# 部署指南 · Deploy

Spoken 已容器化（`backend/Dockerfile`、`frontend/Dockerfile` + `nginx.conf`、`docker-compose.yml`），下面给三种部署方式。

> ⚠️ **安全与成本**：公网后端会消耗你的付费 **DeepSeek / 讯飞** 额度。建议：用带额度上限的专用 Key；演示结束后下线或加访问口令 / 限流；**绝不要把密钥提交进仓库**（`.env` 已被 gitignore）。

---

## 方式 A · 单机 Docker Compose（最简单）

适合自己的服务器 / 本机一键起全栈。

```bash
cp backend/.env.example backend/.env     # 填入 DEEPSEEK_API_KEY、XF_*
docker compose up -d --build
```

- 前端 http://localhost:5173 （nginx 托管 + 把 `/api` 反代到后端，**同源**，无需配 CORS / API 地址）
- 后端 http://localhost:8000/docs

放到公网：把 5173 端口对外（或加一层反代 + HTTPS，如 Caddy / Nginx）。

---

## 方式 B · 云端托管（前后端分离，推荐给评委试用）

已有生产站先按[发布与回退流程](RELEASE.md)切换。直接推送到 main 的自动发布已在仓库配置中关闭。启用受检发布需要预先配置 GitHub 的生产环境变量和凭据，已有 Render 服务还需要在控制台确认自动部署已关闭。部署检查和发布必须使用同一提交。

### 后端 → Render（Docker，免费档）
生产 Blueprint 需要已经完成迁移的 PostgreSQL 数据库。首次创建服务时，先在独立环境用目标连接执行 `python -m app.migrate upgrade` 和 `python -m app.migrate check`，然后创建服务并取得部署钩子。仅单容器本地使用时，Docker 和 Compose 默认会先启动独立的迁移进程。

1. Render → **New → Blueprint**，选本仓库（会读取根目录 `render.yaml`）。或手动新建 **Web Service**：Runtime=Docker、Dockerfile=`backend/Dockerfile`、Context=`backend`、Health Check=`/api/ready`。
2. 在 Dashboard 填环境变量：`DEEPSEEK_API_KEY`、`XF_APP_ID`、`XF_API_KEY`、`XF_API_SECRET`、`CORS_ORIGINS=<你的前端域名>`、`DATABASE_URL=<Postgres 连接串>`（见下「数据持久化」）。
3. 容器会自动绑定 Render 注入的 `$PORT`。
   > 不配 `DATABASE_URL` 会用临时 SQLite，**重部署/休眠唤醒后数据会重置**；配上 Postgres 才能持久保存。

### 前端 → Vercel（或 Netlify，静态）
- Root Directory = `frontend`，Framework = **Vite**，Build = `npm run build`，Output = `dist`。
- 环境变量 `VITE_API_BASE_URL = <后端地址>`（当前生产为 `https://spoken-backend-sg.onrender.com`）。
- `frontend/vercel.json` 已配置单页应用路由回退：直接打开或刷新 `/me`、`/words`、`/practice/cafe` 等地址时返回 `index.html`，再由 React Router 渲染页面。此配置随前端重新部署后生效；现有静态资源仍由 Vercel 正常提供。
- 默认朗读使用设备音色，默认识别使用讯飞。选择本地语音模式后，浏览器才会按设备能力从 Hugging Face 下载 Moonshine / Kokoro 权重并缓存。Interview 的题目和参考文本由 Spoken 后端提供。

### 零停机部署
Render Web Service 部署或重启时，会先在旁边启动新实例；只有健康检查 `/api/ready` 返回 200（应用已就绪且数据库可查询）后才把新流量切过去，旧实例继续服务，随后收到 `SIGTERM`。因此新实例启动通常不会让用户看到冷启动或 502。

2026-11-03 更新健康检查期间实测：120 秒内 49 次 `/api/ready` 请求，**0 次失败**，p95 约 0.4–0.6 秒。

注意：SSE 聊天和 ASR WebSocket 是长连接，旧实例退出时会断开；客户端仍需重连。部署时应尽量避开正在进行的语音对话。

### 收尾
- 后端 `CORS_ORIGINS` 必须**包含前端域名**（逗号分隔可多个）。
- 打开前端域名验证；`<后端>/api/ready` 应返回 `{"status":"ok","database":"ok"}`。

---

## 环境变量

| 变量 | 用途 | 必需 |
|---|---|---|
| `DEEPSEEK_API_KEY` | 对话 / 纠错 / 出题 / 金句 | 核心必需 |
| `DEEPSEEK_MODEL` | 默认 `deepseek-flash`，随官方 Flash 更新；拒绝 Pro | 可省略 |
| `XF_APP_ID` / `XF_API_KEY` / `XF_API_SECRET` | 讯飞录音识别与发音评测 | 使用这两项功能时需要 |
| `CORS_ORIGINS` | 允许的前端来源（分离部署时设为前端域名） | 分离部署需要 |
| `DATABASE_URL` | 数据库连接串；默认临时 SQLite，设为 Postgres 则持久化 | 想持久化时需要 |
| `JWT_SECRET` | 登录令牌与短期认领凭证的签名密钥，实例之间使用同一稳定私有值 | 生产账号功能需要 |
| `GUEST_CLAIM_PROTOCOL` | 游客进度认领模式。Spoken 的生产 Render 服务在使用 PostgreSQL 和稳定签名密钥时默认 `1`，其他部署默认 `0`。可显式设为 `0` 停止发放新凭证 | 可省略 |
| `RESEND_API_KEY` / `ACCOUNT_MAIL_FROM` / `ACCOUNT_PUBLIC_ORIGIN` | 邮箱验证和密码重置所需的发信凭据、已验证发件人和前端 HTTPS 地址 | 可省略 |

邮箱验证和密码重置只有三项邮件配置齐全时才显示入口。配置后用测试邮箱各验证一次真实收信、链接打开、超时与单次使用。旧用户可以继续登录和练习，密码重置完成后旧登录会话失效。数据导出和删除账号独立于发信配置。 [Resend 发送邮件接口](https://resend.com/docs/api-reference/emails/send-email)

反馈信箱沿用这三项发信配置。`FEEDBACK_NOTIFY_EMAIL` 设置为管理员的收件邮箱，后台会在意见入库后发出包含原文的通知。用户选填邮箱并确认后会收到审核结论。留空时审核结论只在私密回执更新。也可通过私密回执补填、修改尚未确认的邮箱或重发确认邮件。后台持续处理还未尝试的邮件。自动和管理员发起的重试都遵守 20 小时安全窗口，管理员通知和结果邮件从首次尝试算起，确认邮件从链接生成算起。超过窗口后，「运行看板 → 意见审核」会显示「待核对投递」，请先在 Resend 查询投递记录。用户仍可从回执申请新的确认链接。

确认上线后，再设置带时区的 `FEEDBACK_PILOT_STARTS_AT`。未设置时仍可收意见。活动从该时间开始持续 30 天，奖池上限 ¥200。账号删除后的已领取奖励会保留预留并标记待核对。管理员确认转账记录并填写不含联系方式的核对依据后，可记为已发放或释放额度。开始时间只决定提交是否进入奖励试行期，调整日期仍使用同一期的 ¥200 账本。`FEEDBACK_AI_ENABLED=true` 时，只对明确勾选同意的反馈运行 DeepSeek 初筛。请保持生产 `JWT_SECRET` 稳定，以便旧的私密回执链接继续有效。

反馈限流在 Render 的公开入口使用边缘覆盖的 `CF-Connecting-IP`。在其他部署中使用连接地址或由 Uvicorn 可信代理配置解析出的地址。发布验收时，用两个独立网络核对反馈限流互不影响。 [Render 客户端 IP 说明](https://render.com/articles/host-pocketbase-on-render#making-pocketbase-see-the-real-client-ip)

1. 在 Resend 添加项目控制的发件域。可以使用 `auth.spokenai.org` 这样的独立子域。在 DNS 控制台添加 Resend 给出的记录，等待域名显示已验证。 [Resend 发件域](https://resend.com/docs/dashboard/domains/introduction)
2. 为已验证的发件域创建仅可发送的 API 密钥。在 Render 的 `spoken-backend-sg` 服务中，打开 **Environment**，设置 `RESEND_API_KEY`、`ACCOUNT_MAIL_FROM`（例如 `Spoken <no-reply@auth.spokenai.org>`）和 `ACCOUNT_PUBLIC_ORIGIN=https://www.spokenai.org`，然后保存并部署。密钥只在 Render 中保存。 [Resend 密钥权限](https://resend.com/docs/dashboard/api-keys/introduction) · [Render 环境变量](https://render.com/docs/configure-environment-variables)
3. 部署后访问 `https://spoken-backend-sg.onrender.com/api/auth/account-capabilities`，确认 `email_actions` 为 `true`。用自己控制的测试邮箱分别验证两封邮件到达、链接落在正式站点，以及链接使用后无法再次使用。能力接口只确认配置已加载，实际收信以邮箱为准。

> 仅配 `DEEPSEEK_API_KEY` 即可跑通文字对话、Interview 评分、金句和自定义场景。朗读默认使用设备语音，Moonshine / Kokoro 由用户主动选用。讯飞提供实时识别、字幕和发音评测。
> 生成一个强 `JWT_SECRET`：`python -c "import secrets; print(secrets.token_urlsafe(48))"`。

DeepSeek 统一使用官方滚动名称 `deepseek-flash`（当前对应 V4.1 Flash），普通与流式请求都显式设置 `thinking: {"type": "disabled"}`。官方更新该 Flash 入口时，后续请求自动使用新版本，不需要定时查询模型列表或重新部署。已有环境变量 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 会在加载时转换成 `deepseek-flash`，避免旧的 Render 配置覆盖新默认值；Pro 及其他模型配置会报错，且不会回退到 Pro。模型名称与当前对应版本见 [DeepSeek 官方模型说明](https://api-docs.deepseek.com/quick_start/pricing/)。

---

## 数据持久化与多设备

- **多设备隔离（已内置，免登录）**：前端会在浏览器生成一个随机 `client_id`（存 localStorage），随每个请求带上 `X-Client-Id`；后端按它隔离数据，**每个浏览器只看到自己的生词本 / 记录 / 统计**。换浏览器或清缓存即换新身份。
- **账号（可选，跨设备续进度）**。在「我的」用邮箱注册或登录。注册时同步本浏览器已保存的会话、练习与收藏，登录后按账号隔离。旧游客写入可从学习进度页查看。 [认领协议及回滚](performance/2026-11-10-shadow-claim-protocol.md)
- **持久化（接 Postgres）**：默认 SQLite 在 Render 免费档是临时的（重启即重置）。要数据不丢：
  1. 在 [Neon](https://neon.tech) 或 [Supabase](https://supabase.com) 建一个**免费 Postgres**，复制连接串（形如 `postgresql://user:pass@host/db`）。
  2. 在 Render 后端的环境变量里设 `DATABASE_URL=<该连接串>`，保存后会重部署。
  3. 先备份，再用同一数据库地址执行[版本迁移和检查](../backend/migrations/README.md)。生产工作流中该步骤早于 Render 部署。应用启动只检查版本，已有表和历史数据由迁移流程处理。

后端同时安装 Psycopg 3 与 Psycopg 2 的二进制驱动，支持 `postgresql://`、`postgresql+psycopg://` 和 `postgresql+psycopg2://` 连接串，无需修改已有数据库地址。CI 会用这些 URL 加载真实驱动（不连接数据库），避免仅测试 SQLite 时漏掉生产依赖。

> 已加入存储上限（每个设备最多保留最近 200 次会话 / 1000 条练习记录），防止数据库无限增长。

---

## 国内访问提速（自定义域名 + 保活）

国内直连 Vercel 的 `*.vercel.app` 有时会被 DNS 污染 / 路由很慢，Render 免费档闲置 ~15 分钟会休眠、冷启动要几十秒。低成本缓解：

- **自定义域名**：买个域名，在 Vercel 项目 **Settings → Domains** 添加并按提示配 DNS（自有域名比 `*.vercel.app` 稳）。加好后把后端 `CORS_ORIGINS` 加上新域名（多个用逗号分隔）。
- **保活后端**：使用下面的 Cloudflare Cron 作为主要定时器；`.github/workflows/keepalive.yml` 保留为备用和手动健康检查。GitHub 定时任务可能延迟或漏跑，不能单独保证每 5 分钟保活。
- 正式入口是 [www.spokenai.org](https://www.spokenai.org/)。根域 `spokenai.org` 需要先完成 HTTPS 连接才能跳转。在 DNS 服务商核对 Vercel 项目为根域推荐的记录，并从内地网络分别检查根域跳转、`www` 首页和新加坡 Render 的 `/api/ready`。生产数据库连接由 Render 的 `DATABASE_URL` 配置。

### Cloudflare Workers 独立保活

仓库已提供 `ops/keepalive/wrangler.jsonc` 和 Worker。需要部署到自己的 Cloudflare 账号，提交仓库代码不会自动启用这个 Cron。在仓库根目录执行（Node.js 20.19+）：

```bash
npx --yes wrangler@4.151.2 login
npx --yes wrangler@4.151.2 deploy --config ops/keepalive/wrangler.jsonc
```

- Cron 使用 UTC：`*/5 * * * *`，即 **24/7，每 5 分钟一次**。31 天约消耗 **744 Render instance hours**，免费 workspace 额度为 **750h/月**，只剩约 6 小时余量；必须保持只有一个活跃的免费服务，否则可能超额并导致 Render 暂停免费服务到月初。
- Worker 只访问 `/api/ready`（数据库就绪探针），没有公开 HTTP 入口，也不调用 DeepSeek / 讯飞。目标地址在配置的 `vars.BACKEND_HEALTH_URL` 中修改。
- Cloudflare 和 GitHub 复用同一个检查实现：单次最多等 75 秒，失败最多尝试 3 次，间隔 5 秒；必须收到健康 JSON（`status: "ok"`）才算成功，200 状态的 HTML 加载页不算成功。
- 重试耗尽会让 Worker 调用和 GitHub 任务失败，不再显示虚假的成功。Cloudflare Dashboard → Workers → `spoken-backend-keepalive` → Observability 可检查执行时间、成功和失败日志。
- Cron 新建或修改后可能需要最多 15 分钟传播。验证时应查看实际定时执行记录，而不只看部署成功提示。
- GitHub 备用任务的目标地址仍可通过仓库变量 `BACKEND_HEALTH_URL` 覆盖；Cloudflare 配置与 GitHub 变量需分别更新。

本地验证（不依赖第三方密钥）：

```bash
node --test ops/keepalive/check.test.mjs
node ops/keepalive/cli.mjs
npx --yes wrangler@4.151.2 deploy --dry-run --config ops/keepalive/wrangler.jsonc
```

---

## 验证（任一方式）

1. `GET <后端>/api/health` → `{"status":"ok"}`
2. 打开前端，进任意场景发一句 → Pip 流式回复并朗读
3. 在「Take an Interview」完成同主题四题，查看逐题 0–5 内容参考分、反馈与文字参考。再用「跟读评分」确认词级和音素级反馈。
