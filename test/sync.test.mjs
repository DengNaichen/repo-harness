import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";
import { formatSyncReport, syncRepository } from "../src/sync.mjs";
import { verifyRepository } from "../src/verify.mjs";

function makeGitRepo() {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-sync-"));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: dir });
	return dir;
}

test("sync discovers new multi-language & same-language modules, contracts, Orval consumer, and preserves user ownership", () => {
	const dir = makeGitRepo();
	try {
		// Day 0: start with go + ts monorepo
		const cfg = resolveInitConfig(dir, {
			stacks: "go,ts",
			runtime: "ports",
			owner: "@DengNaichen",
		});
		initRepository(cfg);

		// Day 0 empty repo has zero drift
		const emptyCheck = syncRepository(dir, { check: true });
		assert.equal(emptyCheck.ok, true, formatSyncReport(emptyCheck));
		assert.equal(emptyCheck.modules.emptyRepo, true);

		// Customize ownership.json with a custom domain & custom owner
		const ownershipPath = join(dir, ".agents/ownership.json");
		const ownership = JSON.parse(readFileSync(ownershipPath, "utf8"));
		ownership.domains.security = { paths: ["security/**"], owners: ["@sec-team"] };
		writeFileSync(ownershipPath, `${JSON.stringify(ownership, null, 2)}\n`, "utf8");

		// Day N: real code grows — backend (go), cli (second go module!), worker (new python stack!), frontend (ts + orval + check:api), contracts/openapi.yaml
		mkdirSync(join(dir, "backend"), { recursive: true });
		writeFileSync(join(dir, "backend/go.mod"), "module example.com/backend\n\ngo 1.21\n", "utf8");

		mkdirSync(join(dir, "cli"), { recursive: true });
		writeFileSync(join(dir, "cli/go.mod"), "module example.com/cli\n\ngo 1.21\n", "utf8");

		mkdirSync(join(dir, "worker"), { recursive: true });
		writeFileSync(join(dir, "worker/pyproject.toml"), '[project]\nname = "worker"\nversion = "0.1.0"\n', "utf8");

		mkdirSync(join(dir, "frontend"), { recursive: true });
		writeFileSync(
			join(dir, "frontend/package.json"),
			JSON.stringify({ name: "web", scripts: { check: "echo ok", "check:api": "echo api-ok" } }, null, 2),
			"utf8",
		);
		writeFileSync(join(dir, "frontend/orval.config.ts"), "export default {};\n", "utf8");

		mkdirSync(join(dir, "contracts"), { recursive: true });
		writeFileSync(join(dir, "contracts/openapi.yaml"), "openapi: 3.1.0\n", "utf8");

		// Dry-run detects drift without mutating
		const dry = syncRepository(dir, { check: true });
		assert.equal(dry.ok, false);
		assert.equal(dry.hasDrift, true);
		assert.ok(dry.modules.added.some((m) => m.dir === "cli" && m.stack === "go"));
		assert.ok(dry.modules.added.some((m) => m.dir === "worker" && m.stack === "python"));
		assert.ok(dry.contracts.addedEdges.includes("backend -> frontend"));

		// Apply sync
		const applied = syncRepository(dir, { apply: true });
		assert.equal(applied.ok, true, formatSyncReport(applied));

		// Verify custom ownership preserved & new domains added
		const updatedOwnership = JSON.parse(readFileSync(ownershipPath, "utf8"));
		assert.deepEqual(updatedOwnership.domains.security.owners, ["@sec-team"]);
		assert.ok(updatedOwnership.domains.cli);
		assert.ok(updatedOwnership.domains.worker);
		assert.ok(updatedOwnership.contracts.paths.includes("contracts/openapi.yaml"));

		// Verify multi-module CI jobs + contract drift step + CI Result gate
		const ci = readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8");
		assert.match(ci, /name: Go \(backend\)/);
		assert.match(ci, /name: Go \(cli\)/);
		assert.match(ci, /name: Python/);
		assert.match(ci, /name: TypeScript/);
		assert.match(ci, /Contract drift check \(check:api\)/);
		assert.match(ci, /name: CI Result/);
		assert.ok(existsSync(join(dir, "scripts/check-architecture-py.py")));

		// Verify cross-module edge works in ci-changes.py: changing backend/ enables frontend too!
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-m", "chore: sync multi-module"], { cwd: dir });
		const sha1 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
		writeFileSync(join(dir, "backend/main.go"), "package main\nfunc main() {}\n", "utf8");
		execFileSync("git", ["add", "backend/main.go"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "feat(backend): add main"], { cwd: dir });
		const sha2 = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

		const evPath = join(dir, ".ev.json");
		writeFileSync(evPath, JSON.stringify({ pull_request: { base: { sha: sha1 }, head: { sha: sha2 } } }), "utf8");
		const routeRes = spawnSync("python3", ["scripts/ci-changes.py"], {
			cwd: dir,
			env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: evPath },
			encoding: "utf8",
		});
		assert.equal(routeRes.status, 0, routeRes.stderr);
		const routed = JSON.parse(routeRes.stdout);
		assert.equal(routed.modules.backend, true);
		assert.equal(routed.modules.frontend, true); // triggered via auto-discovered OpenAPI consumer edge!
		assert.equal(routed.modules.cli, false);
		assert.equal(routed.modules.worker, false);

		// Post-sync verify & check both pass cleanly!
		const verified = verifyRepository(dir);
		assert.equal(verified.ok, true, JSON.stringify(verified.checks, null, 2));

		const postCheck = syncRepository(dir, { check: true });
		assert.equal(postCheck.ok, true, formatSyncReport(postCheck));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sync detects cycles, freezes legacy violations with --ratchet-baseline, blocks NEW ones, and prunes fixed ones", () => {
	const dir = makeGitRepo();
	try {
		const cfg = resolveInitConfig(dir, { stacks: "python,ts", runtime: "none", owner: "@tester" });
		initRepository(cfg);

		mkdirSync(join(dir, "backend/src/core"), { recursive: true });
		mkdirSync(join(dir, "backend/src/transport"), { recursive: true });
		writeFileSync(join(dir, "backend/pyproject.toml"), '[project]\nname = "be"\nversion = "0.1.0"\n', "utf8");
		writeFileSync(join(dir, "backend/src/transport/http.py"), "X = 1\n", "utf8");
		writeFileSync(join(dir, "backend/src/core/legacy.py"), "from transport.http import X\n", "utf8");

		// Introduce TS cycle: alpha <-> beta
		mkdirSync(join(dir, "frontend/src/alpha"), { recursive: true });
		mkdirSync(join(dir, "frontend/src/beta"), { recursive: true });
		writeFileSync(join(dir, "frontend/package.json"), '{"name":"fe"}\n', "utf8");
		writeFileSync(join(dir, "frontend/src/alpha/a.ts"), 'import { b } from "../beta/b";\nexport const a = b;\n', "utf8");
		writeFileSync(join(dir, "frontend/src/beta/b.ts"), 'import { a } from "../alpha/a";\nexport const b = a;\n', "utf8");

		const diag = syncRepository(dir, { check: true });
		assert.equal(diag.ok, false);
		assert.equal(diag.architecture.cycles.length, 1);
		assert.deepEqual(diag.architecture.cycles[0].cycle, ["alpha", "beta"]);
		assert.equal(diag.architecture.violations.length, 1);

		// Freeze legacy Python violation into ratchet baseline
		const ratcheted = syncRepository(dir, { apply: true, ratchetBaseline: true });
		assert.equal(ratcheted.architecture.baselineAdded.length, 1);

		// Checker now passes for frozen legacy violation
		let pyCheck = spawnSync("python3", ["scripts/check-architecture-py.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(pyCheck.status, 0, pyCheck.stderr);

		// Adding a NEW violation in another file MUST still fail!
		writeFileSync(join(dir, "backend/src/core/new_bad.py"), "from transport.http import X\n", "utf8");
		pyCheck = spawnSync("python3", ["scripts/check-architecture-py.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(pyCheck.status, 1);
		assert.match(pyCheck.stderr, /new_bad\.py/);

		// Fix both violations -> ratchet sync prunes resolved baseline automatically
		rmSync(join(dir, "backend/src/core/new_bad.py"));
		writeFileSync(join(dir, "backend/src/core/legacy.py"), "X = 1\n", "utf8");
		const pruned = syncRepository(dir, { apply: true, ratchetBaseline: true });
		assert.equal(pruned.architecture.baselinePruned.length, 1);
		const rules = JSON.parse(readFileSync(join(dir, ".agents/arch-rules.json"), "utf8"));
		assert.deepEqual(rules.stacks.python.modules[0].baseline, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sync protects locally modified managed files from silent overwrite and detects GitHub drift", () => {
	const dir = makeGitRepo();
	try {
		const cfg = resolveInitConfig(dir, {
			stacks: "go",
			runtime: "none",
			owner: "@DengNaichen",
			repo: "DengNaichen/demo",
		});
		initRepository(cfg);

		// Modify a managed file locally while keeping the managed header
		const ciChangesPath = join(dir, "scripts/ci-changes.py");
		const modified = `${readFileSync(ciChangesPath, "utf8")}\n# local custom tweak\n`;
		writeFileSync(ciChangesPath, modified, "utf8");

		// Trigger a module addition so ci-changes.py wants regeneration
		mkdirSync(join(dir, "backend"), { recursive: true });
		writeFileSync(join(dir, "backend/go.mod"), "module example.com/be\n\ngo 1.21\n", "utf8");

		const conflictRes = syncRepository(dir, { apply: true });
		assert.equal(conflictRes.ok, false);
		assert.ok(conflictRes.managedFiles.conflicts.some((c) => c.path === "scripts/ci-changes.py"));
		assert.equal(readFileSync(ciChangesPath, "utf8"), modified);

		// GitHub drift detection via mocked gh
		const ghDrift = syncRepository(dir, {
			checkGitHub: true,
			runGh: (args) => {
				if (args[0] === "label" && args[1] === "list") return { ok: true, status: 0, stdout: "[]", stderr: "" };
				if (args[0] === "api" && args[1].endsWith("/rulesets")) return { ok: true, status: 0, stdout: "[]", stderr: "" };
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(ghDrift.github.ok, false);
		assert.ok(ghDrift.github.drift.some((d) => d.includes('missing GitHub Ruleset "repo-harness: main"')));
		assert.ok(ghDrift.github.drift.some((d) => d.includes('missing GitHub label "contract"')));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("sync --dry-run produces read-only diagnostic on uninitialized repo without writing files", () => {
	const dir = makeGitRepo();
	try {
		mkdirSync(join(dir, "backend"), { recursive: true });
		writeFileSync(join(dir, "backend/go.mod"), "module example.com/legacy\n\ngo 1.21\n", "utf8");
		mkdirSync(join(dir, "web"), { recursive: true });
		writeFileSync(join(dir, "web/package.json"), '{"name":"web"}\n', "utf8");

		const diag = syncRepository(dir, {});
		assert.equal(diag.initialized, false);
		assert.equal(diag.discoveredModules.length, 2);
		assert.match(diag.recommendedCommand, /repo-harness init/);
		assert.equal(existsSync(join(dir, ".agents/harness.json")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
