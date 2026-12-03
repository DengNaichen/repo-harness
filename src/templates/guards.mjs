export function renderOwnershipJson(config) {
	const payload = {
		_managedBy: "repo-harness",
		schemaVersion: 1,
		defaultOwner: config.ownerHandle,
		contracts: {
			description: "Read-only shared contracts during parallel agent runs. Modify via a dedicated Contract PR with AGENT_SCOPE=contracts.",
			paths: config.contracts,
			owners: [config.ownerHandle],
		},
		domains: config.domains,
	};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

export function renderCodeownersContent(config) {
	const toCodeownerPattern = (glob) => {
		let p = glob.trim();
		if (p.endsWith("/**")) {
			p = `${p.slice(0, -3)}/`;
		}
		if (!p.startsWith("/") && !p.startsWith("*")) {
			p = `/${p}`;
		}
		return p;
	};

	const lines = [
		"# repo-harness:managed",
		"# Auto-rendered from .agents/ownership.json via scripts/render-codeowners.mjs.",
		"# Do not edit manually; update .agents/ownership.json and rerun scripts/render-codeowners.mjs.",
		"",
		`* ${config.ownerHandle}`,
		"",
		"# Shared Contracts (read-only during parallel agent work; requires Contract PR)",
	];
	for (const glob of config.contracts) {
		lines.push(`${toCodeownerPattern(glob)} ${config.ownerHandle}`);
	}
	lines.push("");
	lines.push("# Domain Ownership Boundaries");
	for (const [name, domain] of Object.entries(config.domains)) {
		const owners = (domain.owners?.length ? domain.owners : [config.ownerHandle]).join(" ");
		lines.push(`# domain: ${name}`);
		for (const glob of domain.paths) {
			lines.push(`${toCodeownerPattern(glob)} ${owners}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

export function renderCodeownersScript() {
	return `#!/usr/bin/env node
// repo-harness:managed
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ownershipPath = join(root, ".agents", "ownership.json");
const codeownersPath = join(root, ".github", "CODEOWNERS");

function toCodeownerPattern(glob) {
	let p = glob.trim();
	if (p.endsWith("/**")) {
		p = \`\${p.slice(0, -3)}/\`;
	}
	if (!p.startsWith("/") && !p.startsWith("*")) {
		p = \`/\${p}\`;
	}
	return p;
}

function render(ownership) {
	const defaultOwner = ownership.defaultOwner || "@owner";
	const lines = [
		"# repo-harness:managed",
		"# Auto-rendered from .agents/ownership.json via scripts/render-codeowners.mjs.",
		"# Do not edit manually; update .agents/ownership.json and rerun scripts/render-codeowners.mjs.",
		"",
		\`* \${defaultOwner}\`,
		"",
		"# Shared Contracts (read-only during parallel agent work; requires Contract PR)",
	];
	const contractOwners = (ownership.contracts?.owners?.length ? ownership.contracts.owners : [defaultOwner]).join(" ");
	for (const glob of ownership.contracts?.paths ?? []) {
		lines.push(\`\${toCodeownerPattern(glob)} \${contractOwners}\`);
	}
	lines.push("");
	lines.push("# Domain Ownership Boundaries");
	for (const [name, domain] of Object.entries(ownership.domains ?? {})) {
		const owners = (domain.owners?.length ? domain.owners : [defaultOwner]).join(" ");
		lines.push(\`# domain: \${name}\`);
		for (const glob of domain.paths ?? []) {
			lines.push(\`\${toCodeownerPattern(glob)} \${owners}\`);
		}
	}
	return \`\${lines.join("\\n")}\\n\`;
}

const ownership = JSON.parse(readFileSync(ownershipPath, "utf8"));
const expected = render(ownership);
const checkOnly = process.argv.includes("--check");

if (checkOnly) {
	if (!existsSync(codeownersPath)) {
		process.stderr.write("render-codeowners: .github/CODEOWNERS is missing. Run 'node scripts/render-codeowners.mjs'.\\n");
		process.exit(1);
	}
	const actual = readFileSync(codeownersPath, "utf8");
	if (actual !== expected) {
		process.stderr.write("render-codeowners: .github/CODEOWNERS drifted from .agents/ownership.json. Run 'node scripts/render-codeowners.mjs'.\\n");
		process.exit(1);
	}
	process.stdout.write("CODEOWNERS matches .agents/ownership.json\\n");
} else {
	mkdirSync(dirname(codeownersPath), { recursive: true });
	writeFileSync(codeownersPath, expected, "utf8");
	process.stdout.write("Updated .github/CODEOWNERS from .agents/ownership.json\\n");
}
`;
}

export function renderWriteScopeGuardScript() {
	return `#!/usr/bin/env node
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
	const normalized = glob.replaceAll("\\\\", "/").replace(/^\\/+/, "");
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
		} else if ("\\\\^$+?.()|[]{}".includes(ch)) {
			re += \`\\\\\${ch}\`;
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
	const rel = relative(repoRoot, abs).replaceAll("\\\\", "/");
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
				reason: \`"\${rel}" is a shared contract (read-only under HARNESS_STRICT_CONTRACTS=1). Open a Contract PR with AGENT_SCOPE=contracts.\`,
			};
		}
		return { ok: true };
	}

	if (isContract && !allowContracts) {
		return {
			ok: false,
			reason: \`"\${rel}" is a read-only shared contract. Active AGENT_SCOPE="\${scopes.join(",")}" cannot edit contracts; merge a Contract PR first with AGENT_SCOPE=contracts.\`,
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
				reason: \`Unknown AGENT_SCOPE "\${scope}". Valid scopes: contracts, \${Object.keys(ownership.domains ?? {}).join(", ")}\`,
			};
		}
		allowedGlobs.push(...(domain.paths ?? []));
	}

	if (!matchesAny(rel, allowedGlobs)) {
		return {
			ok: false,
			reason: \`"\${rel}" is outside allowed write scope (AGENT_SCOPE="\${scopes.join(",")}"\${extraGlobs.length ? \`, AGENT_ALLOWED_PATHS="\${extraGlobs.join(",")}"\` : ""}).\`,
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
	if (r1.ok) throw new Error(\`expected contract path "\${contractSample}" to be blocked for scope "\${primaryDomain}"\`);

	const r2 = evaluatePath(contractSample, ownership, { AGENT_SCOPE: "contracts" });
	if (!r2.ok) throw new Error(\`expected contract path "\${contractSample}" to be allowed for AGENT_SCOPE=contracts\`);

	const r3 = evaluatePath(primarySample, ownership, { AGENT_SCOPE: primaryDomain });
	if (!r3.ok) throw new Error(\`expected domain path "\${primarySample}" to be allowed for AGENT_SCOPE=\${primaryDomain}: \${r3.reason}\`);

	const r4 = evaluatePath("unrelated-outside-scope/file.txt", ownership, { AGENT_SCOPE: primaryDomain });
	if (r4.ok) throw new Error("expected out-of-scope path to be blocked");

	process.stdout.write("write-scope-guard self-test passed\\n");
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
			.split("\\0")
			.filter(Boolean);
		const violations = [];
		for (const file of files) {
			const res = evaluatePath(file, ownership, process.env, repoRoot);
			if (!res.ok) violations.push(res.reason);
		}
		if (violations.length > 0) {
			for (const msg of violations) process.stderr.write(\`write-scope-guard: \${msg}\\n\`);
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
			process.stderr.write(\`write-scope-guard: \${res.reason}\\n\`);
			process.exit(1);
		}
		process.stdout.write("allowed\\n");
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
			process.stderr.write(\`write-scope-guard blocked \${toolName || "write"}: \${res.reason}\\n\`);
			process.exit(2);
		}
	}
	process.exit(0);
} catch (error) {
	process.stderr.write(\`write-scope-guard error: \${error.message}\\n\`);
	process.exit(1);
}
`;
}

export function renderArchRulesJson(config) {
	const modules = config.modules ?? config.stacks.map((s) => ({ id: s, stack: s, dir: config.stackDirs[s] ?? "." }));
	const rules = {
		_managedBy: "repo-harness",
		schemaVersion: 2,
		note: "Declarative dependency layering, allowlist, and baseline ratchet rules. New violations fail CI.",
		stacks: {},
	};
	for (const stack of config.stacks) {
		const stackMods = modules.filter((m) => m.stack === stack);
		const firstDir = stackMods[0]?.dir ?? config.stackDirs[stack] ?? ".";
		if (stack === "python") {
			const defaultLayers = {
				core: [],
				domain: ["core"],
				storage: ["core", "domain"],
				runtime: ["core", "domain", "storage"],
				transport: ["core", "domain", "storage", "runtime"],
			};
			rules.stacks.python = {
				dir: firstDir,
				sourceRoots: ["src"],
				layers: defaultLayers,
				allowlist: {},
				baseline: [],
				modules: stackMods.map((m) => ({
					id: m.id,
					dir: m.dir,
					sourceRoots: ["src"],
					layers: defaultLayers,
					allowlist: {},
					baseline: [],
				})),
			};
		} else if (stack === "ts") {
			const defaultLayers = {
				shared: [],
				core: ["shared"],
				domain: ["shared", "core"],
				features: ["shared", "core", "domain"],
				app: ["shared", "core", "domain", "features"],
			};
			rules.stacks.ts = {
				dir: firstDir,
				sourceRoots: ["src"],
				layers: defaultLayers,
				allowlist: {},
				baseline: [],
				modules: stackMods.map((m) => ({
					id: m.id,
					dir: m.dir,
					sourceRoots: ["src"],
					layers: defaultLayers,
					allowlist: {},
					baseline: [],
				})),
			};
		} else if (stack === "go") {
			const defaultLayers = {
				core: [],
				domain: ["core"],
				storage: ["core", "domain"],
				runtime: ["core", "domain", "storage"],
				transport: ["core", "domain", "storage", "runtime"],
			};
			rules.stacks.go = {
				dir: firstDir,
				internalPrefix: "internal",
				layers: defaultLayers,
				allowlist: {},
				baseline: [],
				modules: stackMods.map((m) => ({
					id: m.id,
					dir: m.dir,
					internalPrefix: "internal",
					layers: defaultLayers,
					allowlist: {},
					baseline: [],
				})),
			};
		}
	}
	return `${JSON.stringify(rules, null, 2)}\n`;
}

export function renderArchCheckPython() {
	return `#!/usr/bin/env python3
# repo-harness:managed
"""Static Python AST architecture layer/allowlist checker with baseline ratchet."""
import ast
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
RULES_PATH = ROOT / ".agents" / "arch-rules.json"


def layer_of(rel_parts: tuple[str, ...], layers: set[str]) -> str | None:
    for part in rel_parts:
        if part in layers:
            return part
    return None


def check_module(cfg: dict) -> tuple[list[str], int, set[str]]:
    base = ROOT if cfg["dir"] == "." else ROOT / cfg["dir"]
    layers: dict[str, list[str]] = cfg.get("layers", {})
    allowlist: dict[str, list[str]] = cfg.get("allowlist", {})
    baseline: set[str] = set(cfg.get("baseline", []))
    layer_names = set(layers.keys()) | set(allowlist.keys())
    violations: list[str] = []
    seen_baseline: set[str] = set()
    scanned = 0

    for src_root_name in cfg.get("sourceRoots", ["src"]):
        src_root = base / src_root_name
        if not src_root.exists():
            continue
        for py_file in sorted(src_root.rglob("*.py")):
            rel = py_file.relative_to(src_root)
            src_layer = layer_of(rel.parts[:-1], layer_names)
            if not src_layer:
                continue
            scanned += 1
            allowed_src = allowlist.get(src_layer, layers.get(src_layer, []))
            allowed = set(allowed_src) | {src_layer}
            repo_rel = py_file.relative_to(ROOT).as_posix()
            try:
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            except SyntaxError as exc:
                violations.append(f"{repo_rel}:{exc.lineno}: SyntaxError: {exc.msg}")
                continue
            for node in ast.walk(tree):
                imported_modules: list[tuple[int, str]] = []
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imported_modules.append((node.lineno, alias.name))
                elif isinstance(node, ast.ImportFrom) and node.module:
                    imported_modules.append((node.lineno, node.module))
                for lineno, mod in imported_modules:
                    target_layer = layer_of(tuple(mod.split(".")), layer_names)
                    if target_layer and target_layer not in allowed:
                        edge_key = f"{repo_rel}:{src_layer}->{target_layer}"
                        if edge_key in baseline:
                            seen_baseline.add(edge_key)
                            continue
                        violations.append(
                            f"{repo_rel}:{lineno}: layer '{src_layer}' must not import layer '{target_layer}' (via '{mod}'). Allowed: {sorted(allowed)}"
                        )
    stale_baseline = baseline - seen_baseline
    return violations, scanned, stale_baseline


def main() -> int:
    rules = json.loads(RULES_PATH.read_text(encoding="utf-8"))
    cfg = rules.get("stacks", {}).get("python")
    if not cfg:
        print("check-architecture-py: no python rules configured; skipping")
        return 0

    modules = cfg.get("modules") or [cfg]
    all_violations: list[str] = []
    total_scanned = 0
    total_stale = 0
    for mod in modules:
        v, scanned, stale = check_module(mod)
        all_violations.extend(v)
        total_scanned += scanned
        total_stale += len(stale)

    if all_violations:
        for item in all_violations:
            print(f"ARCH_VIOLATION: {item}", file=sys.stderr)
        return 1
    stale_note = f" ({total_stale} resolved baseline item(s) can be pruned via sync)" if total_stale else ""
    print(f"check-architecture-py: OK ({total_scanned} layered file(s) scanned){stale_note}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export function renderArchCheckTs() {
	return `#!/usr/bin/env node
// repo-harness:managed
/**
 * Static TypeScript/JavaScript import layer/allowlist checker with baseline ratchet.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RULES_PATH = join(ROOT, ".agents", "arch-rules.json");
const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]);
const IMPORT_RE = /(?:import|export)\\s+(?:type\\s+)?(?:[^"'()]*?from\\s+)?["']([^"']+)["']|import\\s*\\(\\s*["']([^"']+)["']\\s*\\)/g;

function walk(dir, out = []) {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walk(full, out);
		else if (CODE_EXTS.has(extname(entry.name))) out.push(full);
	}
	return out;
}

function layerOf(relParts, layerSet) {
	for (const part of relParts) {
		if (layerSet.has(part)) return part;
	}
	return null;
}

function checkModule(cfg) {
	const base = cfg.dir === "." ? ROOT : join(ROOT, cfg.dir);
	const layers = cfg.layers ?? {};
	const allowlist = cfg.allowlist ?? {};
	const baseline = new Set(cfg.baseline ?? []);
	const seenBaseline = new Set();
	const layerSet = new Set([...Object.keys(layers), ...Object.keys(allowlist)]);
	const violations = [];
	let scanned = 0;

	for (const srcName of cfg.sourceRoots ?? ["src"]) {
		const srcRoot = join(base, srcName);
		for (const file of walk(srcRoot)) {
			const rel = relative(srcRoot, file).replaceAll("\\\\", "/");
			const parts = rel.split("/");
			const srcLayer = layerOf(parts.slice(0, -1), layerSet);
			if (!srcLayer) continue;
			scanned += 1;
			const allowedSrc = allowlist[srcLayer] ?? layers[srcLayer] ?? [];
			const allowed = new Set([...allowedSrc, srcLayer]);
			const repoRel = relative(ROOT, file).replaceAll("\\\\", "/");
			const lines = readFileSync(file, "utf8").split("\\n");
			for (let idx = 0; idx < lines.length; idx += 1) {
				const line = lines[idx];
				IMPORT_RE.lastIndex = 0;
				let match;
				while ((match = IMPORT_RE.exec(line)) !== null) {
					const spec = match[1] || match[2];
					if (!spec) continue;
					let targetLayer = null;
					if (spec.startsWith(".")) {
						const resolvedTarget = resolve(dirname(file), spec);
						const targetRel = relative(srcRoot, resolvedTarget).replaceAll("\\\\", "/");
						if (!targetRel.startsWith("..")) {
							targetLayer = layerOf(targetRel.split("/"), layerSet);
						}
					} else if (spec.startsWith("@/")) {
						targetLayer = layerOf(spec.slice(2).split("/"), layerSet);
					}
					if (targetLayer && !allowed.has(targetLayer)) {
						const edgeKey = \`\${repoRel}:\${srcLayer}->\${targetLayer}\`;
						if (baseline.has(edgeKey)) {
							seenBaseline.add(edgeKey);
							continue;
						}
						violations.push(
							\`\${repoRel}:\${idx + 1}: layer '\${srcLayer}' must not import layer '\${targetLayer}' (via '\${spec}'). Allowed: \${[...allowed].sort().join(", ")}\`,
						);
					}
				}
			}
		}
	}
	return { violations, scanned, staleCount: baseline.size - seenBaseline.size };
}

const rules = JSON.parse(readFileSync(RULES_PATH, "utf8"));
const cfg = rules.stacks?.ts;
if (!cfg) {
	process.stdout.write("check-architecture-ts: no ts rules configured; skipping\\n");
	process.exit(0);
}

const modules = cfg.modules?.length ? cfg.modules : [cfg];
const allViolations = [];
let totalScanned = 0;
let totalStale = 0;
for (const mod of modules) {
	const res = checkModule(mod);
	allViolations.push(...res.violations);
	totalScanned += res.scanned;
	totalStale += res.staleCount;
}

if (allViolations.length > 0) {
	for (const v of allViolations) process.stderr.write(\`ARCH_VIOLATION: \${v}\\n\`);
	process.exit(1);
}
const staleNote = totalStale > 0 ? \` (\${totalStale} resolved baseline item(s) can be pruned via sync)\` : "";
process.stdout.write(\`check-architecture-ts: OK (\${totalScanned} layered file(s) scanned)\${staleNote}\\n\`);
`;
}

export function renderArchCheckGo() {
	return `#!/usr/bin/env python3
# repo-harness:managed
"""Static Go package dependency layer/allowlist checker with baseline ratchet."""
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
RULES_PATH = ROOT / ".agents" / "arch-rules.json"


def parse_json_stream(text: str) -> list[dict]:
    decoder = json.JSONDecoder()
    idx = 0
    items = []
    length = len(text)
    while idx < length:
        while idx < length and text[idx].isspace():
            idx += 1
        if idx >= length:
            break
        obj, end = decoder.raw_decode(text, idx)
        items.append(obj)
        idx = end
    return items


def extract_layer(import_path: str, module_path: str, internal_prefix: str, layer_names: set[str]) -> str | None:
    prefix = f"{module_path}/{internal_prefix}/"
    if not import_path.startswith(prefix):
        return None
    rest = import_path[len(prefix):].split("/")
    return rest[0] if rest and rest[0] in layer_names else None


def check_module(cfg: dict) -> tuple[list[str], int, int, int]:
    base = ROOT if cfg["dir"] == "." else ROOT / cfg["dir"]
    go_mod = base / "go.mod"
    if not go_mod.exists():
        return [], 0, 0, 0

    mod_proc = subprocess.run(["go", "list", "-m"], cwd=base, capture_output=True, text=True, check=False)
    if mod_proc.returncode != 0:
        print(f"check-architecture-go: 'go list -m' failed in {cfg['dir']}: {mod_proc.stderr.strip()}", file=sys.stderr)
        return [], 0, 0, 2
    module_path = mod_proc.stdout.strip()

    proc = subprocess.run(["go", "list", "-json", "./..."], cwd=base, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        if "matched no packages" in proc.stderr:
            return [], 0, 0, 0
        print(f"check-architecture-go: 'go list -json ./...' failed in {cfg['dir']}: {proc.stderr.strip()}", file=sys.stderr)
        return [], 0, 0, 2

    layers: dict[str, list[str]] = cfg.get("layers", {})
    allowlist: dict[str, list[str]] = cfg.get("allowlist", {})
    baseline: set[str] = set(cfg.get("baseline", []))
    seen_baseline: set[str] = set()
    layer_names = set(layers.keys()) | set(allowlist.keys())
    internal_prefix = cfg.get("internalPrefix", "internal")
    violations: list[str] = []
    scanned = 0

    for pkg in parse_json_stream(proc.stdout):
        imp_path = pkg.get("ImportPath", "")
        src_layer = extract_layer(imp_path, module_path, internal_prefix, layer_names)
        if not src_layer:
            continue
        scanned += 1
        allowed_src = allowlist.get(src_layer, layers.get(src_layer, []))
        allowed = set(allowed_src) | {src_layer}
        for dep in pkg.get("Imports", []):
            dep_layer = extract_layer(dep, module_path, internal_prefix, layer_names)
            if dep_layer and dep_layer not in allowed:
                edge_key = f"{imp_path}:{src_layer}->{dep_layer}"
                if edge_key in baseline:
                    seen_baseline.add(edge_key)
                    continue
                violations.append(
                    f"{imp_path}: layer '{src_layer}' must not import layer '{dep_layer}' (via '{dep}'). Allowed: {sorted(allowed)}"
                )
    return violations, scanned, len(baseline - seen_baseline), 0


def main() -> int:
    rules = json.loads(RULES_PATH.read_text(encoding="utf-8"))
    cfg = rules.get("stacks", {}).get("go")
    if not cfg:
        print("check-architecture-go: no go rules configured; skipping")
        return 0

    modules = cfg.get("modules") or [cfg]
    all_violations: list[str] = []
    total_scanned = 0
    total_stale = 0
    for mod in modules:
        v, scanned, stale, code = check_module(mod)
        if code != 0:
            return code
        all_violations.extend(v)
        total_scanned += scanned
        total_stale += stale

    if all_violations:
        for item in all_violations:
            print(f"ARCH_VIOLATION: {item}", file=sys.stderr)
        return 1
    stale_note = f" ({total_stale} resolved baseline item(s) can be pruned via sync)" if total_stale else ""
    print(f"check-architecture-go: OK ({total_scanned} layered package(s) scanned){stale_note}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

export function renderValidateHarnessScript() {
	return `#!/usr/bin/env node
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
		errors.push(\`missing required JSON file: \${relPath}\`);
		return null;
	}
	try {
		return JSON.parse(readFileSync(abs, "utf8"));
	} catch (error) {
		errors.push(\`invalid JSON in \${relPath}: \${error.message}\`);
		return null;
	}
}

function checkSymlink(relPath, expectedTarget) {
	const abs = join(root, relPath);
	try {
		const stat = lstatSync(abs);
		check(stat.isSymbolicLink(), \`\${relPath} must be a symlink to \${expectedTarget}\`);
		if (stat.isSymbolicLink()) {
			const actual = readlinkSync(abs);
			check(actual === expectedTarget, \`\${relPath} points to "\${actual}", expected "\${expectedTarget}"\`);
		}
	} catch {
		errors.push(\`missing symlink: \${relPath} -> \${expectedTarget}\`);
	}
}

function checkExecutable(relPath) {
	const abs = join(root, relPath);
	if (!existsSync(abs)) {
		errors.push(\`missing script: \${relPath}\`);
		return;
	}
	try {
		accessSync(abs, constants.X_OK);
	} catch {
		errors.push(\`script is not executable: \${relPath}\`);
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
	for (const err of errors) process.stderr.write(\`validate-harness: \${err}\\n\`);
	process.exit(1);
}
process.stdout.write("validate-harness: OK\\n");
`;
}

export function renderGitHooks(config) {
	const commitMsg = `#!/usr/bin/env sh
# repo-harness:managed
set -eu

[ "\${SKIP_HOOKS:-0}" != "1" ] || exit 0
msg_file=$1
first_line=$(head -n 1 "$msg_file" | tr -d '\\r')

case "$first_line" in
	"Merge "*|"Revert "*|"fixup! "*|"squash! "*) exit 0 ;;
esac

if [ "\${#first_line}" -gt 72 ]; then
	printf 'commit-msg: first line exceeds 72 chars (%d): %s\\n' "\${#first_line}" "$first_line" >&2
	exit 1
fi

if ! printf '%s\\n' "$first_line" | grep -Eq '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\\([a-z0-9._/-]+\\))?!?: .+'; then
	printf 'commit-msg: must follow Conventional Commits "<type>(<scope>): <subject>"\\n' >&2
	printf '  got: %s\\n' "$first_line" >&2
	exit 1
fi
`;

	const preCommit = `#!/usr/bin/env sh
# repo-harness:managed
set -eu

[ "\${SKIP_HOOKS:-0}" != "1" ] || exit 0
repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"

staged=$(git diff --cached --name-only --diff-filter=ACMR)
[ -n "$staged" ] || exit 0

# 1. Block secrets, local env files, and OS junk
for file in $staged; do
	case "$file" in
		.env|.env.local|.env.worktree|*/.env|*/.env.local|*.pem|*.key|*.p12|.DS_Store|*/.DS_Store)
			printf 'pre-commit: refusing to commit sensitive or local file: %s\\n' "$file" >&2
			exit 1
			;;
	esac
done

# 2. Whitespace & conflict marker check
git diff --cached --check

# 3. Mechanical write-scope & shared-contract guard
node "$repo_root/scripts/write-scope-guard.mjs" --staged

# 4. Keep CODEOWNERS in sync with .agents/ownership.json
if printf '%s\\n' "$staged" | grep -Eq '^(\\.agents/ownership\\.json|\\.github/CODEOWNERS)$'; then
	node "$repo_root/scripts/render-codeowners.mjs" --check
fi
`;

	const archCommands = [];
	if (config.stacks.includes("python")) archCommands.push('python3 "$repo_root/scripts/check-architecture-py.py"');
	if (config.stacks.includes("ts")) archCommands.push('node "$repo_root/scripts/check-architecture-ts.mjs"');
	if (config.stacks.includes("go")) archCommands.push('python3 "$repo_root/scripts/check-architecture-go.py"');

	const prePush = `#!/usr/bin/env sh
# repo-harness:managed
set -eu

[ "\${SKIP_HOOKS:-0}" != "1" ] || exit 0
repo_root=$(git rev-parse --show-toplevel)
cd "$repo_root"

ZERO_SHA="0000000000000000000000000000000000000000"
has_code_push=0

while read -r local_ref local_sha remote_ref remote_sha; do
	[ -n "\${local_ref:-}" ] || continue
	if [ "$remote_ref" = "refs/heads/main" ]; then
		if [ "$local_sha" = "$ZERO_SHA" ]; then
			printf 'pre-push: refusing to delete remote main branch.\\n' >&2
			exit 1
		fi
		if [ "\${ALLOW_MAIN_PUSH:-0}" != "1" ]; then
			printf 'pre-push: direct push to main is blocked. Open a feature branch + PR instead.\\n' >&2
			printf '  Worktree helper: .agents/skills/git-workflow/scripts/new-worktree <type>/<name>\\n' >&2
			printf '  Emergency override: ALLOW_MAIN_PUSH=1 git push origin main\\n' >&2
			exit 1
		fi
	fi
	if [ "$local_sha" != "$ZERO_SHA" ]; then
		has_code_push=1
	fi
done

[ "$has_code_push" -eq 1 ] || exit 0

node "$repo_root/scripts/validate-harness.mjs"
node "$repo_root/scripts/render-codeowners.mjs" --check
${archCommands.join("\n")}
`;

	return { commitMsg, preCommit, prePush };
}
