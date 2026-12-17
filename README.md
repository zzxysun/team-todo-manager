原始代码来自https://github.com/Bearlining/team-todo-manager，特别感谢！

# 团队待办管理 · 云服务版

这是「团队待办管理」的完整上云版本。与 `在线版/`（Flask + SQLite + 自建账号）不同，本版本是**纯静态前端 + WorkBuddy 云服务**：账号走 WorkBuddy 统一登录，数据全部存放在云数据库，通过 RLS 做用户隔离。

## 一、目录结构

```
云服务版/
  index.html              单页应用：加载 → 登录 → 激活 → 主应用 四个阶段
  static/
    app.js                前端全部逻辑（SDK 初始化、OAuth、CRUD、月历、导出）
    cloud-config.js       云服务公开配置（endpoint / oauthRelayBaseUrl / publishableKey）
    style.css             原项目样式（原样复制）
    cloud.css             云服务版新增样式
  README.md               本说明
```

无需 `requirements.txt`、无需 Python 运行时、无需本地数据库。

## 二、运行与发布

- 本地预览：任意静态文件服务器指向本目录即可（OAuth 登录需在正式 HTTPS 域名下验证）。
- 发布：`workbuddy_sites_deploy`，`directory` 指向本目录，`appId` 必须复用
  `wbapp_pWDF84AmPj2hBB9PXx3oI0`，否则域名变化会破坏 OAuth 的精确 Origin 校验。
- SDK：纯 HTML 项目使用 CDN 全局形式
  `https://cdn.jsdelivr.net/npm/@tencent-ai/workbuddy-cloud-sdk@dev/lib/index.global.js`。

## 三、登录与激活流程

1. 打开站点 → SDK 初始化 → 处理 OAuth 回调（若有）→ `getSession()` 恢复会话。
2. 未登录：显示「使用 WorkBuddy 登录」。
   `signInWithOAuth({ provider: 'workbuddy', redirectTo: 站点根 })` 返回 URL 后**同页跳转**；
   回调由 `handleWorkBuddyCallback()` 在路由守卫之前处理，成功后清除 URL 中的
   `code` / `state` / `provider`，保留应用自身参数。
3. 已登录但未激活：显示邀请码输入框。
   前端把邀请码做 SHA-256，调用数据库函数 `activate_invite(p_code_hash, p_owner_name)`，
   第二个参数是登录账号的昵称，写入 `activations.owner_name`。
4. 激活成功：服务端（数据库函数）写入 `activations`，并自动初始化 6 个预设分类。

### 邀请码为什么放在数据库函数里

- 邀请码只以 **SHA-256 哈希**存在 `invite_codes` 表，前端看不到明文。
- `activations` 表上有 BEFORE INSERT 触发器 `activations_check_code`：即使有人绕过界面直接写表，
  没有有效哈希也插不进激活记录。
- 连续 5 次错误后锁定 15 分钟，按 WorkBuddy 用户 ID 计数（`invite_attempts` 表），
  不是按 IP，因此换 IP 绕过不了；表为空时任何人无法激活（fail closed）。
- 函数均为 `SECURITY INVOKER`，`EXECUTE` 只授予 `authenticated`。

### 维护邀请码

云数据库无 `pgcrypto`，请在本地算好哈希：

```bash
printf '%s' '你的新邀请码' | sha256sum
```

然后用数据库管理工具执行：

```sql
INSERT INTO public.invite_codes (code_hash, note)
VALUES ('上一步得到的64位哈希', '备注');
```

当前已配置的哈希对应原邀请码：`team-2026`、`welcome-xyz`。
删除邀请码：`DELETE FROM public.invite_codes WHERE note = '备注';`（请谨慎）。

### 查看已激活用户

`activations` 表现已记录登录昵称（`owner_name`）：

```sql
SELECT a.owner_id, a.owner_name, a.activated_at, a.is_super_admin
FROM public.activations a
ORDER BY a.activated_at DESC;
```

### 超级管理员

**第一位完成激活（注册）的用户自动成为全应用超级管理员**。判定依据是 `app_admins` 表，
只有首位用户可以写入（`WITH CHECK (NOT EXISTS ...)`）；激活函数内部先检查该表是否为空，
再插入管理员记录，表主键 `owner_id` 与上述 RLS 策略共同保证不会产生第二位。
当前超级管理员：首位激活账号。

