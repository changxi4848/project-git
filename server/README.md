# 项目Git · 团队版（Web）

零外部依赖：Node 自带 `node:sqlite` 与 `http`，`node server/index.js` 直接跑。

## 启动

```bash
node server/index.js                 # http://127.0.0.1:8787
PG_WEB_HOST=0.0.0.0 node server/index.js   # 让同事访问（内网）
```

首次启动自动从桌面版 `data/state.json` + `data/resources.json` 导入，并创建管理员：

```
⚠ 已创建管理员：admin@local / <随机密码>
```

密码可用环境变量固定：`PG_ADMIN_PASSWORD=你的密码 node server/index.js`。

## 账号与角色

| 角色 | 能做什么 |
|---|---|
| `admin` | 看、改、删、管成员、删项目 |
| `editor` | 看、改、删条目、上传材料 |
| `viewer` | 只看、只问 |

登录页在 `/`（未登录时显示）。管理员在 `POST /api/users` 里加人。

## 接口

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/api/login` | 公开 | `{email,password}`，发 HttpOnly Cookie |
| GET | `/api/me` | 公开 | 当前用户（未登录返回 null） |
| POST | `/api/logout` | 登录 | 清会话 |
| GET | `/api/state` | 登录 | 全量项目/节点/关系 |
| GET | `/api/tree?project=` | 登录 | 单项目树 |
| POST | `/api/nodes` | editor+ | 新建/覆盖节点（带 `version` 校验） |
| PATCH | `/api/nodes/:id` | editor+ | `{patch,version}`；版本不符返回 **409** |
| DELETE | `/api/nodes/:id` | editor+ | 删除节点与其关系 |
| POST | `/api/projects` | editor+ | 新建项目 |
| DELETE | `/api/projects/:id` | admin | 删项目 |
| GET | `/api/users` | admin | 成员列表 |
| POST | `/api/users` | admin | 加人 `{email,name,role,password}` |
| PATCH | `/api/users/:id` | admin | 改角色 `{role}` |
| DELETE | `/api/users/:id` | admin | 删人（至少留一个管理员） |
| GET | `/api/audit?project=` | 登录 | 操作记录（谁、何时、改了什么） |
| POST | `/api/upload?name=&project=` | editor+ | 上传文件（≤30MB），落 `server/data/files` |
| GET | `/api/file/:resourceId` | 登录 | 下载/预览文件 |
| GET | `/api/open?node=` | 登录 | 打开该条目的出处（302 到文件） |
| GET | `/api/export/:projectId` | 登录 | 固定模板 Markdown（`?format=json` / `?download=1`） |
| POST | `/api/ask` | 登录 | 问答 `{q}` |
| GET | `/api/search?q=` | 登录 | 检索 |
| GET | `/api/resources` `/api/refs` `/api/coverage` | 登录 | 资源清单/引用/覆盖率 |

## 版本冲突

每条记录带 `version`。编辑时把读到的版本号一起提交：

- 版本一致 → 版本 +1，写入审计；
- 版本不一致 → **409**，返回当前内容，前端提示"这条记录已被别人修改"。

## 审计

每次写操作落一行：`at / user_name / action / project_id / node_id / before / after`。
查询：`GET /api/audit?project=p_tourbox`。

## 目录

```
server/
  index.js   HTTP 服务、路由、静态托管、前端垫片
  db.js      SQLite 建表 / 导入 / 节点与审计读写
  auth.js    scrypt 密码、会话、角色
  data/app.db        数据库（自动生成）
  data/files/        上传的文件
