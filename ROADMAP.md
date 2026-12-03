# Roadmap

`repo-harness` 按两阶段演进：**Day 0 最小闭环初始化（`init`）** → **Day N 随代码演进自动同步（`sync`）**。

---

## Phase 1 — `init`、`github`、`verify`（已交付 · v0.1.0）

- 面向空仓库 / 新建 GitHub 仓库的确定性初始化 CLI 与 4 端插件（Claude Code / Codex / Antigravity / Cursor）。
- 覆盖 **Python**、**TypeScript**、**Go** 单栈与任意组合 Monorepo。
- 第一道防线：`.worktrees/` 统一收拢、独占端口槽位、独立 `DATA_DIR`、Docker Compose 隔离与 owner label GC。
- 第二道防线：`.agents/ownership.json` → `.github/CODEOWNERS` 自动渲染、`PreToolUse` + `pre-commit` 写路径硬门禁（`AGENT_SCOPE` + 只读 `contracts`）、三栈零依赖架构分层检查、带 `merge_group` + `CI Result` 的 GitHub Actions CI。
- `repo-harness github` 一键配置远端 Ruleset + Merge Queue + Labels，GitHub Free 私有仓自动降级为 `local-guard`。

---

## Phase 2 — `repo-harness sync`（已交付 · v0.2.0）

面向已成长仓库的 Day N 防漂移对账与平滑升级，包含确定性 CLI（`repo-harness sync`）与配套 Skill（`skills/repo-sync/SKILL.md`）：

- **多模块拓扑自动发现**：扫描仓库内所有 `go.mod`、`pyproject.toml`、`package.json`，支持同语言多模块（`modules[]`），同步更新 `ci-changes.py`、`ci.yml`、`setup-worktree` 与 `worktree-runtime.mjs`。
- **所有权增量对账与悬空检测**：将新增模块增量合入 `.agents/ownership.json` 并重渲染 `.github/CODEOWNERS`，保留用户自定义 owner 与路径，标记悬空目录。
- **共享契约发现与跨端漂移联动**：识别 `contracts/**`、`openapi.*`、`*.proto`、`orval.config.*` / `check:api`，自动补充只读契约路径、跨模块 CI 联动边（保留用户 `customEdges`）与前端契约漂移步骤。
- **架构依赖图 + 棘轮基线（Ratchet）**：分析三栈真实依赖图、用 Tarjan 算法检出循环依赖，支持 `allowlist` 与 `--ratchet-baseline`（冻结存量违规、拦截任何新增违规、自动收缩已修复项）。
- **受管脚本校验和升级（`--upgrade`）**：通过 `.agents/harness.json` 中的 `managedChecksums` 安全升级未改动的受管脚本，对本地改过的文件报告 `conflict` 而不静默覆盖。
- **远端 GitHub 漂移对账（`--check-github` / `--fix-github`）**：比对远端 Ruleset 与标准标签并支持一键对齐。
- **未初始化老仓只读诊断**：对任意现有仓库运行 `sync --dry-run` 输出模块、契约、依赖图和推荐初始化命令。

---

## Phase 3 — 扩展能力（规划中）

- **更多语言栈**：Rust（`cargo metadata` 分层检查）、Swift / Xcode（多平台受影响路由与衍生数据隔离）。
- **可选容器化 Agent 执行环境**：生成 devcontainer / OpenSandbox 配置，将 Agent 自身进程与全局包缓存也纳入隔离。
- **Merge Queue & CI 健康巡检（`repo-harness doctor`）**：检查远端 Ruleset 漂移、过期 `.worktrees/`、孤儿 Docker 卷和陈旧缓存。