超级管理员登录后顶部会出现「🛡️ 管理」页签，包含三块功能：

1. **邀请码管理**：新增（自动生成 SHA-256 哈希）、删除。改动立即生效。
2. **用户管理**：查看全部已激活用户（昵称、ID、激活时间、管理员/禁用状态），禁用或解禁指定用户。
   管理员不能禁用自己（数据库策略层禁止 `owner_id = auth.uid()`）。
3. **全局待办分类**：增删改名称与颜色。新用户激活时自动获得这些分类作为预设；
   老用户可在「设置 → 待办分类」点「同步全局预设分类」补入缺少的分类。

**权限边界**：以上写操作全部由数据库 RLS 策略校验 `is_current_user_super_admin()`，
普通用户即使绕过界面直接调接口也会被拒绝（返回 42501 或空结果集）。前端的管理页签只是入口，
不是权限依据。管理员状态字段在 `activations.is_super_admin`，并有 BEFORE UPDATE 触发器防止普通用户篡改。

### 禁用 / 解禁某个用户

禁用开关在 `disabled_users` 表。**禁用判断写在数据库 RLS 策略里**，不只是前端隐藏页面——
被禁用用户的读写请求会被数据库直接过滤掉，绕过界面也拿不到任何数据。

```sql
-- 禁用（把 wb:xxx 换成实际 owner_id）
INSERT INTO public.disabled_users (owner_id, reason)
VALUES ('wb:xxx', '离职/违规，原因说明')
ON CONFLICT (owner_id) DO UPDATE
SET reason = EXCLUDED.reason, disabled_at = now();

-- 解禁
DELETE FROM public.disabled_users WHERE owner_id = 'wb:xxx';

-- 查看当前禁用名单及昵称
SELECT d.owner_id, a.owner_name, d.reason, d.disabled_at
FROM public.disabled_users d
LEFT JOIN public.activations a ON a.owner_id = d.owner_id
ORDER BY d.disabled_at DESC;
```

生效方式：被禁用用户**刷新页面**后即看到"账号已被禁用"提示；其已有会话下的读写会立即失败。
该表只授予 `authenticated` 只读自己记录的权限，写操作只能由管理员通过数据库工具执行。

### 部门同步提醒与定向同步

顶部通知铃铛是协作入口。纯静态前端没有推送通道，采用 **20 秒轮询 + 切回页面立即刷新**，
新通知会在铃铛上显示未读角标。

1. **同步到部门月历**：新建待办时勾选该项，创建成功后写入一条 `type='dept_new'` 的广播通知
   （`target_id = NULL`，所有已登录且未禁用的用户可见）。同事点击「回复『已知晓』」后写入
   `todo_acks`，发起人可在部门月历的待办详情里看到"已知晓"人数。
2. **指定同步给某位同事**：必须先勾选「同步到部门月历」，再从下拉里选择注册用户。
   创建时同时写入 `todo_shares`（`status='pending'`）和一条 `type='share_request'` 的定向通知，
   只有被指定的人和发起人可见。
   - 被指定人点「同意接收」：`todo_shares.status` 改为 `accepted`，该待办随即进入其个人待办、
     个人月历；因为原待办本身已同步部门月历，部门月历继续显示，并在条目上标注
     "张三 → 李四"的指定关系。该用户只有读权限，不能编辑或删除他人待办。
   - 被指定人点「拒绝接收」：`status` 改为 `rejected`，并立刻写一条 `type='share_result'`
     的通知给发起人（`target_id` 为发起人），发起人下次轮询（最多 20 秒）即可看到结果。

**权限边界**：通知的 `actor_id`、分享的 `from_id` 由数据库 RLS 强制等于 `auth.uid()`，
目标人只能把 `status` 从 `pending` 改成 `accepted/rejected`，触发器 `guard_notification_update`
与 `guard_todo_share_update` 禁止修改内容字段。被禁用用户的读写同样被 RLS 拦截。

### 超期提醒与「已完成」按钮

个人月历和部门月历的待办详情都支持这两项：

