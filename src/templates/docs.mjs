export function renderAgentsMd(config) {
	const stackTable = config.stacks
		.map((stack) => {
			const dir = config.stackDirs[stack];
			const archScript =
				stack === "python"
					? "`python3 scripts/check-architecture-py.py`"
					: stack === "ts"
						? "`node scripts/check-architecture-ts.mjs`"
						: "`python3 scripts/check-architecture-go.py`";
			return `| \`${stack}\` | \`${dir}\` | ${archScript} |`;
		})
		.join("\n");

	const domainList = Object.entries(config.domains)
		.map(([name, info]) => `- \`${name}\`: ${info.paths.map((p) => `\`${p}\``).join(", ")}`)
		.join("\n");

	return `<!-- repo-harness:managed -->
# AGENTS.md

本文件是 \`${config.repoName}\` 的唯一仓库级 Agent 入口（\`CLAUDE.md\` 与 \`GEMINI.md\` 为指向本文件的 symlink）。

## 多 Agent 并发两道防线

### 第一道防线：Worktree 与运行时隔离
- **唯一长期分支**：\`main\` 只通过 PR（优先经 GitHub Merge Queue）修改；主 checkout 保持在干净的 \`main\`。
- **Worktree 统一收拢**：所有功能分支 worktree 放在 \`<主 checkout>/.worktrees/<branch-slug>\`，统一通过 [git-workflow](.agents/skills/git-workflow/SKILL.md) 管理：
  - 创建：\`.agents/skills/git-workflow/scripts/new-worktree <type>/<short-name>\`
  - 初始化：\`.agents/skills/git-workflow/scripts/setup-worktree --if-needed\`
  - 回收：\`.agents/skills/git-workflow/scripts/finish-branch <branch> --dry-run\` 核对后执行
- **运行时隔离（mode: \`${config.runtime}\`）**：次级 worktree 由 \`.agents/skills/git-workflow/scripts/worktree-runtime.mjs\` 自动派生独占端口槽位、数据目录与 Docker 项目标识，不共享端口、不复制明文密钥。

### 第二道防线：共享契约只读 + 写路径边界 + Merge Queue
1. **Shared Contract 先冻结**：共享契约路径（${config.contracts.map((c) => `\`${c}\``).join("、")}）在并行开发期间默认**只读**。跨模块改动若触及契约，必须先单独提 Contract PR（\`AGENT_SCOPE=contracts\`）合入 \`main\`，再解锁并行子任务。
2. **Ownership Boundaries 硬门禁**：所有权唯一事实源在 [\`.agents/ownership.json\`](.agents/ownership.json)（自动渲染 [\`.github/CODEOWNERS\`](.github/CODEOWNERS)）。并行 worker 启动时设置 \`AGENT_SCOPE=<domain>\`，Claude/Codex \`PreToolUse\` hook 与 \`.githooks/pre-commit\` 会机械拦截越界写入。
3. **Merge Queue 串行合流**：GitHub Actions（[\`.github/workflows/ci.yml\`](.github/workflows/ci.yml)）同时监听 \`pull_request\`、\`merge_group\` 与 \`push: main\`，汇总为单一必过门禁 **\`CI Result\`**。如为 GitHub Free 私有仓无法启用 Merge Queue，改用 \`finish-branch --merge-serialized <pr>\` 在最新 \`origin/main\` 上 rebase 并验绿后合并。

## 技术栈与架构分层检查

| Stack | 目录 | 架构边界检查 |
| --- | --- | --- |
${stackTable}

分层规则声明于 [\`.agents/arch-rules.json\`](.agents/arch-rules.json)。

## 目录归属（Domains）

${domainList}

## 常用验证命令

\`\`\`sh
node scripts/validate-harness.mjs
node scripts/render-codeowners.mjs --check
node scripts/write-scope-guard.mjs --self-test
\`\`\`

## 协作 Skills

- 分支、worktree 与清理：[git-workflow](.agents/skills/git-workflow/SKILL.md)
- Issue 建单、认领与关单：[github-issue](.agents/skills/github-issue/SKILL.md)
- 多 Agent 并行编排（契约先行 + Scope 锁权 + Merge Queue）：[orchestration](.agents/skills/orchestration/SKILL.md)
`;
}

