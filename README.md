# 薄肌训练打卡：EdgeOne Makers 多用户云端版

该项目把现有单页训练日志改为同源 API + PostgreSQL 的多用户版本。前端保留现有训练计划、每日任务、体重记录、个人资料、默认动作编辑、历史记录、音效与本地备份交互。注册时新增“再次确认密码”，前端和服务端都会检查两次输入一致。

> **重要：为什么点击注册可能没有反应？** 仅把 `index.html` 上传到静态托管并不会创建 `/api/register` 后端。若 EdgeOne 项目没有实际部署 `cloud-functions/api/[[default]].js`、安装 `pg` 依赖、配置数据库与环境变量，注册请求会进入不存在的路由或返回静态 HTML。新版前端会显示具体诊断信息。请部署整个项目，而不是单独上传 HTML。

> **当前状态**：源码包通过 Node.js 语法检查和模拟 API 浏览器交互测试；还没有部署到你的 EdgeOne 项目，也没有连接真实数据库。因此目前不能声称线上注册或云端保存已经验证成功。

## 1. 目录结构

```text
index.html                         # 已改造前端：登录/注册、云端同步、旧数据导入、失败重试
package.json                       # Node.js Cloud Functions 依赖（pg）
.env.example                       # 环境变量名称示例，不含实际秘密
cloud-functions/
  api/
    [[default]].js                 # /api/* 的通配路由入口
  _lib/
    api.js                         # 完整 API、PBKDF2、签名会话、参数校验、数据隔离
db/
  schema.sql                       # PostgreSQL 建表与 RLS 策略
```

## 2. EdgeOne Makers 控制台需要配置什么

### 2.1 使用支持 Cloud Functions 的代码项目

本项目注册支持“密码 + 再次确认密码”，前后端均校验两次输入一致。若注册没有反应，请先检查 `/api/register` API 是否实际部署；本项目依赖 Node.js 内置模块和 npm 包 `pg`，后端应部署为 **Cloud Functions（Node.js）**，而不只是把 `index.html` 上传到纯静态 Drop。把整个项目目录导入/放入 EdgeOne Makers 代码项目或 Git 仓库，并让平台从项目根目录构建。入口 `cloud-functions/api/[[default]].js` 会根据 EdgeOne 的文件路由约定接收 `/api/*` 请求。

官方说明：
- Node.js Cloud Functions 与目录路由：https://pages.edgeone.ai/document/node-functions
- Functions 的运行时区别与用途：https://pages.edgeone.ai/document/pages-functions-overview
- 项目环境变量配置：https://pages.edgeone.ai/document/build-guide

### 2.2 创建 PostgreSQL 数据库并执行 SQL

1. 在 EdgeOne Makers 的 Storage / PostgreSQL（或兼容的 PostgreSQL 服务）创建数据库。
2. 打开 SQL 控制台，完整执行 `db/schema.sql`。
3. 应用运行时通过标准 PostgreSQL 连接串连接数据库（不是浏览器 Data API URL）。
4. 建议创建专用的非超级用户、`NOBYPASSRLS` 运行账号。示例（请将数据库名、密码替换为自己的值，并在数据库管理账号下执行）：

```sql
CREATE ROLE lean_app LOGIN PASSWORD '请替换为高强度随机密码' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
GRANT CONNECT ON DATABASE your_database TO lean_app;
GRANT USAGE ON SCHEMA public TO lean_app;
GRANT SELECT, INSERT ON users TO lean_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON user_profiles, workout_logs, body_stats, default_exercises, user_app_state TO lean_app;
GRANT SELECT, INSERT, DELETE ON auth_attempts TO lean_app;
GRANT USAGE, SELECT ON SEQUENCE auth_attempts_id_seq TO lean_app;
```

> 如果数据库服务使用自定义 schema，请相应调整表名与权限。RLS 策略会在每个用户数据事务中用 `set_config('app.user_id', ...)` 设置当前用户，并且 API 的 SQL 仍显式限制 `user_id`。不要把超级用户连接串发给浏览器。