```

## 复用

`desktop/qa.js`（问答）、`desktop/export-template.js`（导出模板）、`desktop/engine.js`（检索）、
`desktop/web/*`（整个前端）**原样复用**；前端通过 `/__pg_shim.js` 把 `window.api.*` 映射成 HTTP。



## 权限矩阵

| 功能 | admin | editor | viewer |
|---|---|---|---|
| 看树 / 看资源 / 看覆盖率 | ✅ | ✅ | ✅ |
| 提问、搜索、预览原文、导出 | ✅ | ✅ | ✅ |
| 新建项目 | ✅ | ✅ | ❌ |
| 添加 / 修改 / 删除节点 | ✅ | ✅ | ❌ |
| 上传文件并挂载 | ✅ | ✅ | ❌ |
| 查看操作记录 | ✅ | ✅ | ❌ |
| 成员管理（加人/改角色/删人） | ✅ | ❌ | ❌ |
| 删除项目 | ✅ | ❌ | ❌ |
| 从桌面版重新导入 | ✅ | ❌ | ❌ |

两层落实：

1. **服务端强制**（最终裁决）：每个写接口先查角色，越权返回 403；
2. **前端隐藏**（减少误点）：`PGPerm.can(动作)` 决定左栏入口与编辑区是否出现——
   viewer 看不到「操作记录 / 成员 / ＋新建」，详情里也没有编辑区。

## 权限矩阵

## 在线预览

| 格式 | 方式 |
|---|---|
| Markdown | 服务端渲染成 HTML（marked） |
| PDF | 浏览器内嵌 iframe |
| Word (.docx) | mammoth 转 HTML（保留标题、表格、列表） |
| 图片 / 文本 / JSON / CSV | 直接展示 |

入口：`/viewer.html?id=<resourceId>`；从条目点「在应用内打开」会经 `/api/view?node=` 302 过去。

## 与桌面版同步

- 首次启动自动导入 `data/state.json`；
- 之后桌面版有新内容：管理员 → 成员页 →「从桌面版重新导入」（`POST /api/admin/reimport`，按 id 覆盖节点，不动成员与审计）。


## 测试

```bash
node --test server/test/api.test.mjs     # 接口：权限/版本/审计/回滚/未读/上传（14 条）
node --test server/test/sync.test.mjs    # 同步：差异/选择性应用/资源导入/冲突策略（6 条）
```

会起一个**独立数据目录 + 独立端口**的实例（`PG_DATA_DIR` 指向临时目录），跑完自动删除，不碰正式数据。
同步测试用 `PG_DESKTOP_DIR` 指向临时目录，模拟一份「桌面版数据」，不碰仓库里的真实文件。

接口测试当前覆盖：未登录 401、登录、错误密码、建/改节点与版本 +1、版本冲突 409、只读 403、审计前后值、
回滚预览与回滚、未读计数（含首登基线）、导出模板、上传下载一致性。


### 布局回归

```bash
node tools/test-layout.js            # 手写样本 10 条不变量
node tools/test-layout-fuzz.js 200   # 真实项目 + 200 随机变体，8 条不变量
node tools/test-layout-visual.js 200 # 连线是否穿卡、标签是否压卡
```

结论（2026-12-02 实测）：**结构正常的数据 0 问题**；若父节点日期晚于子节点，
连线会往回折——接口会在返回里带 `warning` 字段，界面用橙色文字提示，不阻断保存。

## 视觉一致性

## 调试开关

| 开关 | 用途 |
|---|---|
| `?debug=1` | 左下角显示诊断（items、cam、canvas 尺寸、绘制张数） |
| `?log=1` | 把前端错误/绘制信息回传 `server/data/client.log`（需 `PG_DEV_LOGIN=1`） |
| `?bench=3000` | 用合成数据压测布局与绘制（不读库，不需要登录） |
| `?token=<会话>` | 仅开发模式：无头浏览器带会话访问，便于截图 |

> 注意：**无头 Chrome 截图对 canvas 不可靠**——同一份代码，画布像素校验（`pngLen` 与 `nonBgRatio` 四次完全一致）
> 证明画了内容，但截图可能捕获到空白帧。判断"页面是否真的渲染"请看 `?log=1` 里的 `canvas` 记录，不要只看截图。

## 测试


## 运维

| 功能 | 入口 | 说明 |
|---|---|---|
| 健康检查 | `GET /api/health` | 免登录，返回 pid / 运行时长 / 库大小 / 内存 |
| 启停 | `server/启动.vbs` / `server/停止.vbs` | 双击即可；启动会先探测，已在运行就不再起第二个；停止按 `server/data/server.pid` 精确停 |
| 每日备份 | 自动 | 启动时做一次，保留最近 7 份，数据库 + 上传文件各一份快照 |
| 手动备份 | 成员页「立即备份」/ `POST /api/admin/backup` | 生成 `manual-*.db` 与 `files-*` |
| 校验备份 | 成员页「校验」/ `node tools/verify-backup.js --list` | `PRAGMA integrity_check` + 关键表计数 |
| 恢复 | 成员页「恢复」→ 重启 | 先预演（丢失/找回/改回各多少条）→ 标记 → 重启时生效，覆盖前另存当前库 |
| 恢复前存档 | 自动 | 每次恢复前留 `app.db.before-restore-*`，也出现在备份列表里，可再恢复回去 |
| 存储占用 | 成员页 | 数据库 / 备份 / 存档 / 上传文件分别统计，超 200MB 提醒（`PG_STORAGE_WARN_MB`） |
| 压缩数据库 | 成员页「压缩数据库」/ `POST /api/admin/vacuum` | WAL checkpoint + VACUUM，实测 5.8MB → 240KB |
| 打包导出 | 左栏「打包导出」/ `GET /api/export/:id?bundle=1` | zip：README + 项目 md + project.json + manifest + files/；可选 `&referenced=1` 只打已引用文件 |
| 导出前预检 | `GET /api/export-check?project=` | 列出服务器上找不到的原文文件 |

恢复命令行（服务未运行时）：

```bash
node tools/restore-backup.js --list
node tools/restore-backup.js --file app-20261202.db [--with-files]
```

## 测试总览

```bash
node --test server/test/api.test.mjs    # 27 条：权限/版本冲突/审计/回滚/未读/搜索/待归类/上传/备份/恢复/存储/压缩/导出
node --test server/test/sync.test.mjs   # 9 条：差异/选择性应用/资源导入/冲突策略/替换迁移/预演/回执
node tools/test-layout.js               # 布局不变量 10 条
node tools/test-layout-fuzz.js 200      # 真实项目 + 200 变体
node tools/test-layout-visual.js 200    # 连线穿卡 / 标签压卡
node tools/test-visible.js              # 视口裁剪判定
node tools/perf-big.js 3000             # 大项目布局压测（跑完自动清理）
```

## 已知边界


- 没有邮件邀请、没有找回密码（管理员直接重置需手工改库）；
- 没有文件版本历史 UI（数据库里有 `revisions` 字段，页面只显示当前版本）；
- 预览：Markdown/PDF/图片由浏览器直接渲染，Word 暂不支持在线预览（可下载）；
- 桌面版与团队版目前是"导入一次"，还没做双向同步。