export function renderIssueTemplate(config) {
	const scopes = ["contracts", ...Object.keys(config.domains)].join(" | ");
	return `---
name: Task
about: 可独立验收、单 PR 交付的工程任务
title: ""
labels: []
---

<!-- repo-harness:managed -->
## 目标

<!-- 一句话说明本次要交付什么结果 -->

## 非目标与边界

<!-- 明确本次不做什么，避免范围蔓延 -->

## 写范围与契约影响

- **Allowed Write Scope**（\`${scopes}\`）：\`<填 domain 名>\`
- **Contract Impact**：\`none\` / \`requires-prior-contract-pr (#<id>)\` / \`contract-only\`
- **Dependencies**：\`none\` 或前置 Issue 编号

## 验收标准

- [ ] ...
- [ ] 相关单元测试与架构边界检查通过
- [ ] \`CI Result\` 全部通过
`;
}

export function renderPrTemplate() {
	return `<!-- repo-harness:managed -->
## 交付内容

- Closes #

## 契约与写范围核对

- **Write Scope**：\`<domain / contracts>\`
- **Contract Impact**：\`none\` / \`updated shared contract\`
- **Breaking Changes**：\`none\` / 说明

## 验证证据

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| Harness & CODEOWNERS | \`node scripts/validate-harness.mjs && node scripts/render-codeowners.mjs --check\` | |
| 架构分层检查 | \`scripts/check-architecture-*\` | |
| 单元测试 | | |

## 风险与回退

- 回退方式：直接 \`git revert\` 本次 squash merge commit（如涉及 schema/migration 请补充回退步骤）。
`;
}

export function renderGitWorkflowSkill(config) {
	return `---
name: git-workflow
description: 管理本仓库的分支、.worktrees/ 隔离工作区、运行时端口槽位、Git Hooks、Conventional Commits、GitHub PR、Merge Queue 与合并后回收。
---
<!-- repo-harness:managed -->

# Git Workflow

## 1. 分支与基线

- \`main\` 是唯一长期分支，不直接在 \`main\` 开发或直推。
- 分支命名：\`<type>/<short-name>\`（\`feat/\`、\`fix/\`、\`refactor/\`、\`docs/\`、\`chore/\`、\`test/\`、\`contract/\`），全小写、连字符分隔。
- 一次独立交付对应一个分支、一个 PR，合并后即回收、不复用。

## 2. Worktree 与运行时隔离

- 所有功能 worktree 统一创建在 \`<主 checkout>/.worktrees/<branch-slug>\`：

\`\`\`sh
.agents/skills/git-workflow/scripts/new-worktree feat/my-change
\`\`\`

- \`new-worktree\` 会刷新基线 ref、以 \`--no-track\` 建分支，并自动运行 \`setup-worktree --if-needed\`：
  - 配置仓库共享 \`core.hooksPath=.githooks\`
  - 运行 \`worktree-runtime.mjs setup\`（当前模式：\`${config.runtime}\`）生成独占槽位与 \`.env.worktree\`（权限 \`0600\`）
- 查看当前 worktree 运行时分配：

\`\`\`sh
node .agents/skills/git-workflow/scripts/worktree-runtime.mjs info
\`\`\`

## 3. 提交与 PR

- 提交信息遵循 Conventional Commits：\`<type>(<scope>): <subject>\`（首行 ≤ 72 字符）。
- 逐文件 \`git add <path>\`，禁止 \`git add -A\` / \`git add .\`。
- **「开 PR」与「合并」是两次独立授权**；仅要求开 PR 时交付链接后停止。
- 开启 GitHub Merge Queue 的仓库：审查与 \`CI Result\` 通过后入队合并（\`gh pr merge <id> --squash --auto\`）。
- GitHub Free 私有仓（无 Merge Queue）：合并前使用串行化兜底命令在最新 \`origin/main\` 上 rebase 并验绿：

\`\`\`sh
.agents/skills/git-workflow/scripts/finish-branch --merge-serialized <pr-number>
\`\`\`

## 4. 合并后回收

在干净的主 checkout 核对并回收：

\`\`\`sh
.agents/skills/git-workflow/scripts/finish-branch <branch> --dry-run
.agents/skills/git-workflow/scripts/finish-branch <branch>
\`\`\`

若宿主已提前删除目录且使用 Docker 模式，可清理孤儿容器/卷：

\`\`\`sh
node .agents/skills/git-workflow/scripts/worktree-runtime.mjs gc
\`\`\`
`;
}

