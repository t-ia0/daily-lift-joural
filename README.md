# 薄肌训练打卡：EdgeOne Makers PostgreSQL 多用户版（SDK 修复版）

本项目使用腾讯 EdgeOne Makers 内置 PostgreSQL。**不使用 `pg` 原生连接池，也不需要手动填写 `DATABASE_URL`**；后端通过官方 `@edgeone/makers-pg` HTTPS Data API SDK 访问数据库。数据库绑定到项目后，默认绑定前缀 `MY_PG` 会注入 `MY_PG_URL`、`MY_PG_PUBLISHABLE_KEY` 和 `MY_PG_SECRET_KEY`。后端只使用服务端 `MY_PG_SECRET_KEY`，绝不放进前端。

> 重要：代码包不能替代控制台绑定。请先在 Makers 创建/选择 PostgreSQL 数据库、执行 `db/schema.sql`、将数据库绑定到这个代码项目（alias/prefix 设为 `MY_PG`），再重新部署整个项目。只上传 `index.html` 会继续导致 `/api/register` 返回 404。

## 1. 项目结构

```text
index.html
package.json                         # @edgeone/makers-pg
.env.example                         # 需手动配置的非数据库绑定变量示例
cloud-functions/
  api/
    [[default]].js                   # /api/* 主路由
    health.js                        # GET /api/health 数据库连通性检查
  _lib/
    api.js                           # 登录、会话、校验、用户隔离与数据操作

db/
  schema.sql                         # 表、RLS、仅服务端角色可运行的 SDK RPC 函数
```

## 2. 按这个顺序配置 EdgeOne Makers

### A. 准备数据库并执行 SQL

1. 进入 Makers 的 Storage → PostgreSQL，创建或选择一个数据库。
2. 打开该数据库的 SQL Editor，将 `db/schema.sql` **完整执行一次**。升级时可再次执行（主要对象使用 `IF NOT EXISTS` / `CREATE OR REPLACE`）。
3. 此 SQL 除 `users`、`user_profiles`、`workout_logs`、`body_stats`、`default_exercises`、`user_app_state`、`auth_attempts` 外，还创建 `lean_exec_one`、`lean_exec_batch` 和 `lean_register_user` 三个数据库 RPC 函数。它们仅授权给 `service_role`，供服务端 SDK 使用；`lean_register_user` 会原子创建账号和初始资料，避免注册中途失败留下半成品账号。

### B. 把数据库绑定到代码项目

1. 打开本项目的 PostgreSQL 数据库详情页 → Project Binding / Bind Project。
2. 选择本训练打卡网站所在的 Makers 项目。
3. 变量前缀使用 `MY_PG`（若使用其他前缀，必须同步修改后端读取的环境变量名）。
4. 保存绑定。

绑定后平台自动向 Cloud Functions 提供 `MY_PG_URL` 和 `MY_PG_SECRET_KEY` 等变量。**不要手动把数据库密钥写进 `.env.example`、HTML、Git 或聊天内容。** SDK 的官方连接形式是 `createClient(env.MY_PG_URL, env.MY_PG_SECRET_KEY)`；多表原子操作应封装为数据库函数后通过 `rpc()` 调用。

### C. 设置应用自身环境变量

在项目 Environment Variables / Secrets 中设置以下变量（生产与预览环境分别检查）：

| 变量 | 设置方式 |
|---|---|
| `MY_PG_URL` | 由 Makers PostgreSQL 绑定自动注入，不要手动填写 |
| `MY_PG_SECRET_KEY` | 由绑定自动注入；只能在后端使用，不能公开 |
| `AUTH_SECRET` | 手动设置至少 32 字节的随机密钥 |
| `COOKIE_SECURE` | 生产 HTTPS 使用 `true` |
| `SITE_ORIGIN` | 网站精确来源，例如 `https://你的域名`，不要附加路径 |

生成 `AUTH_SECRET` 的命令（在本地终端运行）：

