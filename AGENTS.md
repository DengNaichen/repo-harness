<!-- repo-harness:managed -->
# AGENTS.md

本文件是 `repo-harness` 的唯一仓库级 Agent 入口（`CLAUDE.md` 与 `GEMINI.md` 为指向本文件的 symlink）。

## 多 Agent 并发两道防线

### 第一道防线：Worktree 与运行时隔离
- **唯一长期分支**：`main` 只通过 PR（优先经 GitHub Merge Queue）修改；主 checkout 保持在干净的 `main`。
- **Worktree 统一收拢**：所有功能分支 worktree 放在 `<主 checkout>/.worktrees/<branch-slug>`，统一通过 [git-workflow](.agents/skills/git-workflow/SKILL.md) 管理：
  - 创建：`.agents/skills/git-workflow/scripts/new-worktree <type>/<short-name>`
  - 初始化：`.agents/skills/git-workflow/scripts/setup-worktree --if-needed`
  - 回收：`.agents/skills/git-workflow/scripts/finish-branch <branch> --dry-run` 核对后执行
- **运行时隔离（mode: `none`）**：次级 worktree 由 `.agents/skills/git-workflow/scripts/worktree-runtime.mjs` 自动派生独占端口槽位、数据目录与 Docker 项目标识，不共享端口、不复制明文密钥。

### 第二道防线：共享契约只读 + 写路径边界 + Merge Queue
1. **Shared Contract 先冻结**：共享契约路径（`contracts/**`）在并行开发期间默认**只读**。跨模块改动若触及契约，必须先单独提 Contract PR（`AGENT_SCOPE=contracts`）合入 `main`，再解锁并行子任务。
2. **Ownership Boundaries 硬门禁**：所有权唯一事实源在 [`.agents/ownership.json`](.agents/ownership.json)（自动渲染 [`.github/CODEOWNERS`](.github/CODEOWNERS)）。并行 worker 启动时设置 `AGENT_SCOPE=<domain>`，Claude/Codex `PreToolUse` hook 与 `.githooks/pre-commit` 会机械拦截越界写入。
3. **Merge Queue 串行合流**：GitHub Actions（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）同时监听 `pull_request`、`merge_group` 与 `push: main`，汇总为单一必过门禁 **`CI Result`**。如为 GitHub Free 私有仓无法启用 Merge Queue，改用 `finish-branch --merge-serialized <pr>` 在最新 `origin/main` 上 rebase 并验绿后合并。

## 技术栈与架构分层检查

| Stack | 目录 | 架构边界检查 |
| --- | --- | --- |
| `ts` | `.` | `node scripts/check-architecture-ts.mjs` |

分层规则声明于 [`.agents/arch-rules.json`](.agents/arch-rules.json)。

## 目录归属（Domains）

- `app`: `src/**`, `tests/**`, `package.json`, `tsconfig*.json`
- `infra`: `.github/**`, `.githooks/**`, `.agents/**`, `.claude/**`, `.codex/**`, `.cursor/**`, `scripts/**`, `docker/**`, `docker-compose*.yml`, `Makefile`
- `docs`: `docs/**`, `README.md`, `ROADMAP.md`, `AGENTS.md`

## 常用验证命令

```sh
node scripts/validate-harness.mjs
node scripts/render-codeowners.mjs --check
node scripts/write-scope-guard.mjs --self-test
```

## 协作 Skills

- 分支、worktree 与清理：[git-workflow](.agents/skills/git-workflow/SKILL.md)
- Issue 建单、认领与关单：[github-issue](.agents/skills/github-issue/SKILL.md)
- 多 Agent 并行编排（契约先行 + Scope 锁权 + Merge Queue）：[orchestration](.agents/skills/orchestration/SKILL.md)
