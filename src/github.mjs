import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detectRepoMetadata } from "./config.mjs";

const RULESET_NAME = "repo-harness: main";

function defaultRunGh(args, options = {}) {
	const result = spawnSync("gh", args, {
		cwd: options.cwd,
		input: options.input,
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
	return {
		ok: !result.error && result.status === 0,
		status: result.status ?? 1,
		stdout: (result.stdout || "").trim(),
		stderr: (result.stderr || result.error?.message || "").trim(),
	};
}

export function buildMainRulesetPayload(options = {}) {
	const approvals = Number.isInteger(options.approvals) ? options.approvals : 0;
	const requireCodeowners = Boolean(options.requireCodeowners);
	const requiredCheck = options.requiredCheck || "CI Result";

	return {
		name: RULESET_NAME,
		target: "branch",
		enforcement: "active",
		conditions: {
			ref_name: {
				include: ["~DEFAULT_BRANCH"],
				exclude: [],
			},
		},
		rules: [
			{ type: "deletion" },
			{ type: "non_fast_forward" },
			{
				type: "pull_request",
				parameters: {
					required_approving_review_count: approvals,
					dismiss_stale_reviews_on_push: true,
					require_code_owner_review: requireCodeowners,
					require_last_push_approval: false,
					required_review_thread_resolution: false,
				},
			},
			{
				type: "required_status_checks",
				parameters: {
					strict_required_status_checks_policy: true,
					do_not_enforce_on_create: false,
					required_status_checks: [{ context: requiredCheck }],
				},
			},
			{
				type: "merge_queue",
				parameters: {
					merge_method: "SQUASH",
					max_entries_to_build: 5,
					min_entries_to_merge: 1,
					max_entries_to_merge: 5,
					min_entries_to_merge_wait_minutes: 1,
					grouping_strategy: "ALLGREEN",
					check_response_timeout_minutes: 30,
				},
			},
		],
	};
}

export function buildRepoSettingsPayload() {
	return {
		allow_squash_merge: true,
		allow_merge_commit: false,
		allow_rebase_merge: true,
		delete_branch_on_merge: true,
		allow_auto_merge: true,
	};
}

export function buildStandardLabels(ownership) {
	const labels = [
		{ name: "contract", color: "d93f0b", description: "Shared contract / API schema PR (merge before parallel work)" },
		{ name: "agent-ready", color: "0e8a16", description: "Scoped issue ready for autonomous agent execution" },
		{ name: "blocked", color: "b60205", description: "Blocked on upstream dependency or human decision" },
	];
	for (const domain of Object.keys(ownership?.domains ?? {})) {
		labels.push({
			name: `domain:${domain}`,
			color: "1d76db",
			description: `Write scope restricted to domain '${domain}'`,
		});
	}
	return labels;
}

function loadJsonIfExists(p) {
	if (!existsSync(p)) return null;
	return JSON.parse(readFileSync(p, "utf8"));
}

function updateHarnessGitHubMode(targetDir, mode, dryRun) {
	const manifestPath = join(targetDir, ".agents", "harness.json");
	if (dryRun || !existsSync(manifestPath)) return;
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	manifest.github = {
		...(manifest.github || {}),
		mode,
	};
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function isPlanLimitationError(stderr) {
	return /upgrade to github pro|plan|not enabled for this repository|403|422|merge_queue|rulesets/i.test(stderr);
}

export function bootstrapGitHub(targetDir, options = {}) {
	const absDir = resolve(targetDir);
	const runGh = options.runGh || defaultRunGh;
	const harness = loadJsonIfExists(join(absDir, ".agents", "harness.json"));
	const ownership = loadJsonIfExists(join(absDir, ".agents", "ownership.json"));
	const meta = detectRepoMetadata(absDir);
	const repoSlug = options.repo || harness?.repoSlug || meta.repoSlug;

	if (!repoSlug || !repoSlug.includes("/")) {
		return {
			ok: false,
			mode: "unknown",
			summary: "Cannot determine GitHub repository slug. Add a GitHub 'origin' remote or pass --repo owner/name.",
		};
	}

	const repoSettings = buildRepoSettingsPayload();
	const ruleset = buildMainRulesetPayload({
		approvals: options.approvals,
		requireCodeowners: options.requireCodeowners,
		requiredCheck: harness?.github?.requiredCheck || "CI Result",
	});
	const labels = buildStandardLabels(ownership);

	if (options.dryRun) {
		const preview = {
			repo: repoSlug,
			repoSettings,
			ruleset,
			labels: labels.map((l) => l.name),
		};
		return {
			ok: true,
			mode: "dry-run",
			summary: `[dry-run] Planned GitHub configuration for ${repoSlug}:\n${JSON.stringify(preview, null, 2)}`,
		};
	}

	// 1. Check gh auth
	const auth = runGh(["auth", "status"], { cwd: absDir });
	if (!auth.ok) {
		return {
			ok: false,
			mode: "unauthenticated",
			summary: `gh CLI is not authenticated: ${auth.stderr}`,
		};
	}

	// 2. Apply repo merge settings
	const patchRepo = runGh(
		["api", "--method", "PATCH", `/repos/${repoSlug}`, "--input", "-"],
		{ cwd: absDir, input: JSON.stringify(repoSettings) },
	);
	if (!patchRepo.ok) {
		return {
			ok: false,
			mode: "error",
			summary: `Failed to update repository settings for ${repoSlug}: ${patchRepo.stderr}`,
		};
	}

	// 3. Create/update standard labels
	for (const label of labels) {
		runGh(
			[
				"label",
				"create",
				label.name,
				"--repo",
				repoSlug,
				"--color",
				label.color,
				"--description",
				label.description,
				"--force",
			],
			{ cwd: absDir },
		);
	}

	// 4. Upsert main branch Ruleset + Merge Queue
	const listRes = runGh(["api", `/repos/${repoSlug}/rulesets`], { cwd: absDir });
	if (!listRes.ok) {
		if (isPlanLimitationError(listRes.stderr)) {
			updateHarnessGitHubMode(absDir, "local-guard", false);
			return {
				ok: true,
				mode: "local-guard",
				summary:
					`GitHub Rulesets/Merge Queue unavailable on ${repoSlug} (likely Free private repo).\n` +
					`Switched .agents/harness.json github.mode -> "local-guard".\n` +
					`Use .githooks/pre-push + finish-branch --merge-serialized <pr> as local Merge Queue fallback.`,
			};
		}
		return {
			ok: false,
			mode: "error",
			summary: `Failed to inspect rulesets on ${repoSlug}: ${listRes.stderr}`,
		};
	}

	let existingId = null;
	try {
		const existing = JSON.parse(listRes.stdout || "[]");
		const match = Array.isArray(existing) ? existing.find((r) => r.name === RULESET_NAME) : null;
		existingId = match?.id ?? null;
	} catch {
		existingId = null;
	}

	const endpoint = existingId ? `/repos/${repoSlug}/rulesets/${existingId}` : `/repos/${repoSlug}/rulesets`;
	const method = existingId ? "PUT" : "POST";
	const applyRuleset = runGh(["api", "--method", method, endpoint, "--input", "-"], {
		cwd: absDir,
		input: JSON.stringify(ruleset),
	});

	if (!applyRuleset.ok) {
		if (isPlanLimitationError(applyRuleset.stderr)) {
			updateHarnessGitHubMode(absDir, "local-guard", false);
			return {
				ok: true,
				mode: "local-guard",
				summary:
					`GitHub Ruleset/Merge Queue rejected on ${repoSlug}: ${applyRuleset.stderr}\n` +
					`Switched .agents/harness.json github.mode -> "local-guard".\n` +
					`Use .githooks/pre-push + finish-branch --merge-serialized <pr> as local Merge Queue fallback.`,
			};
		}
		return {
			ok: false,
			mode: "error",
			summary: `Failed to configure Ruleset '${RULESET_NAME}' on ${repoSlug}: ${applyRuleset.stderr}`,
		};
	}

	updateHarnessGitHubMode(absDir, "native", false);
	return {
		ok: true,
		mode: "native",
		summary:
			`Configured GitHub native guardrails on ${repoSlug}:\n` +
			`  - Repo merge settings: squash + auto-merge + delete-branch-on-merge\n` +
			`  - Ruleset '${RULESET_NAME}' (${existingId ? `updated #${existingId}` : "created"}): PR required, CI Result required, Merge Queue (SQUASH / ALLGREEN)\n` +
			`  - Synced ${labels.length} standard labels\n` +
			`  - Updated .agents/harness.json github.mode -> "native"`,
	};
}