```bash
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

### D. 部署完整代码，而不是静态上传

将本目录作为完整 Makers 代码项目（例如导入 Git 仓库）部署，保证项目根目录包含 `package.json` 与 `cloud-functions/`。依赖 `@edgeone/makers-pg` 必须安装；不要再依赖 `pg` / `DATABASE_URL`。

部署完成后先打开：

```text
https://你的实际域名/api/health
```

成功结果示例：

```json
{"ok":true,"data":{"service":"lean-muscle-api","route":"active","database":"connected"}}
```

如果是 404，说明函数路由没有部署到当前域名/项目；如果是 503，按 JSON 的 `error.code` 检查数据库绑定、依赖或 SQL 函数是否创建成功。**健康检查成功后再测试注册。**

## 3. 数据访问与安全边界

- 账户密码使用 PBKDF2-HMAC-SHA256 + 每账户随机 salt；数据库不存明文密码。
- 会话通过 HttpOnly Cookie 发送，具有过期时间；后端验证签名后，从会话取得当前 `user_id`。
- 用户数据查询仍须由 API 构造固定 SQL，并显式带 `user_id`；客户端不能传任意 `user_id` 来切换数据归属。
- `lean_exec_one` / `lean_exec_batch` 是为了将现有的固定服务端 SQL 迁移到 Makers 的 HTTPS Data API。它们拒绝多语句、注释和非 SELECT/INSERT/UPDATE/DELETE 语句，并仅授予 `service_role`。前端不得直接调用这些函数，也不得获得 `MY_PG_SECRET_KEY`。
- `lean_exec_batch` 在单次 RPC 中原子执行排队的写入语句；由于 Makers Data API 是 HTTPS 单语句请求而不是持久化 PostgreSQL socket，包含“先返回结果再决定下一条写入”的复杂业务仍会分段提交。这不会改变 API 的 `user_id` 过滤，但不应把多个 HTTP 调用误认为一个 PostgreSQL 原生事务。
- RLS 表继续要求 `app.user_id`，API 的用户数据事务会设置该值；SQL 还额外过滤对应 `user_id`。`service_role` 的密钥只能留在服务端。

## 4. API 路由

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/health` | 检查函数路由、Makers 数据库绑定及 RPC 函数 |
| POST | `/api/register` | 昵称＋密码＋再次确认密码注册 |
| POST | `/api/login` | 登录并设置 HttpOnly 会话 Cookie |
| POST | `/api/logout` | 退出登录并清除 Cookie |
| GET | `/api/me` | 当前账号与个人资料 |
| GET/PUT | `/api/profile` | 读取/修改资料 |
| GET/POST/DELETE | `/api/workouts` | 查询/保存/删除训练日志 |
| GET/POST/DELETE | `/api/body-stats` | 查询/保存/删除体重记录 |
| GET/POST/DELETE | `/api/exercises` | 默认动作的查询/保存/删除 |
| GET/PUT | `/api/state` | 当前完整状态的云端读取/写入 |
| POST | `/api/state/import` | 旧本地数据导入当前账号 |

返回格式保持 `{ok:true,data:...}` 或 `{ok:false,error:{code,message}}`。如注册返回 `NICKNAME_TAKEN`，说明该昵称已存在；如 API 返回 404 或 HTML 页面，先修复函数部署，不要反复换密码。

## 5. 部署验收

1. 执行 `db/schema.sql`。
2. 绑定数据库到当前项目，变量前缀为 `MY_PG`。
3. 设置 `AUTH_SECRET`、`COOKIE_SECURE`、`SITE_ORIGIN`，重新部署。
4. 打开 `/api/health`，必须返回 HTTP 200 且 `database: connected`。
5. 注册昵称＋密码＋确认密码；注册成功后顶部应显示昵称。
6. 保存身高、目标、经验和体重，查看“保存中 / 已同步”状态。
7. 勾选一个动作、记录重量与次数，刷新页面确认数据保留。
8. 换浏览器或手机，用同一账号登录确认读取同一份云端记录。
9. 注册第二个账号，验证它不能读取第一个账号的资料、日志或默认动作。
10. 测试旧本地数据导入、失败提示和重试。升级前先导出 JSON 备份。

## 6. 本地静态检查

```bash
node --check cloud-functions/_lib/api.js
node --check cloud-functions/api/[[default]].js
node --check cloud-functions/api/health.js
```

本地语法和模拟测试不能替代真实 Makers 绑定、SQL Editor 执行和部署后端到端测试。当前项目还没有连接到用户实际的 EdgeOne 项目或数据库，因此上线后仍需按第 5 节完成验收。