export function renderGitHubIssueSkill() {
	return `---
name: github-issue
description: 管理本仓库的 GitHub Issue 建单、契约前置拆单、并行认领防撞车与 PR 自动关单。
---
<!-- repo-harness:managed -->

# GitHub Issue 协作

## 1. 建单与契约前置拆单

- 套用 [\`.github/ISSUE_TEMPLATE/task.md\`](../../../.github/ISSUE_TEMPLATE/task.md)，每张 Issue 必须标明 **Allowed Write Scope** 与 **Contract Impact**。
- **跨端/跨模块并行规则**：凡是会改到 [\`.agents/ownership.json\`](../../../.agents/ownership.json) 中 \`contracts\` 路径的需求，必须拆出一张前置的 **Contract-only Issue**（\`label: contract\`，\`Allowed Write Scope: contracts\`）。只有该 Contract PR 合入 \`main\` 后，才派发下游各 domain 并行 Issue。

## 2. 领单防撞车

开工前：
1. \`gh issue view <id> --comments\` 确认无人认领且前置依赖已关闭；
2. 用 \`new-worktree feat/<id>-<short-name>\` 创建隔离 worktree；
3. 在 Issue 下评论登记分支名与 \`AGENT_SCOPE\`。

## 3. 关单

- PR 正文写 \`Closes #<id>\`，由 Squash / Merge Queue 合入自动关闭。
`;
}

export function renderOrchestrationSkill(config) {
	const exampleDomains = Object.keys(config.domains).filter((d) => d !== "infra" && d !== "docs");
	const d1 = exampleDomains[0] || "app";
	const d2 = exampleDomains[1] || "docs";
	return `---
name: orchestration
description: 多 Agent 并行开发编排协议：共享契约先行冻结、按 domain 注入 AGENT_SCOPE 硬锁写路径、独立 worktree 隔离运行时、统一经 Merge Queue 串行合流。
---
<!-- repo-harness:managed -->

# Multi-Agent 并行编排协议

## 三条铁律（防止并行逻辑冲突）

1. **Contract First（契约先行）**：
   - 检查任务是否触及 [\`.agents/ownership.json\`](../../../.agents/ownership.json) 的 \`contracts\` 路径。
   - 若触及，先派单 agent 在 \`AGENT_SCOPE=contracts\` 下只改契约并合入 \`main\`，再启动下游并行 worker。
2. **Scope Isolation（写边界硬锁 + Worktree 隔离）**：
   - 每个并行写代码的 worker 必须独占一个 \`.worktrees/<slug>\` worktree；
   - 启动 worker 时显式注入 \`AGENT_SCOPE=<domain>\`（例如一个 worker \`AGENT_SCOPE=${d1}\`，另一个 \`AGENT_SCOPE=${d2}\`）；
   - \`scripts/write-scope-guard.mjs\` 会在 \`PreToolUse\` 与 \`pre-commit\` 机械拒绝越界修改及未授权的契约修改。
3. **Serialized Merge（Merge Queue 串行合流）**：
   - Worker 只提交 PR，不直接合入 \`main\`；
   - 所有 PR 经 GitHub **Merge Queue**（在 \`merge_group\` 虚拟合并提交上重跑 \`CI Result\`）串行合入；
   - 若为无 Merge Queue 的 Free 私有仓，协调者逐个调用 \`finish-branch --merge-serialized <pr>\`，确保后合入的 PR 一定基于前一个 PR 合入后的最新 \`main\` 跑过校验。

## 派发清单

\`\`\`sh
# 1. 为每个 worker 建隔离 worktree
wt1=$(.agents/skills/git-workflow/scripts/new-worktree feat/101-${d1})
wt2=$(.agents/skills/git-workflow/scripts/new-worktree feat/102-${d2})

# 2. 启动 worker 时分别限定 AGENT_SCOPE
# Worker 1: cd "$wt1" && AGENT_SCOPE=${d1} <agent> "..."
# Worker 2: cd "$wt2" && AGENT_SCOPE=${d2} <agent> "..."
\`\`\`
`;
}