1. **超期未完成提醒**：页面刷新时扫描 `due_date < 今天且未完成` 的待办，由数据库函数
   `notify_todo_overdue(todo_id)` 每条待办每天最多发一次提示（`todo_notice_log` 去重）。
   - 仅同步部门月历：发一条全员可见的广播通知（`target_id = NULL`），发布人和其他注册用户都能看到。
   - 指定同步给某人：只给发布人和已同意接收的被指定用户各发一条定向通知，其他部门用户看不到。
2. **已完成按钮**：详情弹窗底部出现「✓ 已完成」，只有发布人或已同意接收的被指定用户可见。
   点击后更新 `is_done`，并由 `notify_todo_done(todo_id)` 按上述同样范围发布完成提示（全程只发一次）；
   个人月历和部门月历详情中的「状态」随即显示为「已完成」。

普通部门同事即使能在部门月历看到该待办，也不能点击完成按钮；数据库层 `todos_update`
虽允许已接受同步的目标人更新，但触发器 `guard_shared_todo_update` 只允许非发布人改 `is_done`，
改名、改日期、改分类等都会被拒绝。指定同步事项的第三方用户也不能触发其提醒函数。

## 四、云数据库结构

| 表 | 用途 | 隔离方式 |
|---|---|---|
| `categories` | 用户私有分类 | `owner_id = auth.uid()`，仅本人可读写 |
| `todos` | 待办；`sync_calendar = true` 的行对全员可读 | 本人、同步行、已接受定向同步的目标人可读；仅本人可写，已接受的目标人只能改完成状态 |
| `activations` | 是否已通过邀请码激活 | 仅本人可读写；插入受触发器校验 |
| `invite_codes` | 有效邀请码哈希 | 客户端只读哈希，无写权限 |
| `invite_attempts` | 按用户的失败次数与锁定时间 | 仅本人可读写 |
| `disabled_users` | 被禁用用户名单与原因 | 本人只读自己那条；管理员可读全部、可写入（不能禁用自己） |
| `app_admins` | 超级管理员名单（唯一权威来源） | 全员可读；仅首位激活用户可写入 |
| `global_categories` | 全局预设分类模板 | 全员可读；仅管理员可增删改 |
| `notifications` | 广播/定向通知，`status` 为 pending/accepted/rejected | 广播全员可读；定向仅目标人与发起人可读；仅发起人可插入/删除 |
| `notification_reads` | 通知已读记录 | `reader_id = auth.uid()`，仅本人可写 |
| `todo_shares` | 定向同步关系与同意/拒绝状态 | 发起人可插入/删除；目标人只能改状态；已接受的记录全员可读 |
| `todo_acks` | 部门同步事项的"已知晓"回执 | 全员可读；本人只能插入/删除自己的回执 |
| `todo_notice_log` | 超期/完成通知的去重日志 | 全员可读；仅本人可插入，主键保证每类提醒不重复 |

除 `invite_codes` 目录表外，各表的 RLS 策略均带有 `NOT public.is_user_disabled()`：
一旦用户进入禁用名单，其所有业务数据读写都被数据库层拦截。
`anon` 角色在上述表上的权限已全部回收；未登录用户无法直接读取部门月历数据。

## 五、与原版本的功能对应

| 原 Flask 接口 | 云服务版实现 |
|---|---|
| `/api/login`、`/api/register` | WorkBuddy 账号登录 + 首次登录邀请码激活 |
| `/api/session` | `cloud.auth.getSession()` |
| `/api/categories/*` | `cloud.database.from('categories')` CRUD |
| `/api/todos/*` | `cloud.database.from('todos')` CRUD |
| `/api/todos/<id>/toggle` | 前端更新 `is_done`，循环待办再插入下一轮 |
| `/api/calendar` | 查询 `sync_calendar = true` 的全部行 |
| `/api/my_calendar` | 从本人待办本地派生 |
| `/api/reminders`、`/api/stats` | 由已加载的本人待办在浏览器端计算 |
| `/api/export` | 浏览器端生成带 BOM 的 CSV 并下载 |
| `/api/password` | 账号密码由 WorkBuddy 统一管理，应用内不再提供 |
| `/api/account/delete` | 改为「清空我的数据」（删除本人待办/分类/激活记录） |

## 六、已知边界

