# 测试记录（Makers PostgreSQL SDK 迁移版）

## 已执行的本地检查

- `node --check cloud-functions/_lib/api.js`：通过。
- `node --check cloud-functions/api/[[default]].js`：通过。
- `node --check cloud-functions/api/health.js`：通过。
- 从 `index.html` 提取内联 JavaScript 后运行 `node --check`：通过。
- 已将数据库访问从原生 `pg` / `DATABASE_URL` 改为 `@edgeone/makers-pg` / `MY_PG_URL` + `MY_PG_SECRET_KEY`。
- 已在 SQL schema 中增加 `lean_exec_one`（单语句）和 `lean_exec_batch`（批次事务）RPC，并默认拒绝 PUBLIC/anon/authenticated 执行，仅授予 service_role。
- `/api/health` 现在会实际请求 `lean_exec_one('SELECT 1 AS health')`，不再只返回静态的 `route: active`。
- 注册已切换为 `lean_register_user` 单 RPC，用户和初始 profile 在同一数据库函数中创建，唯一昵称冲突会保留 PostgreSQL `23505` 错误码。
- 使用本地 mock `@edgeone/makers-pg` 完成健康检查、注册、Cookie 会话、`/api/me`、登录及确认密码不一致测试；测试通过，但属于模拟 SDK，不代表真实数据库已连通。
- 已确认前端注册表单含 `confirmPassword`，API 路由保留 `/api/register`、`/api/login`、`/api/me`、资料、训练、体重、动作和完整状态接口。

## 尚未执行 / 限制

- 当前执行环境未连接用户的 EdgeOne Makers PostgreSQL，因此没有运行真实 SQL Editor migration、PostgREST RPC、RLS 权限或数据库读写测试。
- 当前代码尚未推送/部署到用户的 EdgeOne Makers 项目；必须绑定数据库并重新部署，才会生成平台注入的 `MY_PG_URL` / `MY_PG_SECRET_KEY`。
- 本地静态检查不能证明部署后的 Cookie、同源域名、昵称唯一约束或多设备同步真实可用。

## 部署验收必须先做

1. 完整执行最新版 `db/schema.sql`。
2. 将 Makers PostgreSQL 绑定到项目，前缀为 `MY_PG`，重新部署整个项目。
3. 设置 `AUTH_SECRET`、`COOKIE_SECURE=true` 和 `SITE_ORIGIN`。
4. 打开 `/api/health`，必须得到 HTTP 200 且 `database: connected`。
5. 再执行注册、登录、资料保存、训练打卡、刷新、换浏览器登录和双账号隔离测试。
