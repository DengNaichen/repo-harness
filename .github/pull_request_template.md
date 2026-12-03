<!-- repo-harness:managed -->
## 交付内容

- Closes #

## 契约与写范围核对

- **Write Scope**：`<domain / contracts>`
- **Contract Impact**：`none` / `updated shared contract`
- **Breaking Changes**：`none` / 说明

## 验证证据

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| Harness & CODEOWNERS | `node scripts/validate-harness.mjs && node scripts/render-codeowners.mjs --check` | |
| 架构分层检查 | `scripts/check-architecture-*` | |
| 单元测试 | | |

## 风险与回退

- 回退方式：直接 `git revert` 本次 squash merge commit（如涉及 schema/migration 请补充回退步骤）。
