#!/usr/bin/env node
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
const IMPORT_RE = /(?:import|export)\s+(?:type\s+)?(?:[^"'()]*?from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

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
			const rel = relative(srcRoot, file).replaceAll("\\", "/");
			const parts = rel.split("/");
			const srcLayer = layerOf(parts.slice(0, -1), layerSet);
			if (!srcLayer) continue;
			scanned += 1;
			const allowedSrc = allowlist[srcLayer] ?? layers[srcLayer] ?? [];
			const allowed = new Set([...allowedSrc, srcLayer]);
			const repoRel = relative(ROOT, file).replaceAll("\\", "/");
			const lines = readFileSync(file, "utf8").split("\n");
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
						const targetRel = relative(srcRoot, resolvedTarget).replaceAll("\\", "/");
						if (!targetRel.startsWith("..")) {
							targetLayer = layerOf(targetRel.split("/"), layerSet);
						}
					} else if (spec.startsWith("@/")) {
						targetLayer = layerOf(spec.slice(2).split("/"), layerSet);
					}
					if (targetLayer && !allowed.has(targetLayer)) {
						const edgeKey = `${repoRel}:${srcLayer}->${targetLayer}`;
						if (baseline.has(edgeKey)) {
							seenBaseline.add(edgeKey);
							continue;
						}
						violations.push(
							`${repoRel}:${idx + 1}: layer '${srcLayer}' must not import layer '${targetLayer}' (via '${spec}'). Allowed: ${[...allowed].sort().join(", ")}`,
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
	process.stdout.write("check-architecture-ts: no ts rules configured; skipping\n");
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
	for (const v of allViolations) process.stderr.write(`ARCH_VIOLATION: ${v}\n`);
	process.exit(1);
}
const staleNote = totalStale > 0 ? ` (${totalStale} resolved baseline item(s) can be pruned via sync)` : "";
process.stdout.write(`check-architecture-ts: OK (${totalScanned} layered file(s) scanned)${staleNote}\n`);
