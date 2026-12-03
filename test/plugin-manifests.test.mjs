import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

test("all plugin manifests and package.json agree on version and schema", () => {
	const manifestPaths = [
		"package.json",
		".claude-plugin/plugin.json",
		".codex-plugin/plugin.json",
		".antigravity-plugin/plugin.json",
		".cursor-plugin/plugin.json",
	];
	const versions = new Set();
	for (const rel of manifestPaths) {
		const data = JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
		assert.equal(data.name, "repo-harness", `${rel} name mismatch`);
		assert.match(data.version, /^\d+\.\d+\.\d+$/, `${rel} invalid semver`);
		versions.add(data.version);
	}
	assert.equal(versions.size, 1, `version mismatch across manifests: ${[...versions].join(", ")}`);

	for (const mp of [
		".claude-plugin/marketplace.json",
		".agents/plugins/marketplace.json",
		".cursor-plugin/marketplace.json",
	]) {
		const data = JSON.parse(readFileSync(join(ROOT, mp), "utf8"));
		assert.equal(data.name, "repo-harness");
		assert.ok(Array.isArray(data.plugins) && data.plugins.length === 1);
	}

	for (const skillName of ["repo-init", "repo-sync"]) {
		const skill = readFileSync(join(ROOT, `skills/${skillName}/SKILL.md`), "utf8");
		assert.match(skill, new RegExp(`^---\\nname: ${skillName}\\ndescription: .+\\n---`));
	}
});
