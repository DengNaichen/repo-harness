import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";

function run(cmd, args, cwd, env = {}) {
	return spawnSync(cmd, args, {
		cwd,
		env: { ...process.env, ...env },
		encoding: "utf8",
		stdio: ["pipe", "pipe", "pipe"],
	});
}

function setupGitRepo(stacks = "go,ts", runtime = "docker") {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-wt-"));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: dir });

	const cfg = resolveInitConfig(dir, { stacks, runtime, owner: "@tester" });
	initRepository(cfg);
	execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir });
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["commit", "-m", "chore: initialize repository harness"], { cwd: dir });
	return dir;
}

test("worktree isolation allocates distinct slots/ports/projects and cleans up after merge", () => {
	const dir = setupGitRepo("go,ts", "docker");
	try {
		const wt1Res = run(".agents/skills/git-workflow/scripts/new-worktree", ["feat/be-1", "--base", "main"], dir);
		assert.equal(wt1Res.status, 0, wt1Res.stderr);
		const wt1 = wt1Res.stdout.trim();
		assert.ok(wt1.includes(".worktrees/feat-be-1"));

		const wt2Res = run(".agents/skills/git-workflow/scripts/new-worktree", ["feat/fe-2", "--base", "main"], dir);
		assert.equal(wt2Res.status, 0, wt2Res.stderr);
		const wt2 = wt2Res.stdout.trim();
		assert.ok(wt2.includes(".worktrees/feat-fe-2"));

		const env1 = readFileSync(join(wt1, ".env.worktree"), "utf8");
		const env2 = readFileSync(join(wt2, ".env.worktree"), "utf8");
		assert.equal(statSync(join(wt1, ".env.worktree")).mode & 0o777, 0o600);

		const getVal = (content, key) => content.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
		assert.notEqual(getVal(env1, "HARNESS_WORKTREE_ID"), getVal(env2, "HARNESS_WORKTREE_ID"));
		assert.notEqual(getVal(env1, "HARNESS_WORKTREE_SLOT"), getVal(env2, "HARNESS_WORKTREE_SLOT"));
		assert.notEqual(getVal(env1, "API_PORT"), getVal(env2, "API_PORT"));
		assert.notEqual(getVal(env1, "POSTGRES_PORT"), getVal(env2, "POSTGRES_PORT"));
		assert.notEqual(getVal(env1, "COMPOSE_PROJECT_NAME"), getVal(env2, "COMPOSE_PROJECT_NAME"));

		// Commit inside wt1 and merge to main, then finish-branch cleans up cleanly
		mkdirSync(join(wt1, "backend"), { recursive: true });
		writeFileSync(join(wt1, "backend/hello.txt"), "hi\n", "utf8");
		execFileSync("git", ["add", "backend/hello.txt"], { cwd: wt1 });
		const commitRes = run("git", ["commit", "-m", "feat(backend): add hello"], wt1, { AGENT_SCOPE: "backend" });
		assert.equal(commitRes.status, 0, commitRes.stderr);

		execFileSync("git", ["merge", "--no-ff", "feat/be-1", "-m", "Merge feat/be-1"], { cwd: dir });

		const cleanRes = run(".agents/skills/git-workflow/scripts/finish-branch", ["feat/be-1", "--skip-remote"], dir);
		assert.equal(cleanRes.status, 0, cleanRes.stderr);
		assert.equal(existsSync(wt1), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("write-scope-guard enforces read-only contracts and domain boundaries in hook & pre-commit modes", () => {
	const dir = setupGitRepo("go,ts", "ports");
	try {
		const hookCall = (toolInput, env) =>
			spawnSync("node", ["scripts/write-scope-guard.mjs", "--hook"], {
				cwd: dir,
				env: { ...process.env, ...env },
				input: JSON.stringify({ tool_name: "Edit", cwd: dir, tool_input: toolInput }),
				encoding: "utf8",
			});

		// Frontend agent blocked from contracts and backend
		assert.equal(hookCall({ file_path: join(dir, "contracts/openapi.yaml") }, { AGENT_SCOPE: "frontend" }).status, 2);
		assert.equal(hookCall({ file_path: join(dir, "backend/main.go") }, { AGENT_SCOPE: "frontend" }).status, 2);
		// Frontend agent allowed in frontend
		assert.equal(hookCall({ file_path: join(dir, "frontend/src/App.tsx") }, { AGENT_SCOPE: "frontend" }).status, 0);
		// Contract agent allowed in contracts, blocked in backend
		assert.equal(hookCall({ file_path: join(dir, "contracts/openapi.yaml") }, { AGENT_SCOPE: "contracts" }).status, 0);
		assert.equal(hookCall({ file_path: join(dir, "backend/main.go") }, { AGENT_SCOPE: "contracts" }).status, 2);

		// Pre-commit hook enforces commit-msg + staged write scope + secret blocking
		mkdirSync(join(dir, "contracts"), { recursive: true });
		writeFileSync(join(dir, "contracts/api.yaml"), "openapi: 3.1.0\n", "utf8");
		execFileSync("git", ["add", "contracts/api.yaml"], { cwd: dir });

		const blockedCommit = run("git", ["commit", "-m", "feat(backend): sneak contract change"], dir, { AGENT_SCOPE: "backend" });
		assert.notEqual(blockedCommit.status, 0);
		assert.match(blockedCommit.stderr, /read-only shared contract/);

		const badMsgCommit = run("git", ["commit", "-m", "wip"], dir, { AGENT_SCOPE: "contracts" });
		assert.notEqual(badMsgCommit.status, 0);
		assert.match(badMsgCommit.stderr, /Conventional Commits/);

		const goodCommit = run("git", ["commit", "-m", "feat(contracts): add api schema"], dir, { AGENT_SCOPE: "contracts" });
		assert.equal(goodCommit.status, 0, goodCommit.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
