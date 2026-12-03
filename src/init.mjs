import { ensureSymlink, mergeGitignore, writeManagedFile } from "./fs-utils.mjs";
import {
	renderFinishBranchScript,
	renderNewWorktreeScript,
	renderSetupWorktreeScript,
	renderWorktreeRuntimeScript,
} from "./templates/worktree.mjs";
import {
	renderArchCheckGo,
	renderArchCheckPython,
	renderArchCheckTs,
	renderArchRulesJson,
	renderCodeownersContent,
	renderCodeownersScript,
	renderGitHooks,
	renderOwnershipJson,
	renderValidateHarnessScript,
	renderWriteScopeGuardScript,
} from "./templates/guards.mjs";
import { renderCiChangesScript, renderGitHubWorkflow } from "./templates/ci.mjs";
import {
	renderClaudeSettings,
	renderCodexEnvironment,
	renderCodexHooks,
	renderCursorWorktrees,
	renderDockerComposeWorktree,
} from "./templates/hosts.mjs";
import {
	renderAgentsMd,
	renderGitHubIssueSkill,
	renderGitWorkflowSkill,
	renderIssueTemplate,
	renderOrchestrationSkill,
	renderPrTemplate,
} from "./templates/docs.mjs";

function buildGitignoreEntries(config) {
	const entries = [
		".DS_Store",
		".worktrees/",
		".env",
		".env.local",
		".env.worktree",
		".harness-data/",
		".harness-worktree-deps.sha256",
	];
	if (config.stacks.includes("python")) {
		entries.push("__pycache__/", "*.py[cod]", ".venv/", ".pytest_cache/", ".ruff_cache/");
	}
	if (config.stacks.includes("ts")) {
		entries.push("node_modules/", "dist/", "*.tsbuildinfo");
	}
	if (config.stacks.includes("go")) {
		entries.push("bin/", "*.test", "coverage.out");
	}
	return entries;
}

function renderHarnessManifest(config) {
	const manifest = {
		_managedBy: "repo-harness",
		schemaVersion: 1,
		harnessVersion: config.harnessVersion,
		repoName: config.repoName,
		projectSlug: config.projectSlug,
		repoSlug: config.repoSlug,
		ownerHandle: config.ownerHandle,
		stacks: config.stacks,
		layout: config.layout,
		stackDirs: config.stackDirs,
		runtime: config.runtime,
		contracts: config.contracts,
		github: {
			mode: config.githubMode,
			requiredCheck: "CI Result",
		},
	};
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function initRepository(config) {
	const opts = { dryRun: config.dryRun, force: config.force };
	const execOpts = { ...opts, executable: true };
	const root = config.targetDir;
	const results = [];

	// 1. Metadata & Entrypoints
	results.push(writeManagedFile(root, ".agents/harness.json", renderHarnessManifest(config), opts));
	results.push(writeManagedFile(root, "AGENTS.md", renderAgentsMd(config), opts));
	results.push(ensureSymlink(root, "CLAUDE.md", "AGENTS.md", opts));
	results.push(ensureSymlink(root, "GEMINI.md", "AGENTS.md", opts));
	results.push(mergeGitignore(root, buildGitignoreEntries(config), opts));

	// 2. Wall 1: Worktree & Runtime Isolation
	results.push(writeManagedFile(root, ".agents/skills/git-workflow/SKILL.md", renderGitWorkflowSkill(config), opts));
	results.push(writeManagedFile(root, ".agents/skills/git-workflow/scripts/new-worktree", renderNewWorktreeScript(), execOpts));
	results.push(writeManagedFile(root, ".agents/skills/git-workflow/scripts/setup-worktree", renderSetupWorktreeScript(config), execOpts));
	results.push(writeManagedFile(root, ".agents/skills/git-workflow/scripts/finish-branch", renderFinishBranchScript(), execOpts));
	results.push(writeManagedFile(root, ".agents/skills/git-workflow/scripts/worktree-runtime.mjs", renderWorktreeRuntimeScript(config), execOpts));

	if (config.runtime === "docker") {
		results.push(writeManagedFile(root, "docker-compose.worktree.yml", renderDockerComposeWorktree(config), opts));
	}

	// 3. Host integrations (Claude Code, Codex, Cursor)
	results.push(writeManagedFile(root, ".claude/settings.json", renderClaudeSettings(), opts));
	results.push(ensureSymlink(root, ".claude/skills", "../.agents/skills", opts));
	results.push(writeManagedFile(root, ".codex/environments/environment.toml", renderCodexEnvironment(config), opts));
	results.push(writeManagedFile(root, ".codex/hooks.json", renderCodexHooks(), opts));
	results.push(writeManagedFile(root, ".cursor/worktrees.json", renderCursorWorktrees(), opts));

	// 4. Wall 2A: Shared Contract Read-Only, Ownership & Architecture Guards
	results.push(writeManagedFile(root, ".agents/ownership.json", renderOwnershipJson(config), opts));
	results.push(writeManagedFile(root, ".github/CODEOWNERS", renderCodeownersContent(config), opts));
	results.push(writeManagedFile(root, "scripts/render-codeowners.mjs", renderCodeownersScript(), execOpts));
	results.push(writeManagedFile(root, "scripts/write-scope-guard.mjs", renderWriteScopeGuardScript(), execOpts));
	results.push(writeManagedFile(root, ".agents/arch-rules.json", renderArchRulesJson(config), opts));

	if (config.stacks.includes("python")) {
		results.push(writeManagedFile(root, "scripts/check-architecture-py.py", renderArchCheckPython(), execOpts));
	}
	if (config.stacks.includes("ts")) {
		results.push(writeManagedFile(root, "scripts/check-architecture-ts.mjs", renderArchCheckTs(), execOpts));
	}
	if (config.stacks.includes("go")) {
		results.push(writeManagedFile(root, "scripts/check-architecture-go.py", renderArchCheckGo(), execOpts));
	}

	results.push(writeManagedFile(root, "scripts/validate-harness.mjs", renderValidateHarnessScript(), execOpts));

	// 5. Git Hooks
	const hooks = renderGitHooks(config);
	results.push(writeManagedFile(root, ".githooks/commit-msg", hooks.commitMsg, execOpts));
	results.push(writeManagedFile(root, ".githooks/pre-commit", hooks.preCommit, execOpts));
	results.push(writeManagedFile(root, ".githooks/pre-push", hooks.prePush, execOpts));

	// 6. Wall 2B: GitHub Actions CI (with merge_group + CI Result), Issue/PR templates, Skills
	results.push(writeManagedFile(root, "scripts/ci-changes.py", renderCiChangesScript(config), execOpts));
	results.push(writeManagedFile(root, ".github/workflows/ci.yml", renderGitHubWorkflow(config), opts));
	results.push(writeManagedFile(root, ".github/ISSUE_TEMPLATE/task.md", renderIssueTemplate(config), opts));
	results.push(writeManagedFile(root, ".github/pull_request_template.md", renderPrTemplate(), opts));
	results.push(writeManagedFile(root, ".agents/skills/github-issue/SKILL.md", renderGitHubIssueSkill(), opts));
	results.push(writeManagedFile(root, ".agents/skills/orchestration/SKILL.md", renderOrchestrationSkill(config), opts));

	return results;
}
