# 测试记录

## 已执行

- `node --check cloud-functions/_lib/api.js`：通过。
- `node --check cloud-functions/api/[[default]].js`：通过。
- 从 `index.html` 提取内联 JavaScript 后运行 `node --check`：通过。
- Chromium 390px 视口、模拟 API 响应下运行交互测试：通过。
  - 训练动作清单有内容，生活习惯任务有 5 项。
  - 未登录时勾选动作会打开登录/注册弹窗。
  - 注册成功后显示当前昵称。
  - 勾选训练项目后，顶部完成百分比从 0% 更新为 20%。
  - 前端发送 `PUT /api/state` 保存状态。
  - 新浏览器上下文获取同一模拟云端状态后，能够还原勾选记录。
  - 390px 视口 `scrollWidth` 等于视口宽度，没有横向溢出。
  - 未发现页面 JavaScript 运行时错误。

## 未能执行

- 未连接真实 PostgreSQL，因此未执行真实数据库查询、建表、RLS 策略验证。
- 未部署到用户的 EdgeOne Makers 项目，因此尚未验证 EdgeOne 实际构建、环境变量、HTTPS Cookie 和线上 API 路由。
- 模拟 API 测试只验证前端流转，不能替代发布后的注册、数据隔离、跨设备验收。


## 本次注册交互修复（2026-12-16）

- 注册弹窗新增“再次确认密码”字段，仅在注册模式显示，登录模式隐藏并禁用。
- 前端在提交前检查密码至少 6 位及两次输入一致；不一致时显示错误，不发送注册请求。
- `POST /api/register` 同时做服务端二次确认校验，不一致返回 `400 PASSWORD_MISMATCH`。
- 云端请求网络失败、API 返回 404 或返回静态 HTML 时，会显示“API 路由未部署/未生效”的具体提示，而不是只显示通用错误。
- 真实数据库、EdgeOne 正式 API 路由仍未部署验证；此补丁不能替代 Cloud Functions 与数据库配置。


## 注册无响应与确认密码补丁（2026-12-16 当前版本）

### 已完成的静态检查
- `node --check cloud-functions/_lib/api.js`：通过。
- `node --check cloud-functions/api/[[default]].js`：通过。
- 从最新 `index.html` 提取的内联脚本运行 `node --check`：通过。
- 注册表单新增“再次确认密码”；前端注册提交会验证昵称格式、密码长度、确认密码非空且两次一致。登录模式隐藏并禁用确认密码输入。
- `POST /api/register` 服务端也验证 `confirmPassword` 与 `password` 一致。
- 修复了配置顺序：现在先检查 `AUTH_SECRET`，再写入新用户，避免未配置签名密钥时先占用昵称却无法签发会话。
- 网络请求失败、404 或返回 HTML 时，前端提供 API 路由/后端部署提示。

### 当前限制
- 本次环境内 Chromium 导航被管理员策略阻止（`ERR_BLOCKED_BY_ADMINISTRATOR`），因此没有声称本次修改的真实浏览器端到端交互已通过。
- 尚未连接真实 PostgreSQL，也未在用户的 EdgeOne 项目部署。注册、Cookie、数据库和云端数据隔离仍需在实际部署后验收。