- WorkBuddy OAuth 只在**已发布的 HTTPS 域名**下可用，本地 `localhost` 无法完成真实登录回调（平台限制）。
- 个人月历、统计、提醒、CSV 导出在浏览器端计算，数据量大时受前端性能限制。
- 主题偏好仍保存在本机 `localStorage`，不随账号跨设备同步。
- 协作通知为 20 秒轮询，不是实时推送；页面上最多有约 20 秒延迟。
- 原 `在线版/` 目录保留作为 Flask 架构参考，不再作为发布目标。


# 团队待办管理系统 · 在线版

这是适配「WorkBuddy 应用发布（单端口 HTTP 服务）」的在线运行版本，由源码目录改造而来。功能与源码版完全一致，仅在做发布适配时调整了启动与配置机制。

## 目录结构

```
在线版/
├── app.py              # Flask 后端：全部 API、建表、业务逻辑
├── requirements.txt    # 依赖：flask、flask-cors
├── .gitignore          # 排除运行时数据库与密钥
├── README.md           # 本说明
├── templates/
│   ├── index.html      # 主页面：待办 / 个人月历 / 部门月历 / 设置
│   └── login.html      # 登录 / 注册页
└── static/
    ├── app.js          # 前端主逻辑
    └── style.css       # 样式与 4 套主题
```

## 启动

```bash
pip install -r requirements.txt
python app.py
```

默认监听 `0.0.0.0:5001`。前端无构建步骤，改完刷新即生效。

## 环境变量

| 变量 | 说明 | 默认值 |
|---|---|---|
| `PORT` | 服务监听端口，部署平台会自动注入 | `5001` |
| `TODO_SECRET_KEY` | Session 签名密钥。生产环境建议显式设置；未设置时首次启动会自动生成并写入同目录的 `.secret_key` 文件持久化，重启不掉登录 | 自动生成 |
| `TODO_COOKIE_SECURE` | 整条链路均为 HTTPS 时设为 `1`/`true`/`yes` 以开启 Secure Cookie；本地 http 调试请保持关闭 | 关闭 |
| `TODO_INVITE_CODES` | 邀请码，英文逗号分隔；仅当 `invite_codes.txt` 不存在或为空时生效 | 见配置文件 |

发布平台配置建议：

```json
{
  "language": "python",
  "installCmd": "pip install -r requirements.txt",
  "startCmd": "python app.py"
}
```

## 运行时数据

以下文件均为**运行时自动生成**，首次启动前不存在、不随代码分发：

- `todo.db`：SQLite 数据库（含 WAL 副档 `todo.db-wal`、`todo.db-shm`）；
- `.secret_key`：Session 签名密钥。

删除 `todo.db` 后重启即为全新空库。

## 改造要点（相对源码版）

1. 端口由硬编码 `5001` 改为读取 `PORT` 环境变量；
2. 移除启动异常分支的 `input()` 交互，避免无人值守环境挂起；
3. `init_db()` 提升为模块加载时执行，任意 WSGI / 直接启动方式均可建表；
4. Session 密钥支持环境变量 + 文件持久化，重启保持登录态；
5. CORS 来源白名单由 `*` 收紧为空（同源部署无需跨域）；
6. Cookie 增加 `SameSite=Lax`，`Secure` 由显式开关控制；
7. 修复 `add_category()` 中对数据库文件路径误用 `os.listdir()` 的问题；
8. 注册增加邀请码校验：表单新增邀请码输入，服务端在写库前验证，支持多个有效码配置，连续 5 次错误锁定 15 分钟。

## 注册邀请码

- 有效邀请码在 `invite_codes.txt` 中维护，**每行一个**，`#` 开头的行与空行忽略；修改后无需重启，下次注册即生效。
- 也可用环境变量 `TODO_INVITE_CODES`（英文逗号分隔）配置，但优先级低于配置文件。
- 两者都为空时**禁止一切注册**（fail closed），请至少保留一个有效码。
- 空值、无效码、多次失败均有清晰错误提示；同一 IP 连续 5 次无效尝试将被锁定 15 分钟，期间即使邀请码正确也无法注册。

## 已知限制

- SQLite 为单文件数据库，适合小规模团队；数据持久性以部署环境实际表现为准，建议定期用「导出 CSV」备份。
