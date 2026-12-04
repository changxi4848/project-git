# 项目Git · 本地 Agent 上传/下载 skill

让本地 agent（WorkBuddy / 千问办公 / Codex 等）把任务产出传进团队的项目Git，或从项目Git 拉取资料。
**只开两个能力：上传、下载。** 建卡、分类、归档由服务器端的项目Git AI 完成。

## 前置：一次性配置

在项目Git 网页「我的账号 → 接入本地 Agent」生成令牌（可编辑/管理员才能上传；只读账号只能下载）。

```bash
node scripts/pg.js config set --server http://<服务器地址>:<端口> --token pg_xxx [--agent codex]
```

配置保存在 `~/.projectgit/config.json`（含令牌，勿提交到仓库）。

## 命令

```bash
node scripts/pg.js me                       # 当前账号 / 权限
node scripts/pg.js repos                    # 我有权限的仓库
node scripts/pg.js ls <仓库> [路径]          # 目录树
node scripts/pg.js pull <仓库> [路径] -o ./dir [--since 2026-12-01]
node scripts/pg.js upload <目录> --repo <仓库名或提示> --title "标题" --note "说明" --yes
node scripts/pg.js status <taskId>          # 查看处理回执
```

## 上传约定（必须遵守）

1. **先让用户确认**：不带 `--yes` 时只打印将要上传的文件清单并退出，**不会上传**。用户明确同意后才能加 `--yes`。
2. 上传目录里的文件会原样保留相对路径；自动跳过：`.git/`、`node_modules/`、`.env`、`*.key`、`*.pem`、`id_rsa*`、`.pgignore` 中列出的文件、以及 >50MB 单文件。
3. `--title` 写这批文件是什么；`--note` 写希望放到哪个仓库、怎么整理（服务器 AI 会参考）。
4. `--repo` 是项目名或近似提示，服务器匹配不到时会转人工确认，不会乱塞。

## 回执状态

```
queued / processing → 已收到，服务器整理中
done                → 已归档并建卡（message 里写明去了哪个文件夹）
needs_review        → 仓库匹配不确定，需要到网页确认
failed              → 失败，message 说明原因
```

## 安全

- 令牌只在本机配置文件里，不上传、不写进 manifest；
- 令牌可在网页随时撤销；
- 只能访问团队内资料；只读账号无法上传。
