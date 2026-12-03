---
name: git-workflow
description: 管理本仓库的分支、.worktrees/ 隔离工作区、运行时端口槽位、Git Hooks、Conventional Commits、GitHub PR、Merge Queue 与合并后回收。
---
<!-- repo-harness:managed -->

# Git Workflow

## 1. 分支与基线

- `main` 是唯一长期分支，不直接在 `main` 开发或直推。
- 分支命名：`<type>/<short-name>`（`feat/`、`fix/`、`refactor/`、`docs/`、`chore/`、`test/`、`contract/`），全小写、连字符分隔。
- 一次独立交付对应一个分支、一个 PR，合并后即回收、不复用。

## 2. Worktree 与运行时隔离

- 所有功能 worktree 统一创建在 `<主 checkout>/.worktrees/<branch-slug>`：

```sh
.agents/skills/git-workflow/scripts/new-worktree feat/my-change
```

- `new-worktree` 会刷新基线 ref、以 `--no-track` 建分支，并自动运行 `setup-worktree --if-needed`：
  - 配置仓库共享 `core.hooksPath=.githooks`
  - 运行 `worktree-runtime.mjs setup`（当前模式：`none`）生成独占槽位与 `.env.worktree`（权限 `0600`）
- 查看当前 worktree 运行时分配：

```sh
node .agents/skills/git-workflow/scripts/worktree-runtime.mjs info
```

## 3. 提交与 PR

- 提交信息遵循 Conventional Commits：`<type>(<scope>): <subject>`（首行 ≤ 72 字符）。
- 逐文件 `git add <path>`，禁止 `git add -A` / `git add .`。
- **「开 PR」与「合并」是两次独立授权**；仅要求开 PR 时交付链接后停止。
- 开启 GitHub Merge Queue 的仓库：审查与 `CI Result` 通过后入队合并（`gh pr merge <id> --squash --auto`）。
- GitHub Free 私有仓（无 Merge Queue）：合并前使用串行化兜底命令在最新 `origin/main` 上 rebase 并验绿：

```sh
.agents/skills/git-workflow/scripts/finish-branch --merge-serialized <pr-number>
```

## 4. 合并后回收

在干净的主 checkout 核对并回收：

```sh
.agents/skills/git-workflow/scripts/finish-branch <branch> --dry-run
.agents/skills/git-workflow/scripts/finish-branch <branch>
```

若宿主已提前删除目录且使用 Docker 模式，可清理孤儿容器/卷：

```sh
node .agents/skills/git-workflow/scripts/worktree-runtime.mjs gc
```