### 2.3 配置服务端环境变量

在 EdgeOne 项目设置的环境变量/Secrets 中配置（生产和预览环境分别确认）：

| 变量 | 必填 | 值 |
|---|---|---|
| `DATABASE_URL` | 是 | PostgreSQL 标准连接串，例如 `postgresql://lean_app:密码@主机:5432/数据库?sslmode=require`；须使用服务端账号 |
| `AUTH_SECRET` | 是 | 至少 32 字节随机密钥。可用 `node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"` 生成 |
| `COOKIE_SECURE` | 是 | 生产 HTTPS 设置为 `true` |
| `SITE_ORIGIN` | 推荐 | 站点完整 origin，例如 `https://your-project.example`，不要包含 `/` 后面的路径；用于限制写请求的 Origin |

这些变量只在 Cloud Functions 服务端读取，**不要把它们写入 `index.html`、公开 JSON 或 Git 提交中**。变量变化后重新部署，让新部署生效。

官方环境变量文档：https://pages.edgeone.ai/document/environment-variable

### 2.4 安装依赖并部署

- 确保项目根目录含 `package.json`；平台构建时需要安装 `pg`。
- 部署整个项目，而不是只部署 `index.html`。
- 部署后先打开站点，再用下面的 API 测试检查 `/api/me`。未登录时返回 401 是正常的，不应返回静态 HTML 或 404。
- 检查 EdgeOne Cloud Functions 日志中的数据库连接错误、路由错误和环境变量错误。

## 3. API 接口

所有响应使用统一格式：

- 成功：`{ "ok": true, "data": ... }`
- 失败：`{ "ok": false, "error": { "code": "...", "message": "..." } }`

| 方法 | 路径 | 登录要求 | 用途 |
|---|---|---|---|
| POST | `/api/register` | 否 | 昵称+密码注册并设置 HttpOnly 会话 Cookie |
| POST | `/api/login` | 否 | 昵称+密码登录 |
| POST | `/api/logout` | 否 | 清除会话 Cookie |
| GET | `/api/me` | 是 | 当前用户、资料、会话到期时间 |
| GET/PUT | `/api/profile` | 是 | 获取或更新身高、目标、训练经验、体重 |
| GET/POST/DELETE | `/api/workouts` | 是 | 查询、创建/更新、删除训练日志；可按日期范围查询 |
| GET/POST/DELETE | `/api/body-stats` | 是 | 查询、创建/更新、删除体重数据 |
| GET/POST/DELETE | `/api/exercises` | 是 | 读取、创建/更新、删除默认动作 |
| GET/PUT | `/api/state` | 是 | 获取或保存现有前端完整状态（含疲劳、日常打卡与历史计划快照） |
| POST | `/api/state/import` | 是 | 将本地旧数据合并到当前账号 |

昵称规则为 2–24 个中文字符、字母、数字、下划线或短横线；密码 6–128 位。注册必须在前端再次输入相同密码，服务端也会校验 `confirmPassword`，两次不一致将返回 `PASSWORD_MISMATCH`。登录时不要求再次确认密码。服务端使用每个账号独立随机 salt 的 PBKDF2-HMAC-SHA256（310,000 次、32 字节结果）保存密码哈希，不存明文。会话是 7 天有效期的签名 Token，通过 `HttpOnly; SameSite=Lax; Secure` Cookie 发送。API 不接受来自客户端的 `user_id` 来决定访问身份，所有数据访问均从验证后的会话中取用户 ID。

## 4. PostgreSQL 表

`db/schema.sql` 建立：

