import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "bin", "repo-harness");

function runCli(args, cwd = ROOT) {
	return spawnSync(process.execPath, [BIN, ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

test("CLI end-to-end: version, init --git-init, verify, github --dry-run", () => {
	const ver = runCli(["version"]);
	assert.equal(ver.status, 0);
	assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);

	const dir = mkdtempSync(join(tmpdir(), "repo-harness-cli-"));
	try {
		const init = runCli([
			"init",
			dir,
			"--stacks",
			"python,ts",
			"--runtime",
			"ports",
			"--owner",
			"@DengNaichen",
			"--repo",
			"DengNaichen/sample-app",
			"--git-init",
		]);
		assert.equal(init.status, 0, init.stderr);
		assert.match(init.stdout, /Summary:/);

		const verify = runCli(["verify", dir]);
		assert.equal(verify.status, 0, verify.stdout + verify.stderr);
		assert.match(verify.stdout, /Harness verification passed/);

		const ghDry = runCli(["github", dir, "--dry-run"]);
		assert.equal(ghDry.status, 0, ghDry.stderr);
		assert.match(ghDry.stdout, /DengNaichen\/sample-app/);
		assert.match(ghDry.stdout, /"context": "CI Result"/);
		assert.match(ghDry.stdout, /"type": "merge_queue"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
