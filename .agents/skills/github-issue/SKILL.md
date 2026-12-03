---
name: github-issue
description: 管理本仓库的 GitHub Issue 建单、契约前置拆单、并行认领防撞车与 PR 自动关单。
---
<!-- repo-harness:managed -->

# GitHub Issue 协作

## 1. 建单与契约前置拆单

- 套用 [`.github/ISSUE_TEMPLATE/task.md`](../../../.github/ISSUE_TEMPLATE/task.md)，每张 Issue 必须标明 **Allowed Write Scope** 与 **Contract Impact**。
- **跨端/跨模块并行规则**：凡是会改到 [`.agents/ownership.json`](../../../.agents/ownership.json) 中 `contracts` 路径的需求，必须拆出一张前置的 **Contract-only Issue**（`label: contract`，`Allowed Write Scope: contracts`）。只有该 Contract PR 合入 `main` 后，才派发下游各 domain 并行 Issue。

## 2. 领单防撞车

开工前：
1. `gh issue view <id> --comments` 确认无人认领且前置依赖已关闭；
2. 用 `new-worktree feat/<id>-<short-name>` 创建隔离 worktree；
3. 在 Issue 下评论登记分支名与 `AGENT_SCOPE`。

## 3. 关单

- PR 正文写 `Closes #<id>`，由 Squash / Merge Queue 合入自动关闭。
