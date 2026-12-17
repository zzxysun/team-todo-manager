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
