#!/usr/bin/env node
// repo-harness:managed
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];

function check(condition, message) {
	if (!condition) errors.push(message);
}

function checkJson(relPath) {
	const abs = join(root, relPath);
	if (!existsSync(abs)) {
		errors.push(`missing required JSON file: ${relPath}`);
		return null;
	}
	try {
		return JSON.parse(readFileSync(abs, "utf8"));
	} catch (error) {
		errors.push(`invalid JSON in ${relPath}: ${error.message}`);
		return null;
	}
}

function checkSymlink(relPath, expectedTarget) {
	const abs = join(root, relPath);
	try {
		const stat = lstatSync(abs);
		check(stat.isSymbolicLink(), `${relPath} must be a symlink to ${expectedTarget}`);
		if (stat.isSymbolicLink()) {
			const actual = readlinkSync(abs);
			check(actual === expectedTarget, `${relPath} points to "${actual}", expected "${expectedTarget}"`);
		}
	} catch {
		errors.push(`missing symlink: ${relPath} -> ${expectedTarget}`);
	}
}

function checkExecutable(relPath) {
	const abs = join(root, relPath);
	if (!existsSync(abs)) {
		errors.push(`missing script: ${relPath}`);
		return;
	}
	try {
		accessSync(abs, constants.X_OK);
	} catch {
		errors.push(`script is not executable: ${relPath}`);
	}
}

check(existsSync(join(root, "AGENTS.md")), "missing AGENTS.md");
checkSymlink("CLAUDE.md", "AGENTS.md");
checkSymlink("GEMINI.md", "AGENTS.md");
checkSymlink(".claude/skills", "../.agents/skills");

const harness = checkJson(".agents/harness.json");
checkJson(".agents/ownership.json");
checkJson(".agents/arch-rules.json");
checkJson(".claude/settings.json");
checkJson(".codex/hooks.json");
checkJson(".cursor/worktrees.json");

check(existsSync(join(root, ".github", "CODEOWNERS")), "missing .github/CODEOWNERS");
check(existsSync(join(root, ".github", "workflows", "ci.yml")), "missing .github/workflows/ci.yml");

for (const script of [
	".githooks/commit-msg",
	".githooks/pre-commit",
	".githooks/pre-push",
	".agents/skills/git-workflow/scripts/new-worktree",
	".agents/skills/git-workflow/scripts/setup-worktree",
	".agents/skills/git-workflow/scripts/finish-branch",
	".agents/skills/git-workflow/scripts/worktree-runtime.mjs",
	"scripts/render-codeowners.mjs",
	"scripts/write-scope-guard.mjs",
	"scripts/ci-changes.py",
]) {
	checkExecutable(script);
}

if (harness?.stacks?.includes("python")) checkExecutable("scripts/check-architecture-py.py");
if (harness?.stacks?.includes("ts")) checkExecutable("scripts/check-architecture-ts.mjs");
if (harness?.stacks?.includes("go")) checkExecutable("scripts/check-architecture-go.py");

if (errors.length > 0) {
	for (const err of errors) process.stderr.write(`validate-harness: ${err}\n`);
	process.exit(1);
}
process.stdout.write("validate-harness: OK\n");
