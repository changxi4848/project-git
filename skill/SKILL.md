---
name: project-git
description: 把任务产出上传到团队的项目Git，或从项目Git 拉取仓库资料/目录树/文件。当用户说“传到项目Git”“上传到项目Git”“把结果同步到项目Git”“拉取项目资料”“看看项目里有什么文件”时使用。
---

# 项目Git

团队知识库「项目Git」的本地 agent 接入。只做两件事：**上传**、**下载**。

## 首次配置

用户需先在项目Git 网页「我的账号 → 衔接本地 Agent」生成令牌，然后执行：

```bash
node scripts/pg.js config set --server http://<服务器>:<端口> --token pg_xxx --agent <你的名字>
```

## 常用操作

```bash
node scripts/pg.js me                       # 确认账号与权限
node scripts/pg.js repos                    # 列出仓库
node scripts/pg.js ls <仓库> [路径]          # 看目录结构
node scripts/pg.js pull <仓库> [路径] -o ./dir
node scripts/pg.js upload ./out --repo <仓库名> --title "这批是什么" --note "希望放哪、怎么整理"
node scripts/pg.js sync <目录> --repo <仓库名> --note "日常更新"     # 只传新增/改过的文件
node scripts/pg.js import <历史项目目录> --repo <仓库名>             # 已有项目历史一次性导入（卡片日期按文件修改时间）
node scripts/pg.js status <taskId>          # 查看处理回执
```

## 必须遵守

1. **上传前先给用户看清单**：不带 `--yes` 运行一次，列出将上传的文件、跳过的敏感文件，然后问用户是否确认。
2. 用户明确同意后，才加 `--yes` 执行。
3. 说明（`--title` / `--note`）写清楚：这批文件是什么、属于哪个项目、希望怎么整理——服务器的 AI 会据此归档。
4. 不要上传密码、密钥、`.env`（脚本会自动跳过，但也不要主动要求上传）。

## 上传 / 同步 / 导入的区别

- `upload`：一次性把这批文件交上去，每个文件都会新建一张卡片；
- `sync`：日常更新用，先对比服务器上的文件，只上传新增或改过的；同名文件会更新原文件的版本，不会重复建卡；
- `import`：把已有项目目录整包作为"历史"导入，卡片日期取文件修改时间，时间轴能还原历史顺序。

## 回执

```
done         已归档（message 告诉你去了哪个文件夹、建了什么卡）
needs_review 仓库匹配不确定，需要用户到网页确认
failed       失败，message 是原因
```

把 `message` 原样转述给用户，不要自己编造结果。
