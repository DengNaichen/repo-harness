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
	const includeMergeQueue = options.includeMergeQueue !== false;

	const rules = [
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
	];

	if (includeMergeQueue) {
		rules.push({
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
		});
	}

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
		rules,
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

function combinedError(res) {
	return `${res.stderr || ""}\n${res.stdout || ""}`.trim();
}

function isMergeQueueUnsupported(text) {
	return /merge_queue|merge queue/i.test(text) && /422|invalid rule|not supported|organization/i.test(text);
}

function isPlanLimitationError(text) {
	return /upgrade to github pro|plan|not enabled for this repository|403|422|rulesets/i.test(text);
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
	const rulesetOptions = {
		approvals: options.approvals,
		requireCodeowners: options.requireCodeowners,
		requiredCheck: harness?.github?.requiredCheck || "CI Result",
	};
	const fullRuleset = buildMainRulesetPayload({ ...rulesetOptions, includeMergeQueue: true });
	const strictPrRuleset = buildMainRulesetPayload({ ...rulesetOptions, includeMergeQueue: false });
	const labels = buildStandardLabels(ownership);

	if (options.dryRun) {
		const preview = {
			repo: repoSlug,
			repoSettings,
			ruleset: fullRuleset,
			personalRepoFallbackRuleset: strictPrRuleset,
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
			summary: `Failed to update repository settings for ${repoSlug}: ${combinedError(patchRepo)}`,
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

	// 4. Inspect existing rulesets
	const listRes = runGh(["api", `/repos/${repoSlug}/rulesets`], { cwd: absDir });
	if (!listRes.ok) {
		const errText = combinedError(listRes);
		if (isPlanLimitationError(errText)) {
			updateHarnessGitHubMode(absDir, "local-guard", false);
			return {
				ok: true,
				mode: "local-guard",
				summary:
					`GitHub Rulesets unavailable on ${repoSlug} (likely Free private repo).\n` +
					`Switched .agents/harness.json github.mode -> "local-guard".\n` +
					`Use .githooks/pre-push + finish-branch --merge-serialized <pr> as local Merge Queue fallback.`,
			};
		}
		return {
			ok: false,
			mode: "error",
			summary: `Failed to inspect rulesets on ${repoSlug}: ${errText}`,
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

	// Tier 1: Try full Ruleset including Merge Queue (Organization public / Team / Enterprise)
	const applyFull = runGh(["api", "--method", method, endpoint, "--input", "-"], {
		cwd: absDir,
		input: JSON.stringify(fullRuleset),
	});

	if (applyFull.ok) {
		updateHarnessGitHubMode(absDir, "native-merge-queue", false);
		return {
			ok: true,
			mode: "native-merge-queue",
			summary:
				`Configured GitHub Tier 1 (native-merge-queue) on ${repoSlug}:\n` +
				`  - Repo merge settings: squash + auto-merge + delete-branch-on-merge\n` +
				`  - Ruleset '${RULESET_NAME}' (${existingId ? `updated #${existingId}` : "created"}): PR required, strict CI Result, Merge Queue (SQUASH / ALLGREEN)\n` +
				`  - Synced ${labels.length} standard labels\n` +
				`  - Updated .agents/harness.json github.mode -> "native-merge-queue"`,
		};
	}

	const fullErr = combinedError(applyFull);

	// Tier 2: Personal public / Pro repo — Merge Queue is Org-only, keep Ruleset with strict up-to-date CI Result!
	if (isMergeQueueUnsupported(fullErr)) {
		const applyStrict = runGh(["api", "--method", method, endpoint, "--input", "-"], {
			cwd: absDir,
			input: JSON.stringify(strictPrRuleset),
		});
		if (applyStrict.ok) {
			updateHarnessGitHubMode(absDir, "native-strict-pr", false);
			return {
				ok: true,
				mode: "native-strict-pr",
				summary:
					`Configured GitHub Tier 2 (native-strict-pr) on ${repoSlug}:\n` +
					`  - Note: GitHub Merge Queue requires an Organization repo; applied strict up-to-date Ruleset instead\n` +
					`  - Ruleset '${RULESET_NAME}' (${existingId ? `updated #${existingId}` : "created"}): PR required, branch must be up-to-date with main + CI Result green\n` +
					`  - Synced ${labels.length} standard labels\n` +
					`  - Updated .agents/harness.json github.mode -> "native-strict-pr"`,
			};
		}
	}

	// Tier 3: Free private repo — Rulesets unavailable; fall back to local-guard
	if (isPlanLimitationError(fullErr)) {
		updateHarnessGitHubMode(absDir, "local-guard", false);
		return {
			ok: true,
			mode: "local-guard",
			summary:
				`GitHub Rulesets unavailable on ${repoSlug}: ${fullErr}\n` +
				`Switched .agents/harness.json github.mode -> "local-guard".\n` +
				`Use .githooks/pre-push + finish-branch --merge-serialized <pr> as local Merge Queue fallback.`,
		};
	}

	return {
		ok: false,
		mode: "error",
		summary: `Failed to configure Ruleset '${RULESET_NAME}' on ${repoSlug}: ${fullErr}`,
	};
}

export function inspectGitHubDrift(targetDir, options = {}) {
	const absDir = resolve(targetDir);
	const runGh = options.runGh || defaultRunGh;
	const harness = loadJsonIfExists(join(absDir, ".agents", "harness.json"));
	const ownership = loadJsonIfExists(join(absDir, ".agents", "ownership.json"));
	const meta = detectRepoMetadata(absDir);
	const repoSlug = options.repo || harness?.repoSlug || meta.repoSlug;

	if (!repoSlug || !repoSlug.includes("/")) {
		return { ok: false, checked: false, drift: ["Cannot determine GitHub repo slug"], repo: "" };
	}

	const auth = runGh(["auth", "status"], { cwd: absDir });
	if (!auth.ok) {
		return { ok: false, checked: false, drift: [`gh CLI not authenticated: ${auth.stderr}`], repo: repoSlug };
	}

	const drift = [];
	const expectedMode = harness?.github?.mode || "auto";
	const expectedCheck = harness?.github?.requiredCheck || "CI Result";

	// 1. Check labels
	const labelRes = runGh(["label", "list", "--repo", repoSlug, "--json", "name", "--limit", "200"], { cwd: absDir });
	if (labelRes.ok) {
		const existingLabels = new Set(JSON.parse(labelRes.stdout || "[]").map((l) => l.name));
		for (const label of buildStandardLabels(ownership)) {
			if (!existingLabels.has(label.name)) {
				drift.push(`missing GitHub label "${label.name}"`);
			}
		}
	} else {
		drift.push(`failed to list labels: ${combinedError(labelRes)}`);
	}

	// 2. Check Ruleset
	if (expectedMode !== "local-guard") {
		const listRes = runGh(["api", `/repos/${repoSlug}/rulesets`], { cwd: absDir });
		if (!listRes.ok) {
			const err = combinedError(listRes);
			if (isPlanLimitationError(err)) {
				drift.push(`remote does not support Rulesets, but local github.mode is "${expectedMode}" (expected "local-guard")`);
			} else {
				drift.push(`failed to inspect rulesets: ${err}`);
			}
		} else {
			const rulesets = JSON.parse(listRes.stdout || "[]");
			const match = Array.isArray(rulesets) ? rulesets.find((r) => r.name === RULESET_NAME) : null;
			if (!match) {
				drift.push(`missing GitHub Ruleset "${RULESET_NAME}"`);
			} else {
				const detailRes = runGh(["api", `/repos/${repoSlug}/rulesets/${match.id}`], { cwd: absDir });
				if (detailRes.ok) {
					const detail = JSON.parse(detailRes.stdout || "{}");
					if (detail.enforcement !== "active") {
						drift.push(`Ruleset "${RULESET_NAME}" enforcement is "${detail.enforcement}", expected "active"`);
					}
					const rules = detail.rules || [];
					const statusRule = rules.find((r) => r.type === "required_status_checks");
					const checks = (statusRule?.parameters?.required_status_checks || []).map((c) => c.context);
					if (!checks.includes(expectedCheck)) {
						drift.push(`Ruleset "${RULESET_NAME}" does not require status check "${expectedCheck}"`);
					}
					const hasMq = rules.some((r) => r.type === "merge_queue");
					if (expectedMode === "native-merge-queue" && !hasMq) {
						drift.push(`local github.mode is "native-merge-queue", but Ruleset "${RULESET_NAME}" has no merge_queue rule`);
					}
				}
			}
		}
	}

	return {
		ok: drift.length === 0,
		checked: true,
		repo: repoSlug,
		expectedMode,
		drift,
	};
}
