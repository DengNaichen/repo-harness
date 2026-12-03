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

## Phase 2 — `repo-harness sync`（下一里程碑）

空仓库在 Day 0 还没有真实模块与契约产物；随着业务迭代，目录结构、契约文件和分层规则会持续长出来。`sync` 解决 **Day N 防漂移与平滑升级**：

### 1. 目录与所有权发现（Ownership Sync）
- 扫描仓库真实顶层模块（新出现的 `go.mod`、`pyproject.toml`、`package.json`、`services/*`、`packages/*`）并与 `.agents/ownership.json` 对账。
- 交互或 `--apply` 模式补齐新增 domain，重新渲染 `.github/CODEOWNERS`，保留用户手工指定的额外 owner 与豁免。

### 2. 共享契约与跨端漂移门禁生成（Contract Sync）
- 自动识别常见契约事实源：OpenAPI（`openapi.json`/`openapi.yaml`）、Protobuf（`*.proto`）、JSON Schema、`packages/shared-types`。
- 将发现的契约路径注册进 `.agents/ownership.json` 的 `contracts` 只读区，并按栈生成对应的 CI 契约漂移校验步骤（例如 Backend OpenAPI → Frontend generated client `diff` 校验）。

### 3. CI 路由与架构边界增量同步
- 根据真实新增目录刷新 `scripts/ci-changes.py` 的路径映射，避免新目录落入保守全量兜底拖慢 CI。
- 扫描真实包/目录结构，提示并增量补充 `.agents/arch-rules.json` 的分层依赖表，不覆盖用户已定制的自定义规则。

### 4. 托管脚手架就地升级（Harness Upgrade）
- 当 `repo-harness` 发布新版本时，`repo-harness sync --upgrade` 对比目标仓 `.agents/harness.json` 版本号与 `# repo-harness:managed` 标记，安全升级托管脚本与 hooks，对用户修改过的文件输出结构化 diff 而不静默覆盖。

### 5. `skills/repo-sync/SKILL.md`
- 提供配套的 `/repo-harness:repo-sync` Skill，让 Agent 在新增模块、拆分服务或调整契约后一键对齐所有护栏。

---

## Phase 3 — 扩展能力（规划中）

- **更多语言栈**：Rust（`cargo metadata` 分层检查）、Swift / Xcode（多平台受影响路由与衍生数据隔离）。
- **可选容器化 Agent 执行环境**：生成 devcontainer / OpenSandbox 配置，将 Agent 自身进程与全局包缓存也纳入隔离。
- **Merge Queue & CI 健康巡检（`repo-harness doctor`）**：检查远端 Ruleset 漂移、过期 `.worktrees/`、孤儿 Docker 卷和陈旧缓存。
