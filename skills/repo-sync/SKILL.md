---
name: repo-sync
description: 当仓库新增模块、服务、共享契约或需要升级多 Agent 护栏脚手架时使用。通过确定性 CLI 对账真实目录结构、CODEOWNERS、架构依赖棘轮、CI 路由与远端 GitHub Ruleset。
---

# repo-sync

用于在仓库演进后同步多 Agent 工程护栏，始终遵循**“先确定性扫描预览，再结合语义确认，最后 `--apply` 落地并 `verify`”**，不手写重复配置。

## 1. 定位 CLI

优先使用 `PATH` 中的 `repo-harness`；若未加入 `PATH`，通过 `node <plugin-root>/bin/repo-harness`（相对本 Skill 为 `../../bin/repo-harness`）调用。

## 2. 第一步：只读诊断与漂移预览（必做）

```sh
repo-harness sync <target-dir> --dry-run [--check-github]
# 需要机读细节时加 --json
```

仔细核对报告中的 6 项输出：
1. **新增 / 缺失模块**：新出现的 `go.mod`、`pyproject.toml`、`package.json` 是否需要纳入 CI 路由与 `ownership.json`；
2. **契约与跨端消费者**：新发现的 `openapi.*`、`*.proto`、`contracts/**`、`orval.config.*` / `check:api` 是否应锁为只读契约并建立跨模块 CI 联动边；
3. **语义级补充检查（静态扫描看不到的部分）**：
   - 检查是否存在没有 Schema 文件的隐式跨端 API 约定，如存在向用户建议抽离到 `contracts/`；
   - 检查悬空路径（`staleDomainPaths`）与 `CODEOWNERS` 的具体负责人 `@handle` 是否需要调整；
4. **架构依赖图与循环依赖**：
   - 存在循环依赖（`cycles`）时先报告并建议解耦，不要静默忽略；
   - 存在历史架构违规时，询问是否先用 `--ratchet-baseline` 冻结当前存量（之后禁止新增违规，存量修复后自动收缩）；
5. **受管脚手架升级冲突**：
   - 未改动的受管文件可带 `--upgrade` 安全升级；
   - 出现 `conflict`（本地改过受管文件）时，展示差异由用户确认，**未经确认不加 `--force`**；
6. **远端 GitHub Ruleset 漂移**：发现 Ruleset / Labels 漂移时，确认后再带 `--fix-github` 修复。

## 3. 第二步：应用同步并自检

```sh
repo-harness sync <target-dir> --apply [--upgrade] [--ratchet-baseline] [--fix-github]
repo-harness verify <target-dir>
```

## 4. CI 门禁用法

可将以下检查加入仓库自定义流程，确保新增模块或契约漂移时立即提醒：

```sh
repo-harness sync . --check
```
