import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { moduleIdFor } from "./config.mjs";

const SKIP_DIRS = new Set([
	".git",
	".worktrees",
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	"dist",
	"build",
	"target",
	"vendor",
	"third_party",
	".cache",
	"testdata",
	"fixtures",
	".harness-data",
	".upstream",
	".agents",
	".claude",
	".claude-plugin",
	".codex",
	".codex-plugin",
	".cursor",
	".cursor-plugin",
	".antigravity-plugin",
	".github",
	".gitlab",
	".githooks",
	".api-check",
	"coverage",
	".pytest_cache",
	".ruff_cache",
]);

function walkDirs(rootDir, maxDepth = 4) {
	const found = [];
	function visit(absDir, relDir, depth) {
		found.push({ absDir, relDir });
		if (depth >= maxDepth) return;
		let entries;
		try {
			entries = readdirSync(absDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
			const nextRel = relDir === "." ? entry.name : `${relDir}/${entry.name}`;
			visit(join(absDir, entry.name), nextRel, depth + 1);
		}
	}
	visit(resolve(rootDir), ".", 0);
	return found;
}

export function discoverModules(rootDir) {
	const dirs = walkDirs(rootDir, 4);
	const raw = [];
	for (const { absDir, relDir } of dirs) {
		if (existsSync(join(absDir, "go.mod"))) {
			raw.push({
				stack: "go",
				dir: relDir,
				manifest: relDir === "." ? "go.mod" : `${relDir}/go.mod`,
			});
		}
		if (existsSync(join(absDir, "pyproject.toml"))) {
			raw.push({
				stack: "python",
				dir: relDir,
				manifest: relDir === "." ? "pyproject.toml" : `${relDir}/pyproject.toml`,
			});
		}
		if (existsSync(join(absDir, "package.json"))) {
			let scripts = {};
			try {
				const pkg = JSON.parse(readFileSync(join(absDir, "package.json"), "utf8"));
				scripts = pkg.scripts || {};
			} catch {
				scripts = {};
			}
			raw.push({
				stack: "ts",
				dir: relDir,
				manifest: relDir === "." ? "package.json" : `${relDir}/package.json`,
				scripts,
			});
		}
	}

	const usedIds = new Set();
	return raw
		.sort((a, b) => a.dir.localeCompare(b.dir) || a.stack.localeCompare(b.stack))
		.map((item) => {
			let id = moduleIdFor(item.dir, item.stack);
			if (usedIds.has(id)) {
				id = `${id}-${item.stack}`;
			}
			usedIds.add(id);
			return { id, ...item };
		});
}

export function discoverContracts(rootDir) {
	const absRoot = resolve(rootDir);
	const globs = new Set();
	const consumers = [];
	const dirs = walkDirs(absRoot, 4);

	if (existsSync(join(absRoot, "contracts"))) globs.add("contracts/**");
	if (existsSync(join(absRoot, "schemas"))) globs.add("schemas/**");
	if (existsSync(join(absRoot, "proto"))) globs.add("proto/**");

	for (const { absDir, relDir } of dirs) {
		let entries;
		try {
			entries = readdirSync(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		const names = entries.filter((e) => e.isFile()).map((e) => e.name);
		for (const name of names) {
			const relFile = relDir === "." ? name : `${relDir}/${name}`;
			if (/^openapi\.(json|ya?ml)$/i.test(name)) {
				globs.add(relFile);
			} else if (name.endsWith(".proto")) {
				globs.add(relDir === "." ? "*.proto" : `${relDir}/**`);
			} else if (name === "buf.yaml") {
				globs.add(relDir === "." ? "buf.yaml" : `${relDir}/**`);
			}
		}

		// Shared types/schema packages
		if (relDir !== "." && /(^|\/)(shared-?types|api-?types|schemas|contracts)$/i.test(relDir)) {
			globs.add(`${relDir}/**`);
		}

		// OpenAPI / codegen consumer detection
		const hasOrval = names.some((n) => /^orval\.config\.(ts|mjs|js|cjs)$/.test(n));
		if (names.includes("package.json")) {
			try {
				const pkg = JSON.parse(readFileSync(join(absDir, "package.json"), "utf8"));
				const scripts = pkg.scripts || {};
				const checkScript = scripts["check:api"]
					? "check:api"
					: scripts["api:check"]
						? "api:check"
						: "";
				if (hasOrval || checkScript) {
					consumers.push({
						kind: "openapi-client",
						dir: relDir,
						checkScript: checkScript || null,
						hasOrval,
					});
				}
			} catch {
				// ignore malformed package.json
			}
		}
	}

	return {
		globs: [...globs].sort(),
		consumers: consumers.sort((a, b) => a.dir.localeCompare(b.dir)),
	};
}

/**
 * Tarjan's strongly connected components algorithm to find dependency cycles (SCC size > 1).
 */
export function findCycles(graph) {
	let index = 0;
	const stack = [];
	const onStack = new Set();
	const indices = new Map();
	const lowlink = new Map();
	const cycles = [];

	function strongconnect(v) {
		indices.set(v, index);
		lowlink.set(v, index);
		index += 1;
		stack.push(v);
		onStack.add(v);

		for (const w of graph[v] || []) {
			if (!(w in graph)) continue;
			if (!indices.has(w)) {
				strongconnect(w);
				lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
			} else if (onStack.has(w)) {
				lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
			}
		}

		if (lowlink.get(v) === indices.get(v)) {
			const component = [];
			let w;
			do {
				w = stack.pop();
				onStack.delete(w);
				component.push(w);
			} while (w !== v);
			if (component.length > 1) {
				cycles.push(component.sort());
			}
		}
	}

	for (const node of Object.keys(graph).sort()) {
		if (!indices.has(node)) strongconnect(node);
	}
	return cycles;
}

function findModuleRule(archRules, stack, dir) {
	const stackCfg = archRules?.stacks?.[stack];
	if (!stackCfg) return null;
	if (Array.isArray(stackCfg.modules)) {
		const match = stackCfg.modules.find((m) => m.dir === dir);
		if (match) return match;
	}
	if (stackCfg.dir === dir) return stackCfg;
	return null;
}

function analyzeGoModule(rootDir, mod, rule) {
	const base = mod.dir === "." ? rootDir : join(rootDir, mod.dir);
	if (!existsSync(join(base, "go.mod"))) {
		return { id: mod.id, stack: "go", dir: mod.dir, packages: [], graph: {}, cycles: [], violations: [], resolvedBaseline: [] };
	}

	const modProc = spawnSync("go", ["list", "-m"], { cwd: base, encoding: "utf8" });
	if (modProc.error || modProc.status !== 0) {
		return {
			id: mod.id,
			stack: "go",
			dir: mod.dir,
			skipped: modProc.error ? "go toolchain unavailable" : modProc.stderr.trim(),
			packages: [],
			graph: {},
			cycles: [],
			violations: [],
			resolvedBaseline: [],
		};
	}
	const modulePath = modProc.stdout.trim();
	const listProc = spawnSync("go", ["list", "-json", "./..."], { cwd: base, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
	if (listProc.status !== 0) {
		return { id: mod.id, stack: "go", dir: mod.dir, packages: [], graph: {}, cycles: [], violations: [], resolvedBaseline: [] };
	}

	// Parse concatenated JSON objects from `go list -json`
	const pkgs = [];
	const text = listProc.stdout;
	let depth = 0;
	let start = -1;
	let inStr = false;
	let esc = false;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (inStr) {
			if (esc) esc = false;
			else if (ch === "\\") esc = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') inStr = true;
		else if (ch === "{") {
			if (depth === 0) start = i;
			depth += 1;
		} else if (ch === "}") {
			depth -= 1;
			if (depth === 0 && start !== -1) {
				pkgs.push(JSON.parse(text.slice(start, i + 1)));
				start = -1;
			}
		}
	}

	const internalPrefix = rule?.internalPrefix || "internal";
	const prefix = `${modulePath}/${internalPrefix}/`;
	const graph = {};
	const pkgToImports = [];

	for (const pkg of pkgs) {
		const imp = pkg.ImportPath || "";
		if (!imp.startsWith(prefix)) continue;
		const srcTop = imp.slice(prefix.length).split("/")[0];
		if (!graph[srcTop]) graph[srcTop] = new Set();
		const deps = [];
		for (const dep of pkg.Imports || []) {
			if (!dep.startsWith(prefix)) continue;
			const dstTop = dep.slice(prefix.length).split("/")[0];
			if (dstTop !== srcTop) {
				graph[srcTop].add(dstTop);
				deps.push(dstTop);
			}
		}
		pkgToImports.push({ imp, srcTop, deps: [...new Set(deps)] });
	}

	const normalizedGraph = Object.fromEntries(
		Object.entries(graph)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => [k, [...v].sort()]),
	);
	const cycles = findCycles(normalizedGraph);

	const layers = rule?.layers ?? {};
	const allowlist = rule?.allowlist ?? {};
	const baseline = new Set(rule?.baseline ?? []);
	const seenBaseline = new Set();
	const governed = new Set([...Object.keys(layers), ...Object.keys(allowlist)]);
	const violations = [];

	for (const { imp, srcTop, deps } of pkgToImports) {
		if (!governed.has(srcTop)) continue;
		const allowed = new Set([...(allowlist[srcTop] ?? layers[srcTop] ?? []), srcTop]);
		for (const dstTop of deps) {
			if (!governed.has(dstTop) || allowed.has(dstTop)) continue;
			const edgeKey = `${imp}:${srcTop}->${dstTop}`;
			if (baseline.has(edgeKey)) {
				seenBaseline.add(edgeKey);
			} else {
				violations.push({ edgeKey, source: imp, from: srcTop, to: dstTop });
			}
		}
	}

	return {
		id: mod.id,
		stack: "go",
		dir: mod.dir,
		packages: Object.keys(normalizedGraph),
		graph: normalizedGraph,
		cycles,
		violations,
		resolvedBaseline: [...baseline].filter((e) => !seenBaseline.has(e)).sort(),
	};
}

function analyzePythonModule(rootDir, mod, rule) {
	const base = mod.dir === "." ? rootDir : join(rootDir, mod.dir);
	const sourceRoots = rule?.sourceRoots ?? ["src"];
	const pyScript = `
import ast, json, sys
from pathlib import Path

root = Path(sys.argv[1])
base = Path(sys.argv[2])
src_roots = json.loads(sys.argv[3])
layers = json.loads(sys.argv[4])
allowlist = json.loads(sys.argv[5])
baseline = set(json.loads(sys.argv[6]))

governed = set(layers.keys()) | set(allowlist.keys())
graph = {}
violations = []
seen_baseline = set()

def top_unit(parts):
    for p in parts:
        if p in governed:
            return p
    return parts[0] if parts else None

for sr_name in src_roots:
    sr = base / sr_name
    if not sr.exists():
        continue
    for py_file in sorted(sr.rglob("*.py")):
        rel = py_file.relative_to(sr)
        if len(rel.parts) < 2:
            continue
        src_u = top_unit(rel.parts[:-1])
        if not src_u:
            continue
        graph.setdefault(src_u, set())
        repo_rel = py_file.relative_to(root).as_posix()
        try:
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        except SyntaxError:
            continue
        for node in ast.walk(tree):
            mods = []
            if isinstance(node, ast.Import):
                mods = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module:
                mods = [node.module]
            for m in mods:
                parts = tuple(m.split("."))
                dst_u = next((p for p in parts if p in governed), None)
                if dst_u and dst_u != src_u:
                    graph[src_u].add(dst_u)
                    if src_u in governed:
                        allowed = set(allowlist.get(src_u, layers.get(src_u, []))) | {src_u}
                        if dst_u not in allowed:
                            edge_key = f"{repo_rel}:{src_u}->{dst_u}"
                            if edge_key in baseline:
                                seen_baseline.add(edge_key)
                            else:
                                violations.append({"edgeKey": edge_key, "source": repo_rel, "from": src_u, "to": dst_u})

out = {
    "graph": {k: sorted(v) for k, v in sorted(graph.items())},
    "violations": violations,
    "resolvedBaseline": sorted(baseline - seen_baseline),
}
print(json.dumps(out))
`;
	const proc = spawnSync(
		"python3",
		[
			"-c",
			pyScript,
			rootDir,
			base,
			JSON.stringify(sourceRoots),
			JSON.stringify(rule?.layers ?? {}),
			JSON.stringify(rule?.allowlist ?? {}),
			JSON.stringify(rule?.baseline ?? []),
		],
		{ encoding: "utf8" },
	);
	if (proc.error || proc.status !== 0) {
		return {
			id: mod.id,
			stack: "python",
			dir: mod.dir,
			skipped: proc.error ? "python3 unavailable" : proc.stderr.trim(),
			packages: [],
			graph: {},
			cycles: [],
			violations: [],
			resolvedBaseline: [],
		};
	}
	const parsed = JSON.parse(proc.stdout);
	const dedupViolations = [...new Map(parsed.violations.map((v) => [v.edgeKey, v])).values()];
	return {
		id: mod.id,
		stack: "python",
		dir: mod.dir,
		packages: Object.keys(parsed.graph),
		graph: parsed.graph,
		cycles: findCycles(parsed.graph),
		violations: dedupViolations,
		resolvedBaseline: parsed.resolvedBaseline,
	};
}

function analyzeTsModule(rootDir, mod, rule) {
	const base = mod.dir === "." ? rootDir : join(rootDir, mod.dir);
	const sourceRoots = rule?.sourceRoots ?? ["src"];
	const layers = rule?.layers ?? {};
	const allowlist = rule?.allowlist ?? {};
	const baseline = new Set(rule?.baseline ?? []);
	const seenBaseline = new Set();
	const governed = new Set([...Object.keys(layers), ...Object.keys(allowlist)]);
	const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"]);
	const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[^"'()]*?from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

	const graph = {};
	const violationsMap = new Map();

	function walkCode(dir, out = []) {
		if (!existsSync(dir)) return out;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walkCode(full, out);
			else if (CODE_EXTS.has(extname(entry.name))) out.push(full);
		}
		return out;
	}

	for (const srName of sourceRoots) {
		const srcRoot = join(base, srName);
		for (const file of walkCode(srcRoot)) {
			const rel = relative(srcRoot, file).replaceAll("\\", "/");
			const parts = rel.split("/");
			if (parts.length < 2) continue;
			const srcUnit = parts.slice(0, -1).find((p) => governed.has(p)) ?? parts[0];
			if (!graph[srcUnit]) graph[srcUnit] = new Set();
			const repoRel = relative(rootDir, file).replaceAll("\\", "/");
			const content = readFileSync(file, "utf8");
			IMPORT_RE.lastIndex = 0;
			let match;
			while ((match = IMPORT_RE.exec(content)) !== null) {
				const spec = match[1] || match[2];
				if (!spec) continue;
				let dstParts = null;
				if (spec.startsWith(".")) {
					const targetRel = relative(srcRoot, resolve(dirname(file), spec)).replaceAll("\\", "/");
					if (!targetRel.startsWith("..")) dstParts = targetRel.split("/");
				} else if (spec.startsWith("@/")) {
					dstParts = spec.slice(2).split("/");
				}
				if (!dstParts || dstParts.length === 0) continue;
				const dstUnit = dstParts.find((p) => governed.has(p)) ?? dstParts[0];
				if (!dstUnit || dstUnit === srcUnit) continue;
				graph[srcUnit].add(dstUnit);

				if (governed.has(srcUnit) && governed.has(dstUnit)) {
					const allowed = new Set([...(allowlist[srcUnit] ?? layers[srcUnit] ?? []), srcUnit]);
					if (!allowed.has(dstUnit)) {
						const edgeKey = `${repoRel}:${srcUnit}->${dstUnit}`;
						if (baseline.has(edgeKey)) {
							seenBaseline.add(edgeKey);
						} else {
							violationsMap.set(edgeKey, { edgeKey, source: repoRel, from: srcUnit, to: dstUnit });
						}
					}
				}
			}
		}
	}

	const normalizedGraph = Object.fromEntries(
		Object.entries(graph)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([k, v]) => [k, [...v].sort()]),
	);

	return {
		id: mod.id,
		stack: "ts",
		dir: mod.dir,
		packages: Object.keys(normalizedGraph),
		graph: normalizedGraph,
		cycles: findCycles(normalizedGraph),
		violations: [...violationsMap.values()],
		resolvedBaseline: [...baseline].filter((e) => !seenBaseline.has(e)).sort(),
	};
}

export function analyzeArchitecture(rootDir, modules, archRules) {
	const absRoot = resolve(rootDir);
	const results = [];
	for (const mod of modules) {
		const rule = findModuleRule(archRules, mod.stack, mod.dir);
		if (mod.stack === "go") results.push(analyzeGoModule(absRoot, mod, rule));
		else if (mod.stack === "python") results.push(analyzePythonModule(absRoot, mod, rule));
		else if (mod.stack === "ts") results.push(analyzeTsModule(absRoot, mod, rule));
	}
	return results;
}
