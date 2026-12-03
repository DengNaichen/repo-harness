import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";
import { bootstrapGitHub, buildMainRulesetPayload } from "../src/github.mjs";

test("buildMainRulesetPayload includes CI Result and Merge Queue", () => {
	const payload = buildMainRulesetPayload({ approvals: 1, requireCodeowners: true });
	assert.equal(payload.name, "repo-harness: main");
	const prRule = payload.rules.find((r) => r.type === "pull_request");
	assert.equal(prRule.parameters.required_approving_review_count, 1);
	assert.equal(prRule.parameters.require_code_owner_review, true);

	const statusRule = payload.rules.find((r) => r.type === "required_status_checks");
	assert.deepEqual(statusRule.parameters.required_status_checks, [{ context: "CI Result" }]);

	const mqRule = payload.rules.find((r) => r.type === "merge_queue");
	assert.equal(mqRule.parameters.merge_method, "SQUASH");
	assert.equal(mqRule.parameters.grouping_strategy, "ALLGREEN");
});

test("bootstrapGitHub supports dry-run, native apply, and Free private repo local-guard fallback", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-gh-"));
	try {
		const cfg = resolveInitConfig(dir, { stacks: "python", repo: "DengNaichen/demo", owner: "@DengNaichen" });
		initRepository(cfg);

		// 1. Dry-run
		const dry = bootstrapGitHub(dir, { dryRun: true });
		assert.equal(dry.ok, true);
		assert.equal(dry.mode, "dry-run");
		assert.match(dry.summary, /merge_queue/);

		// 2. Native apply (mocked gh)
		const calls = [];
		const nativeRes = bootstrapGitHub(dir, {
			runGh: (args) => {
				calls.push(args);
				if (args[0] === "api" && args[1] === "/repos/DengNaichen/demo/rulesets") {
					return { ok: true, status: 0, stdout: "[]", stderr: "" };
				}
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(nativeRes.ok, true);
		assert.equal(nativeRes.mode, "native");
		assert.ok(calls.some((c) => c.includes("POST") && c.includes("/repos/DengNaichen/demo/rulesets")));
		assert.equal(JSON.parse(readFileSync(join(dir, ".agents/harness.json"), "utf8")).github.mode, "native");

		// 3. Plan limitation -> automatic local-guard fallback
		const fallbackRes = bootstrapGitHub(dir, {
			runGh: (args) => {
				if (args[0] === "api" && args[1] === "/repos/DengNaichen/demo/rulesets") {
					return { ok: false, status: 1, stdout: "", stderr: "HTTP 403: Upgrade to GitHub Pro to enable rulesets" };
				}
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(fallbackRes.ok, true);
		assert.equal(fallbackRes.mode, "local-guard");
		assert.equal(JSON.parse(readFileSync(join(dir, ".agents/harness.json"), "utf8")).github.mode, "local-guard");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
