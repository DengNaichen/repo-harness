import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";

test("architecture checkers catch layer violations across Python, TypeScript, and Go", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-arch-"));
	try {
		const cfg = resolveInitConfig(dir, {
			stacks: "python,ts,go",
			runtime: "none",
			owner: "@tester",
		});
		initRepository(cfg);

		// 1. Python violation: core importing transport
		mkdirSync(join(dir, "worker/src/core"), { recursive: true });
		mkdirSync(join(dir, "worker/src/transport"), { recursive: true });
		writeFileSync(join(dir, "worker/src/transport/api.py"), "VALUE = 1\n", "utf8");
		writeFileSync(join(dir, "worker/src/core/bad.py"), "from transport.api import VALUE\n", "utf8");

		let pyRes = spawnSync("python3", ["scripts/check-architecture-py.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(pyRes.status, 1);
		assert.match(pyRes.stderr, /ARCH_VIOLATION.*core.*transport/);

		writeFileSync(join(dir, "worker/src/core/bad.py"), "VALUE = 1\n", "utf8");
		pyRes = spawnSync("python3", ["scripts/check-architecture-py.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(pyRes.status, 0, pyRes.stderr);

		// 2. TypeScript violation: shared importing features
		mkdirSync(join(dir, "frontend/src/shared"), { recursive: true });
		mkdirSync(join(dir, "frontend/src/features"), { recursive: true });
		writeFileSync(join(dir, "frontend/src/features/auth.ts"), "export const x = 1;\n", "utf8");
		writeFileSync(join(dir, "frontend/src/shared/util.ts"), 'import { x } from "../features/auth";\nexport const y = x;\n', "utf8");

		let tsRes = spawnSync("node", ["scripts/check-architecture-ts.mjs"], { cwd: dir, encoding: "utf8" });
		assert.equal(tsRes.status, 1);
		assert.match(tsRes.stderr, /ARCH_VIOLATION.*shared.*features/);

		writeFileSync(join(dir, "frontend/src/shared/util.ts"), "export const y = 1;\n", "utf8");
		tsRes = spawnSync("node", ["scripts/check-architecture-ts.mjs"], { cwd: dir, encoding: "utf8" });
		assert.equal(tsRes.status, 0, tsRes.stderr);

		// 3. Go violation: internal/core importing internal/transport
		mkdirSync(join(dir, "backend/internal/core"), { recursive: true });
		mkdirSync(join(dir, "backend/internal/transport"), { recursive: true });
		writeFileSync(join(dir, "backend/go.mod"), "module example.com/demo\n\ngo 1.21\n", "utf8");
		writeFileSync(join(dir, "backend/internal/transport/http.go"), "package transport\nconst Port = 8080\n", "utf8");
		writeFileSync(
			join(dir, "backend/internal/core/bad.go"),
			'package core\nimport "example.com/demo/internal/transport"\nvar P = transport.Port\n',
			"utf8",
		);

		let goRes = spawnSync("python3", ["scripts/check-architecture-go.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(goRes.status, 1);
		assert.match(goRes.stderr, /ARCH_VIOLATION.*core.*transport/);

		writeFileSync(join(dir, "backend/internal/core/bad.go"), "package core\nconst Name = \"ok\"\n", "utf8");
		writeFileSync(
			join(dir, "backend/internal/transport/http.go"),
			'package transport\nimport "example.com/demo/internal/core"\nvar N = core.Name\n',
			"utf8",
		);
		goRes = spawnSync("python3", ["scripts/check-architecture-go.py"], { cwd: dir, encoding: "utf8" });
		assert.equal(goRes.status, 0, goRes.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("ci-changes.py routes pull_request, merge_group, docs-only, and contract edits accurately", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-ci-"));
	try {
		execFileSync("git", ["init", "-b", "main"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: dir });

		const cfg = resolveInitConfig(dir, { stacks: "go,ts", runtime: "none", owner: "@tester" });
		initRepository(cfg);
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-m", "chore: init"], { cwd: dir });
		const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();

		const runRouter = (eventName, payload) => {
			const eventPath = join(dir, ".event.json");
			writeFileSync(eventPath, JSON.stringify(payload), "utf8");
			const res = spawnSync("python3", ["scripts/ci-changes.py"], {
				cwd: dir,
				env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath },
				encoding: "utf8",
			});
			assert.equal(res.status, 0, res.stderr);
			return JSON.parse(res.stdout);
		};

		// Docs-only change skips both go and ts
		writeFileSync(join(dir, "README.md"), "# hello\n", "utf8");
		execFileSync("git", ["add", "README.md"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "docs: add readme"], { cwd: dir });
		const docsSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
		const docsRoute = runRouter("pull_request", { pull_request: { base: { sha: baseSha }, head: { sha: docsSha } } });
		assert.deepEqual(docsRoute.stacks, { go: false, ts: false });

		// Frontend-only change enables only ts
		mkdirSync(join(dir, "frontend/src"), { recursive: true });
		writeFileSync(join(dir, "frontend/src/index.ts"), "export const a = 1;\n", "utf8");
		execFileSync("git", ["add", "frontend/src/index.ts"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "feat(frontend): init"], { cwd: dir });
		const feSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
		const feRoute = runRouter("merge_group", { merge_group: { base_sha: docsSha, head_sha: feSha } });
		assert.deepEqual(feRoute.stacks, { go: false, ts: true });

		// Contract change triggers ALL stacks
		mkdirSync(join(dir, "contracts"), { recursive: true });
		writeFileSync(join(dir, "contracts/openapi.yaml"), "openapi: 3.1.0\n", "utf8");
		execFileSync("git", ["add", "contracts/openapi.yaml"], { cwd: dir });
		execFileSync("git", ["commit", "-m", "feat(contracts): add spec"], { cwd: dir });
		const contractSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
		const contractRoute = runRouter("merge_group", { merge_group: { base_sha: feSha, head_sha: contractSha } });
		assert.deepEqual(contractRoute.stacks, { go: true, ts: true });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
