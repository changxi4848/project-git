# 项目Git Skill（本地 Agent 接入）

把**项目Git 团队版**接到你日常用的本地 agent（WorkBuddy / 千问办公 / Codex / Claude Code 等）。
装好之后，agent 就能：

- **上传**：把任务产出的文件打包上传到团队的项目Git，由服务器端整理归档；
- **下载**：拉取仓库里的目录树、单个文件、整包资料。

只开「上传 + 下载」两类接口，建卡、分类、归档由项目Git 服务器的 AI 完成。

## 安装（最简单的方式）

**把这个地址贴给你的 agent，让它在全局安装这个 skill：**

```
https://github.com/changxi4848/project-git-skill
```

例如对它说：

> 把这个 skill 装到全局：https://github.com/changxi4848/project-git-skill

也可以手动安装：把本仓库放到你所用 agent 的全局 skills 目录（不同 agent 目录名不同，如
`~/.claude/skills/project-git`、`~/.codex/skills/project-git`），确保 `SKILL.md` 在该目录下。

## 配置（每个成员一次）

在项目Git 网页「我的账号 → 衔接本地 Agent」生成令牌（可编辑/管理员才能上传；只读账号只能下载），
把生成的一行命令在本地执行：

```bash
node scripts/pg.js config set --server http://<服务器地址>:<端口> --token pg_xxx --agent codex
```

令牌保存在 `~/.projectgit/config.json`，不会上传到任何地方。

## 命令

```bash
node scripts/pg.js me                  # 当前账号/权限
node scripts/pg.js repos               # 可访问的仓库
node scripts/pg.js ls <仓库> [路径]     # 目录树
node scripts/pg.js pull <仓库> [路径] -o ./dir
node scripts/pg.js upload <目录> --repo <仓库> --title "标题" --note "说明" --yes
node scripts/pg.js sync <目录> --repo <仓库>          # 日常增量同步
node scripts/pg.js import <历史项目目录> --repo <仓库>  # 历史项目导入
node scripts/pg.js status <taskId>
```

`upload` 不带 `--yes` 时只打印清单、不上传；**必须让用户确认后再加 `--yes`**。

自动跳过 `.env`、密钥、`>50MB` 文件、`.git/`、`node_modules/`。上传后文件先落在仓库
`00_收件箱/<任务号>/`，由服务器整理归档。

## 目录

```
SKILL.md          给 agent 读的技能说明
scripts/pg.js     零依赖 CLI（Node 18+）
```
