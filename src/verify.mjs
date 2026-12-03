import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function runCheck(name, command, args, cwd, extraEnv = {}) {
	const res = spawnSync(command, args, {
		cwd,
		env: { ...process.env, ...extraEnv },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const ok = !res.error && res.status === 0;
	const detail = ok
		? (res.stdout || "").trim().split("\n")[0] || ""
		: (res.stderr || res.stdout || res.error?.message || `exit ${res.status}`).trim();
	return { name, ok, detail };
}

export function verifyRepository(targetDir) {
	const root = resolve(targetDir);
	const checks = [];

	const manifestPath = join(root, ".agents", "harness.json");
	if (!existsSync(manifestPath)) {
		return {
			ok: false,
			checks: [{ name: "harness manifest", ok: false, detail: "missing .agents/harness.json — run 'repo-harness init' first" }],
		};
	}

	const harness = JSON.parse(readFileSync(manifestPath, "utf8"));
	checks.push(runCheck("validate-harness", "node", ["scripts/validate-harness.mjs"], root));
	checks.push(runCheck("codeowners-parity", "node", ["scripts/render-codeowners.mjs", "--check"], root));
	checks.push(runCheck("write-scope-guard", "node", ["scripts/write-scope-guard.mjs", "--self-test"], root));

	// Shell & Node syntax verification for generated hooks & worktree scripts
	for (const shScript of [
		".githooks/commit-msg",
		".githooks/pre-commit",
		".githooks/pre-push",
		".agents/skills/git-workflow/scripts/new-worktree",
		".agents/skills/git-workflow/scripts/setup-worktree",
		".agents/skills/git-workflow/scripts/finish-branch",
	]) {
		checks.push(runCheck(`syntax:${shScript}`, "sh", ["-n", shScript], root));
	}
	checks.push(
		runCheck(
			"syntax:worktree-runtime.mjs",
			"node",
			["--check", ".agents/skills/git-workflow/scripts/worktree-runtime.mjs"],
			root,
		),
	);

	// CI routing script runs cleanly
	checks.push(runCheck("ci-changes", "python3", ["scripts/ci-changes.py"], root, { GITHUB_EVENT_NAME: "workflow_dispatch" }));

	// Stack architecture checkers
	for (const stack of harness.stacks || []) {
		if (stack === "python") {
			checks.push(runCheck("arch:python", "python3", ["scripts/check-architecture-py.py"], root));
		} else if (stack === "ts") {
			checks.push(runCheck("arch:ts", "node", ["scripts/check-architecture-ts.mjs"], root));
		} else if (stack === "go") {
			checks.push(runCheck("arch:go", "python3", ["scripts/check-architecture-go.py"], root));
		}
	}

	const ok = checks.every((c) => c.ok);
	return { ok, checks };
}
