---
name: orchestration
description: 多 Agent 并行开发编排协议：共享契约先行冻结、按 domain 注入 AGENT_SCOPE 硬锁写路径、独立 worktree 隔离运行时、统一经 Merge Queue 串行合流。
---
<!-- repo-harness:managed -->

# Multi-Agent 并行编排协议

## 三条铁律（防止并行逻辑冲突）

1. **Contract First（契约先行）**：
   - 检查任务是否触及 [`.agents/ownership.json`](../../../.agents/ownership.json) 的 `contracts` 路径。
   - 若触及，先派单 agent 在 `AGENT_SCOPE=contracts` 下只改契约并合入 `main`，再启动下游并行 worker。
2. **Scope Isolation（写边界硬锁 + Worktree 隔离）**：
   - 每个并行写代码的 worker 必须独占一个 `.worktrees/<slug>` worktree；
   - 启动 worker 时显式注入 `AGENT_SCOPE=<domain>`（例如一个 worker `AGENT_SCOPE=app`，另一个 `AGENT_SCOPE=docs`）；
   - `scripts/write-scope-guard.mjs` 会在 `PreToolUse` 与 `pre-commit` 机械拒绝越界修改及未授权的契约修改。
3. **Serialized Merge（Merge Queue 串行合流）**：
   - Worker 只提交 PR，不直接合入 `main`；
   - 所有 PR 经 GitHub **Merge Queue**（在 `merge_group` 虚拟合并提交上重跑 `CI Result`）串行合入；
   - 若为无 Merge Queue 的 Free 私有仓，协调者逐个调用 `finish-branch --merge-serialized <pr>`，确保后合入的 PR 一定基于前一个 PR 合入后的最新 `main` 跑过校验。

## 派发清单

```sh
# 1. 为每个 worker 建隔离 worktree
wt1=$(.agents/skills/git-workflow/scripts/new-worktree feat/101-app)
wt2=$(.agents/skills/git-workflow/scripts/new-worktree feat/102-docs)

# 2. 启动 worker 时分别限定 AGENT_SCOPE
# Worker 1: cd "$wt1" && AGENT_SCOPE=app <agent> "..."
# Worker 2: cd "$wt2" && AGENT_SCOPE=docs <agent> "..."
```
