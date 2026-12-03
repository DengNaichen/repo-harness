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

export function buildGitignoreEntries(config) {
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

export function renderHarnessManifest(config, managedChecksums = {}) {
	const manifest = {
		_managedBy: "repo-harness",
		schemaVersion: 2,
		harnessVersion: config.harnessVersion,
		repoName: config.repoName,
		projectSlug: config.projectSlug,
		repoSlug: config.repoSlug,
		ownerHandle: config.ownerHandle,
		stacks: config.stacks,
		layout: config.layout,
		stackDirs: config.stackDirs,
		modules: config.modules,
		runtime: config.runtime,
		contracts: config.contracts,
		contractConsumers: config.contractConsumers ?? [],
		customEdges: config.customEdges ?? {},
		github: {
			mode: config.githubMode,
			requiredCheck: "CI Result",
		},
		managedChecksums,
	};
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function buildManagedFileSpecs(config) {
	const hooks = renderGitHooks(config);
	const specs = [
		{ path: "AGENTS.md", content: renderAgentsMd(config), executable: false },
		{ path: ".agents/skills/git-workflow/SKILL.md", content: renderGitWorkflowSkill(config), executable: false },
		{ path: ".agents/skills/git-workflow/scripts/new-worktree", content: renderNewWorktreeScript(), executable: true },
		{ path: ".agents/skills/git-workflow/scripts/setup-worktree", content: renderSetupWorktreeScript(config), executable: true },
		{ path: ".agents/skills/git-workflow/scripts/finish-branch", content: renderFinishBranchScript(), executable: true },
		{ path: ".agents/skills/git-workflow/scripts/worktree-runtime.mjs", content: renderWorktreeRuntimeScript(config), executable: true },
		{ path: ".claude/settings.json", content: renderClaudeSettings(), executable: false },
		{ path: ".codex/environments/environment.toml", content: renderCodexEnvironment(config), executable: false },
		{ path: ".codex/hooks.json", content: renderCodexHooks(), executable: false },
		{ path: ".cursor/worktrees.json", content: renderCursorWorktrees(), executable: false },
		{ path: ".agents/ownership.json", content: renderOwnershipJson(config), executable: false },
		{ path: ".github/CODEOWNERS", content: renderCodeownersContent(config), executable: false },
		{ path: "scripts/render-codeowners.mjs", content: renderCodeownersScript(), executable: true },
		{ path: "scripts/write-scope-guard.mjs", content: renderWriteScopeGuardScript(), executable: true },
		{ path: ".agents/arch-rules.json", content: renderArchRulesJson(config), executable: false },
		{ path: "scripts/validate-harness.mjs", content: renderValidateHarnessScript(), executable: true },
		{ path: ".githooks/commit-msg", content: hooks.commitMsg, executable: true },
		{ path: ".githooks/pre-commit", content: hooks.preCommit, executable: true },
		{ path: ".githooks/pre-push", content: hooks.prePush, executable: true },
		{ path: "scripts/ci-changes.py", content: renderCiChangesScript(config), executable: true },
		{ path: ".github/workflows/ci.yml", content: renderGitHubWorkflow(config), executable: false },
		{ path: ".github/ISSUE_TEMPLATE/task.md", content: renderIssueTemplate(config), executable: false },
		{ path: ".github/pull_request_template.md", content: renderPrTemplate(), executable: false },
		{ path: ".agents/skills/github-issue/SKILL.md", content: renderGitHubIssueSkill(), executable: false },
		{ path: ".agents/skills/orchestration/SKILL.md", content: renderOrchestrationSkill(config), executable: false },
	];

	if (config.runtime === "docker") {
		specs.push({ path: "docker-compose.worktree.yml", content: renderDockerComposeWorktree(config), executable: false });
	}
	if (config.stacks.includes("python")) {
		specs.push({ path: "scripts/check-architecture-py.py", content: renderArchCheckPython(), executable: true });
	}
	if (config.stacks.includes("ts")) {
		specs.push({ path: "scripts/check-architecture-ts.mjs", content: renderArchCheckTs(), executable: true });
	}
	if (config.stacks.includes("go")) {
		specs.push({ path: "scripts/check-architecture-go.py", content: renderArchCheckGo(), executable: true });
	}
	return specs;
}

export function initRepository(config) {
	const opts = { dryRun: config.dryRun, force: config.force };
	const root = config.targetDir;
	const results = [];
	const checksums = {};

	for (const spec of buildManagedFileSpecs(config)) {
		const res = writeManagedFile(root, spec.path, spec.content, { ...opts, executable: spec.executable });
		results.push(res);
		if (res.action === "created" || res.action === "updated" || res.action === "unchanged") {
			checksums[spec.path] = res.checksum;
		}
	}

	results.push(ensureSymlink(root, "CLAUDE.md", "AGENTS.md", opts));
	results.push(ensureSymlink(root, "GEMINI.md", "AGENTS.md", opts));
	results.push(ensureSymlink(root, ".claude/skills", "../.agents/skills", opts));
	results.push(mergeGitignore(root, buildGitignoreEntries(config), opts));

	const sortedChecksums = Object.fromEntries(Object.entries(checksums).sort(([a], [b]) => a.localeCompare(b)));
	results.unshift(
		writeManagedFile(root, ".agents/harness.json", renderHarnessManifest(config, sortedChecksums), opts),
	);

	return results;
}
