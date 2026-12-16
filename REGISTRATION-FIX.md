# 注册无响应：修复说明

## 本次修复

- 注册模式新增“再次确认密码”；登录模式不显示该字段。
- 注册提交前验证密码至少 6 位，且两次输入一致；不一致时不发送请求并在弹窗内显示错误。
- 后端 `POST /api/register` 再次校验 `confirmPassword` 与 `password` 一致，避免仅依赖前端校验。
- 如果 `/api/register` 没有部署、路由返回 404、或返回网站静态 HTML 而不是 JSON，前端会显示明确说明，而不是只显示一个难以判断的通用错误。

## 为什么旧版点击后可能像是没反应

注册前端通过同源 `POST /api/register` 调用后端。单独把 `index.html` 上传到静态托管，不会创建这个 API。如果 EdgeOne 项目没有部署 `cloud-functions/api/[[default]].js` 以及 `cloud-functions/_lib/api.js`，或没有设置数据库连接和 `AUTH_SECRET`，请求就无法完成。请使用本 ZIP 的完整目录重新部署，不要只替换 HTML。

EdgeOne 文档说明，Node.js Cloud Functions 依据 `cloud-functions` 目录产生路由，并支持 `[[default]].js` 捕获多级路径：https://pages.edgeone.ai/zh/document/node-functions

## 测试边界

- `node --check` 对后端 API 与前端内联 JavaScript 的语法检查通过。
- 本环境的 Chromium 自动化导航被环境策略阻止（`ERR_BLOCKED_BY_ADMINISTRATOR`），因此本次没有声称真实浏览器交互测试通过。
- 尚未部署到用户的 EdgeOne 项目，未连接真实 PostgreSQL；要验证真实注册，需要在部署后依次确认 `POST /api/register` 返回 JSON 201、会话 Cookie 成功写入，以及 `GET /api/me` 返回用户。

- 额外修复了一个会造成“账号似乎注册失败”的后端边界情况：此前 `AUTH_SECRET` 校验发生在用户记录提交后，如果未配置密钥，可能导致昵称已写入数据库但响应没有会话 Cookie。现在注册和登录都会在执行数据库操作前校验密钥配置，配置不完整时直接返回明确的服务端配置错误，不会先占用昵称。
