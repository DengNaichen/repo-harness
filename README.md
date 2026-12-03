# repo-harness

GitHub 多 Agent 并发工程护栏初始化插件，适配 **Claude Code**、**Codex**、**Antigravity (`agy`)** 与 **Cursor**，支持 **Python**、**TypeScript**、**Go**（单栈与 Monorepo）。

用一条命令给空仓库或新建 GitHub 仓库同时立起多 Agent 并行开发的两道防线：

1. **第一道防线 — Worktree 与运行时隔离**
   - 统一把功能分支收拢在 `.worktrees/<branch-slug>`（`new-worktree` / `setup-worktree` / `finish-branch`）；
   - `worktree-runtime.mjs` 为每个次级 worktree 派生稳定 `worktree-id` 和独占槽位（`1..999`），自动分配独立端口（`API_PORT`、`WEB_PORT`、`POSTGRES_PORT`）、独立 `DATA_DIR`、Docker Compose 项目名与 owner labels，支持一键回收与孤儿 GC；
   - 自动接入 Claude Code（`SessionStart` / `PreToolUse` / `WorktreeRemove`）、Codex（`environment.toml` / `hooks.json`）、Cursor（`worktrees.json`）。
2. **第二道防线 — 共享契约只读 + 写边界硬锁 + Merge Queue 串行合流**
   - **Shared Contract 只读区**：在 `.agents/ownership.json` 声明 `contracts` 与各 `domains`，自动渲染 `.github/CODEOWNERS` 并校验零漂移；
   - **Write-Scope Guard 机械拦截**：并行 worker 注入 `AGENT_SCOPE=<domain>` 时，`scripts/write-scope-guard.mjs` 同时挂在 `PreToolUse` hook 与 `.githooks/pre-commit`，直接拒绝越界写入和未授权的契约修改（改契约须先走 `AGENT_SCOPE=contracts` 的前置 PR）；
   - **架构分层静态检查**：按栈生成零外部依赖的边界检查器（Python AST、TypeScript import 扫描、Go `go list`），规则统一写在 `.agents/arch-rules.json`；
   - **GitHub Merge Queue CI**：`.github/workflows/ci.yml` 同时监听 `pull_request`、`merge_group`、`push: main`，经 `scripts/ci-changes.py` 按改动路由并在唯一聚合门禁 **`CI Result`** 收口；
   - **一键远端配置 + 三级平台自动适配**：`repo-harness github` 通过 `gh api` 自动探测并适配仓库档位：
     - **Tier 1 (`native-merge-queue`)**：Organization Public / Team / Enterprise 仓 → 启用 `main` Ruleset + 原生 **Merge Queue**（`SQUASH` / `ALLGREEN`）+ 必过 `CI Result`；
     - **Tier 2 (`native-strict-pr`)**：个人 Public / Pro 仓（GitHub Merge Queue 仅限 Org）→ 启用 `main` Ruleset + 服务端强制分支与最新 `main` 同步（`strict_required_status_checks_policy`）+ 必过 `CI Result`；
     - **Tier 3 (`local-guard`)**：GitHub Free 私有仓 → 自动降级为 `.githooks/pre-push` + `finish-branch --merge-serialized <pr>` 本地串行合流兜底。

---

## 安装

### 作为 Agent 插件安装

| 工具 | 安装命令 |
| --- | --- |
| Claude Code | `/plugin marketplace add DengNaichen/repo-harness`，再 `/plugin install repo-harness@repo-harness` |
| Codex | `codex plugin marketplace add DengNaichen/repo-harness`，再 `codex plugin add repo-harness@repo-harness` |
| Antigravity (`agy`) | `agy plugin install https://github.com/DengNaichen/repo-harness` |
| Cursor | `git clone https://github.com/DengNaichen/repo-harness ~/.cursor/plugins/local/repo-harness`，然后 Reload Window |

### 作为本地 CLI 使用（Node.js >= 20，零外部依赖）

```sh
git clone https://github.com/DengNaichen/repo-harness ~/Developer/repo-harness
ln -s ~/Developer/repo-harness/bin/repo-harness ~/.local/bin/repo-harness
```

---

## 快速上手

### 1. 初始化单栈仓库（Python / TypeScript / Go）

```sh
# Python 项目
repo-harness init /path/to/my-py-repo --stacks python --runtime ports --git-init

# TypeScript 项目
repo-harness init /path/to/my-ts-repo --stacks ts --runtime ports --git-init

# Go 项目
repo-harness init /path/to/my-go-repo --stacks go --runtime ports --git-init
```

