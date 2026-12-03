#!/usr/bin/env node
// repo-harness:managed
/**
 * Mechanical write-boundary & read-only shared-contract guard.
 *
 * Modes:
 *   --hook          Read PreToolUse JSON payload from stdin (Claude Code / Codex)
 *   --staged        Check git staged paths (called by .githooks/pre-commit)
 *   --check-path P  Evaluate a single repo-relative path against current env
 *   --self-test     Run deterministic built-in policy assertions
 *
 * Environment variables:
 *   AGENT_SCOPE            Comma-separated domain names from .agents/ownership.json (or "contracts")
 *   AGENT_ALLOWED_PATHS    Comma-separated extra glob patterns allowed for this agent
 *   AGENT_ALLOW_CONTRACTS  Set to "1" to permit editing shared contracts within a scoped run
 *   HARNESS_STRICT_CONTRACTS Set to "1" to block contract edits even when AGENT_SCOPE is unset
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function canonicalPath(p) {
	const abs = resolve(p);
	let cur = abs;
	const tail = [];
	while (!existsSync(cur)) {
		const parent = dirname(cur);
		if (parent === cur) break;
		tail.unshift(basename(cur));
		cur = parent;
	}
	const base = existsSync(cur) ? realpathSync.native(cur) : cur;
	return tail.length > 0 ? join(base, ...tail) : base;
}

const repoRoot = canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const ownershipPath = join(repoRoot, ".agents", "ownership.json");

function globToRegex(glob) {
	const normalized = glob.replaceAll("\\", "/").replace(/^\/+/, "");
	let re = "^";
	for (let i = 0; i < normalized.length; i += 1) {
		const ch = normalized[i];
		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i += 1;
				}
			} else {
				re += "[^/]*";
			}
		} else if (ch === "?") {
			re += "[^/]";
		} else if ("\\^$+?.()|[]{}".includes(ch)) {
			re += `\\${ch}`;
		} else {
			re += ch;
		}
	}
	re += "$";
	return new RegExp(re);
}

function matchesAny(relPath, patterns) {
	return patterns.some((pattern) => globToRegex(pattern).test(relPath));
}

function normalizeRelPath(inputPath, cwd = repoRoot) {
	const rawAbs = isAbsolute(inputPath) ? resolve(inputPath) : resolve(cwd, inputPath);
	const abs = canonicalPath(rawAbs);
	const rel = relative(repoRoot, abs).replaceAll("\\", "/");
	return rel;
}

function evaluatePath(rawPath, ownership, env = process.env, cwd = repoRoot) {
	const rel = normalizeRelPath(rawPath, cwd);
	if (rel.startsWith("../") || rel === "..") {
		return { ok: true, reason: "outside repository" };
	}
	const scopes = (env.AGENT_SCOPE || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const extraGlobs = (env.AGENT_ALLOWED_PATHS || "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	const allowContracts = env.AGENT_ALLOW_CONTRACTS === "1" || scopes.includes("contracts");
	const strictContracts = env.HARNESS_STRICT_CONTRACTS === "1";

	const contractGlobs = ownership.contracts?.paths ?? [];
	const isContract = matchesAny(rel, contractGlobs);

	if (scopes.length === 0 && extraGlobs.length === 0) {
		if (isContract && strictContracts && !allowContracts) {
			return {
				ok: false,
				reason: `"${rel}" is a shared contract (read-only under HARNESS_STRICT_CONTRACTS=1). Open a Contract PR with AGENT_SCOPE=contracts.`,
			};
		}
		return { ok: true };
	}

	if (isContract && !allowContracts) {
		return {
			ok: false,
			reason: `"${rel}" is a read-only shared contract. Active AGENT_SCOPE="${scopes.join(",")}" cannot edit contracts; merge a Contract PR first with AGENT_SCOPE=contracts.`,
		};
	}

	const allowedGlobs = [...extraGlobs];
	for (const scope of scopes) {
		if (scope === "contracts") {
			allowedGlobs.push(...contractGlobs);
			continue;
		}
		const domain = ownership.domains?.[scope];
		if (!domain) {
			return {
				ok: false,
				reason: `Unknown AGENT_SCOPE "${scope}". Valid scopes: contracts, ${Object.keys(ownership.domains ?? {}).join(", ")}`,
			};
		}
		allowedGlobs.push(...(domain.paths ?? []));
	}

	if (!matchesAny(rel, allowedGlobs)) {
		return {
			ok: false,
			reason: `"${rel}" is outside allowed write scope (AGENT_SCOPE="${scopes.join(",")}"${extraGlobs.length ? `, AGENT_ALLOWED_PATHS="${extraGlobs.join(",")}"` : ""}).`,
		};
	}
	return { ok: true };
}

function extractHookPaths(payload) {
	const input = payload?.tool_input ?? payload?.input ?? {};
	const paths = [];
	for (const key of ["file_path", "path", "target_file", "notebook_path"]) {
		if (typeof input[key] === "string" && input[key]) paths.push(input[key]);
	}
	if (Array.isArray(input.edits)) {
		for (const item of input.edits) {
			if (typeof item?.file_path === "string" && item.file_path) paths.push(item.file_path);
		}
	}
	return [...new Set(paths)];
}

function loadOwnership() {
	if (!existsSync(ownershipPath)) {
		throw new Error("missing .agents/ownership.json");
	}
	return JSON.parse(readFileSync(ownershipPath, "utf8"));
}

function runSelfTest(ownership) {
	const contractSample = (ownership.contracts?.paths?.[0] || "contracts/**").replace("/**", "/api.yaml");
	const domainNames = Object.keys(ownership.domains ?? {});
	if (domainNames.length === 0) throw new Error("ownership.json defines no domains");
	const primaryDomain = domainNames[0];
	const primarySample = (ownership.domains[primaryDomain].paths[0] || "src/**").replace("/**", "/sample.txt").replace("*", "sample");

	const r1 = evaluatePath(contractSample, ownership, { AGENT_SCOPE: primaryDomain });
	if (r1.ok) throw new Error(`expected contract path "${contractSample}" to be blocked for scope "${primaryDomain}"`);

	const r2 = evaluatePath(contractSample, ownership, { AGENT_SCOPE: "contracts" });
	if (!r2.ok) throw new Error(`expected contract path "${contractSample}" to be allowed for AGENT_SCOPE=contracts`);

	const r3 = evaluatePath(primarySample, ownership, { AGENT_SCOPE: primaryDomain });
	if (!r3.ok) throw new Error(`expected domain path "${primarySample}" to be allowed for AGENT_SCOPE=${primaryDomain}: ${r3.reason}`);

	const r4 = evaluatePath("unrelated-outside-scope/file.txt", ownership, { AGENT_SCOPE: primaryDomain });
	if (r4.ok) throw new Error("expected out-of-scope path to be blocked");

	process.stdout.write("write-scope-guard self-test passed\n");
}

try {
	const ownership = loadOwnership();
	const args = process.argv.slice(2);

	if (args.includes("--self-test")) {
		runSelfTest(ownership);
		process.exit(0);
	}

	if (args.includes("--staged")) {
		const raw = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: repoRoot });
		const files = raw
			.toString("utf8")
			.split("\0")
			.filter(Boolean);
		const violations = [];
		for (const file of files) {
			const res = evaluatePath(file, ownership, process.env, repoRoot);
			if (!res.ok) violations.push(res.reason);
		}
		if (violations.length > 0) {
			for (const msg of violations) process.stderr.write(`write-scope-guard: ${msg}\n`);
			process.exit(1);
		}
		process.exit(0);
	}

	const checkIdx = args.indexOf("--check-path");
	if (checkIdx !== -1) {
		const target = args[checkIdx + 1];
		if (!target) throw new Error("--check-path requires a path argument");
		const res = evaluatePath(target, ownership, process.env, process.cwd());
		if (!res.ok) {
			process.stderr.write(`write-scope-guard: ${res.reason}\n`);
			process.exit(1);
		}
		process.stdout.write("allowed\n");
		process.exit(0);
	}

	// Default / --hook: PreToolUse stdin JSON
	const raw = readFileSync(0, "utf8").trim();
	if (!raw) process.exit(0);
	const payload = JSON.parse(raw);
	const toolName = payload?.tool_name || "";
	const writeTools = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
	if (toolName && !writeTools.has(toolName)) process.exit(0);

	const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
	for (const target of extractHookPaths(payload)) {
		const res = evaluatePath(target, ownership, process.env, cwd);
		if (!res.ok) {
			process.stderr.write(`write-scope-guard blocked ${toolName || "write"}: ${res.reason}\n`);
			process.exit(2);
		}
	}
	process.exit(0);
} catch (error) {
	process.stderr.write(`write-scope-guard error: ${error.message}\n`);
	process.exit(1);
}
