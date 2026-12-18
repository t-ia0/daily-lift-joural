# 注册失败排查（Makers PostgreSQL SDK 版本）

1. 打开 `https://你的域名/api/health`。必须返回 HTTP 200 与 `database: connected` 才继续。
2. 若 404：当前网站仍是静态发布或没有部署 `cloud-functions/` 函数目录。上传完整 Makers 代码项目并重新部署。
3. 若 `MAKERS_POSTGRES_NOT_BOUND`：在 PostgreSQL 数据库详情页将数据库绑定到网站项目，alias 为 `MY_PG`，随后重新部署。
4. 若 `MAKERS_POSTGRES_RPC_FAILED`：在数据库 SQL Editor 中完整执行最新版 `db/schema.sql`，确认 `lean_exec_one` / `lean_exec_batch` 存在并授予 `service_role` 执行权，然后重新部署。
5. 若 `SERVER_CONFIG`：确认设置了 `AUTH_SECRET`、`COOKIE_SECURE` 和 `SITE_ORIGIN`。数据库连接变量应由 Makers 绑定注入，不再使用 `DATABASE_URL`。
6. 若 `NICKNAME_TAKEN`：昵称已在数据库中存在，可尝试用原密码登录。
7. 若 `PASSWORD_MISMATCH`：注册密码和确认密码不一致。

不要把 `MY_PG_SECRET_KEY` 发到聊天或写进前端。该密钥具有服务端数据库权限。
