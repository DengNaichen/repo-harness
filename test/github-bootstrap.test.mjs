import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInitConfig } from "../src/config.mjs";
import { initRepository } from "../src/init.mjs";
import { bootstrapGitHub, buildMainRulesetPayload } from "../src/github.mjs";

test("buildMainRulesetPayload includes CI Result and optional Merge Queue", () => {
	const payload = buildMainRulesetPayload({ approvals: 1, requireCodeowners: true });
	assert.equal(payload.name, "repo-harness: main");
	const prRule = payload.rules.find((r) => r.type === "pull_request");
	assert.equal(prRule.parameters.required_approving_review_count, 1);
	assert.equal(prRule.parameters.require_code_owner_review, true);

	const statusRule = payload.rules.find((r) => r.type === "required_status_checks");
	assert.deepEqual(statusRule.parameters.required_status_checks, [{ context: "CI Result" }]);
	assert.equal(statusRule.parameters.strict_required_status_checks_policy, true);

	const mqRule = payload.rules.find((r) => r.type === "merge_queue");
	assert.equal(mqRule.parameters.merge_method, "SQUASH");
	assert.equal(mqRule.parameters.grouping_strategy, "ALLGREEN");

	const withoutMq = buildMainRulesetPayload({ includeMergeQueue: false });
	assert.equal(withoutMq.rules.some((r) => r.type === "merge_queue"), false);
});

test("bootstrapGitHub supports dry-run and 3-tier fallback (native-merge-queue -> native-strict-pr -> local-guard)", () => {
	const dir = mkdtempSync(join(tmpdir(), "repo-harness-gh-"));
	try {
		const cfg = resolveInitConfig(dir, { stacks: "python", repo: "DengNaichen/demo", owner: "@DengNaichen" });
		initRepository(cfg);

		// 1. Dry-run
		const dry = bootstrapGitHub(dir, { dryRun: true });
		assert.equal(dry.ok, true);
		assert.equal(dry.mode, "dry-run");
		assert.match(dry.summary, /merge_queue/);

		// 2. Tier 1: Org repo native-merge-queue
		const calls = [];
		const tier1 = bootstrapGitHub(dir, {
			runGh: (args) => {
				calls.push(args);
				if (args[0] === "api" && args[1] === "/repos/DengNaichen/demo/rulesets") {
					return { ok: true, status: 0, stdout: "[]", stderr: "" };
				}
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(tier1.ok, true);
		assert.equal(tier1.mode, "native-merge-queue");
		assert.ok(calls.some((c) => c.includes("POST") && c.includes("/repos/DengNaichen/demo/rulesets")));
		assert.equal(JSON.parse(readFileSync(join(dir, ".agents/harness.json"), "utf8")).github.mode, "native-merge-queue");

		// 3. Tier 2: Personal public repo rejects merge_queue (HTTP 422), succeeds with strict PR ruleset
		let postCount = 0;
		const tier2 = bootstrapGitHub(dir, {
			runGh: (args, opts) => {
				if (args[0] === "api" && args[1] === "/repos/DengNaichen/demo/rulesets") {
					return { ok: true, status: 0, stdout: "[]", stderr: "" };
				}
				if (args.includes("POST") && args.includes("/repos/DengNaichen/demo/rulesets")) {
					postCount += 1;
					if (opts.input.includes('"merge_queue"')) {
						return {
							ok: false,
							status: 1,
							stdout: '{"message":"Validation Failed","errors":["Invalid rule \'merge_queue\': "],"status":"422"}',
							stderr: "gh: Validation Failed (HTTP 422)",
						};
					}
					return { ok: true, status: 0, stdout: '{"id":42}', stderr: "" };
				}
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(tier2.ok, true);
		assert.equal(tier2.mode, "native-strict-pr");
		assert.equal(postCount, 2);
		assert.equal(JSON.parse(readFileSync(join(dir, ".agents/harness.json"), "utf8")).github.mode, "native-strict-pr");

		// 4. Tier 3: Free private repo plan limitation -> local-guard fallback
		const tier3 = bootstrapGitHub(dir, {
			runGh: (args) => {
				if (args[0] === "api" && args[1] === "/repos/DengNaichen/demo/rulesets") {
					return { ok: false, status: 1, stdout: "", stderr: "HTTP 403: Upgrade to GitHub Pro to enable rulesets" };
				}
				return { ok: true, status: 0, stdout: "{}", stderr: "" };
			},
		});
		assert.equal(tier3.ok, true);
		assert.equal(tier3.mode, "local-guard");
		assert.equal(JSON.parse(readFileSync(join(dir, ".agents/harness.json"), "utf8")).github.mode, "local-guard");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