- `users`：唯一昵称、PBKDF2 哈希、salt、创建时间。
- `user_profiles`：身高、最新体重、目标、训练经验。
- `workout_logs`：日期、动作、工作重量、组数、次数、备注、完成状态。
- `body_stats`：每日体重。
- `default_exercises`：每个用户独立的默认训练动作和排序。
- `user_app_state`：保留前端所有字段，避免仅保存规范化日志而丢失生活习惯、疲劳、疼痛、计划快照等状态。
- `auth_attempts`：只存由服务端密钥 HMAC 处理过的限流桶，不存明文 IP。

所有用户数据表启用并强制 PostgreSQL Row-Level Security；每个用户数据事务设置 `app.user_id`，并在 SQL 中额外带 `user_id` 条件。

## 5. 如果改用 KV

**本项目目前实现的是 PostgreSQL 版本，不是 KV 版本。** KV 替代时可以考虑以下键结构：

```text
nickname-index:<规范化昵称> -> user_id
user:<user_id>:auth              -> {salt, password_hash, created_at}
user:<user_id>:profile           -> profile JSON
user:<user_id>:state             -> 全量训练/习惯 JSON
user:<user_id>:body-stats        -> 日期索引或体重数组
user:<user_id>:exercises         -> 默认动作 JSON
```

KV 版本必须让每个 API 先验证签名会话，再从会话读取 `user_id` 并构造该用户的键；绝不允许前端传任意 `user_id` 后就直接读写该键。昵称唯一索引必须有平台提供的原子“仅当不存在时写入”能力，否则并发注册可能抢占同一昵称。全量 JSON 也要处理并发写覆盖、大小限制、历史查询分页、删除与导入事务等问题。由于该应用需要唯一昵称、日期范围查询、事务和多表一致性，推荐优先使用 PostgreSQL。

## 6. 前端行为与旧数据迁移

- 访客可以浏览训练框架；更改、打卡和保存会提示登录。
- 登录后的所有资料和打卡状态从 `/api/state` / `/api/profile` 读取；保存通过同源 API 自动同步到云端。
- 云端写入失败时，本地缓存仍保留，状态栏显示失败原因并出现重试按钮。
- 若检测到未关联账号的旧本地数据，会显示“导入本地旧记录”。只有用户点确认后才调用 `/api/state/import`，不会自动将旧设备数据覆盖到新账号。
- 同一账号在不同设备登录会拉取同一份云端状态；未同步的另一台设备可以点重试，但同时编辑同一日期时仍可能发生最后写入覆盖，建议不要在多个设备同时编辑同一天。
- 登出后不再允许写入；重新登录后会重新读取云端记录。
- 建议迁移前先从旧网页导出 JSON 备份，并在新站导入成功后再确认无误。

## 7. 部署后测试清单

1. 未登录打开网站：能看到训练内容，账号状态显示未登录。
2. 点“登录 / 注册” -> 切换到注册 -> 填唯一昵称和至少 6 位密码，注册成功后顶栏显示昵称。
3. 直接请求 `GET /api/me`（未登录）应返回 `401 UNAUTHENTICATED`；登录后返回当前用户资料。
4. 保存身高、目标、训练经验和当天体重；状态先显示保存中，再显示云端同步成功。
5. 勾选训练动作，记录重量/次数；刷新页面后状态保持。
6. 切换到另一浏览器或无痕窗口，使用相同昵称和密码登录，验证身高、体重、打卡与默认动作一致。
7. 注册另一个昵称，验证不能读取第一个账号的资料、训练记录或默认动作。
8. 关闭数据库连接或临时配错 `DATABASE_URL` 进行故障测试时，前端应显示保存失败并保留本地缓存；恢复正确配置后点重试。
9. 检查数据库行：所有 `user_profiles`、`workout_logs`、`body_stats`、`default_exercises`、`user_app_state` 记录的 `user_id` 应对应登录账号。

## 8. 本地静态检查

```bash
node --check cloud-functions/_lib/api.js
node --check cloud-functions/api/[[default]].js
```

这只能验证语法，不能代替 EdgeOne 实际部署、PostgreSQL 权限、Cookie 和跨设备的端到端测试。
