import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";
import { verifyRepository } from "../src/verify.mjs";

function makeTempDir(prefix) {
	return mkdtempSync(join(tmpdir(), `repo-harness-${prefix}-`));
}

for (const stack of ["python", "ts", "go"]) {
	test(`init & verify single-stack repo (${stack})`, () => {
		const dir = makeTempDir(stack);
		try {
			const cfg = resolveInitConfig(dir, {
				stacks: stack,
				runtime: "ports",
				owner: "@tester",
			});
			const first = initRepository(cfg);
			assert.ok(first.some((r) => r.action === "created"));

			const verify = verifyRepository(dir);
			assert.equal(verify.ok, true, JSON.stringify(verify.checks, null, 2));

			// Idempotency: second run makes zero changes
			const second = initRepository(cfg);
			assert.equal(
				second.filter((r) => r.action !== "unchanged").length,
				0,
				`Expected all unchanged on second run: ${JSON.stringify(second)}`,
			);

			// User-owned file without managed marker is preserved without --force
			const agentsPath = join(dir, "AGENTS.md");
			writeFileSync(agentsPath, "# Custom user AGENTS\n", "utf8");
			const third = initRepository(cfg);
			const agentsResult = third.find((r) => r.path === "AGENTS.md");
			assert.equal(agentsResult.action, "skipped");
			assert.equal(readFileSync(agentsPath, "utf8"), "# Custom user AGENTS\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

test("init & verify go+ts monorepo with docker runtime and merge_group CI", () => {
	const dir = makeTempDir("go-ts");
	try {
		const cfg = resolveInitConfig(dir, {
			stacks: "go,ts",
			runtime: "docker",
			owner: "@DengNaichen",
		});
		assert.equal(cfg.layout, "monorepo");
		assert.deepEqual(cfg.stackDirs, { go: "backend", ts: "frontend" });

		initRepository(cfg);
		const verify = verifyRepository(dir);
		assert.equal(verify.ok, true, JSON.stringify(verify.checks, null, 2));

		const ci = readFileSync(join(dir, ".github/workflows/ci.yml"), "utf8");
		assert.match(ci, /^\s*merge_group:/m);
		assert.match(ci, /name: CI Result/);
		assert.match(ci, /name: Go/);
		assert.match(ci, /name: TypeScript/);
		assert.doesNotMatch(ci, /name: Python/);

		const codeowners = readFileSync(join(dir, ".github/CODEOWNERS"), "utf8");
		assert.match(codeowners, /\/contracts\/ @DengNaichen/);
		assert.match(codeowners, /\/backend\/ @DengNaichen/);
		assert.match(codeowners, /\/frontend\/ @DengNaichen/);

		const compose = readFileSync(join(dir, "docker-compose.worktree.yml"), "utf8");
		assert.match(compose, /com\.repo-harness\.worktree-id/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("init & verify python+ts+go monorepo with custom --dirs", () => {
	const dir = makeTempDir("all-three");
	try {
		const cfg = resolveInitConfig(dir, {
			stacks: "python,ts,go",
			dirs: "go=api,python=ml,ts=web",
			runtime: "none",
			owner: "alice",
		});
		assert.equal(cfg.ownerHandle, "@alice");
		assert.deepEqual(cfg.stackDirs, { go: "api", python: "ml", ts: "web" });

		initRepository(cfg);
		const verify = verifyRepository(dir);
		assert.equal(verify.ok, true, JSON.stringify(verify.checks, null, 2));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