### 2. 初始化多栈 Monorepo（含 Docker 运行时隔离）

```sh
repo-harness init /path/to/my-app \
  --stacks go,ts \
  --dirs go=backend,ts=frontend \
  --runtime docker \
  --owner @DengNaichen \
  --git-init
```

### 3. 本地自检与远端 GitHub Ruleset / Merge Queue 配置

```sh
# 激活仓库共享 Git hooks
git -C /path/to/my-app config core.hooksPath .githooks

# 验证入口、CODEOWNERS 一致性、写边界守卫、hooks 语法、CI 路由与架构检查
repo-harness verify /path/to/my-app

# 预览并应用远端 GitHub Ruleset + Merge Queue + Labels
repo-harness github /path/to/my-app --dry-run
repo-harness github /path/to/my-app
```

### 4. 仓库演进后的增量同步（`sync`）

当仓库陆续长出新服务/子包（如新增 `cli/go.mod`、`worker/pyproject.toml`、`contracts/openapi.yaml`）或插件发新版时：

```sh
# 1. 只读预览：扫描真实模块、契约、循环/越界依赖、受管文件升级与远端 Ruleset 漂移
repo-harness sync /path/to/my-app --dry-run --check-github

# 2. 安全增量落地（保留手工定制的 owner、customEdges 与本地改过的受管文件）
repo-harness sync /path/to/my-app --apply [--upgrade] [--ratchet-baseline] [--fix-github]

# 3. CI 零漂移门禁（有未登记模块、漂移或架构违规时退出非零）
repo-harness sync /path/to/my-app --check
```

`sync --dry-run` 也可以直接对**尚未初始化的老仓库**只读运行，输出模块拓扑、契约发现、依赖图与 onboarding 建议命令，零副作用。

---

## 并行多 Agent 日常用法

```sh
# 1. 若任务涉及共享契约，先开 Contract PR 合入 main
wt_contract=$(.agents/skills/git-workflow/scripts/new-worktree contract/add-user-field)
# 在 $wt_contract 中设置 AGENT_SCOPE=contracts 修改 contracts/** 并提 PR 入 Merge Queue

# 2. 契约合入后，并行创建隔离 worktree 并按域锁死写权限
wt_be=$(.agents/skills/git-workflow/scripts/new-worktree feat/101-backend)
wt_fe=$(.agents/skills/git-workflow/scripts/new-worktree feat/102-frontend)

# Worker A（后端）：AGENT_SCOPE=backend  -> 越界改 frontend/ 或 contracts/ 会被 hook 直接拦截
# Worker B（前端）：AGENT_SCOPE=frontend -> 越界改 backend/ 或 contracts/ 会被 hook 直接拦截
```

---

## 生成文件一览

| 类别 | 生成文件 |
| --- | --- |
| 入口与清单 | `AGENTS.md`、`CLAUDE.md`（symlink）、`GEMINI.md`（symlink）、`.agents/harness.json`、`.gitignore` |
| Worktree 与运行时 | `.agents/skills/git-workflow/{SKILL.md,scripts/{new-worktree,setup-worktree,finish-branch,worktree-runtime.mjs}}`、可选 `docker-compose.worktree.yml` |
| 宿主集成 | `.claude/{settings.json,skills}`、`.codex/{environments/environment.toml,hooks.json}`、`.cursor/worktrees.json` |
| 契约与写边界 | `.agents/ownership.json`、`.github/CODEOWNERS`、`scripts/render-codeowners.mjs`、`scripts/write-scope-guard.mjs` |
| 架构与自检 | `.agents/arch-rules.json`、`scripts/check-architecture-{py.py,ts.mjs,go.py}`、`scripts/validate-harness.mjs` |
| Git Hooks | `.githooks/{commit-msg,pre-commit,pre-push}` |
| GitHub CI 与模板 | `.github/workflows/ci.yml`（含 `merge_group` + `CI Result`）、`scripts/ci-changes.py`、`.github/ISSUE_TEMPLATE/task.md`、`.github/pull_request_template.md` |
| 协作 Skills | `.agents/skills/{git-workflow,github-issue,orchestration}/SKILL.md` |

---

## 开发与测试

```sh
npm run check
```

完整版本演进与后续规划见 [ROADMAP.md](ROADMAP.md)。
