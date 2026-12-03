import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	buildModulesFromStackDirs,
	detectRepoMetadata,
	getPackageVersion,
	resolveInitConfig,
} from "./config.mjs";
import { analyzeArchitecture, discoverContracts, discoverModules } from "./discover.mjs";
import { hasManagedMarker, mergeGitignore, sha256, writeManagedFile } from "./fs-utils.mjs";
import { bootstrapGitHub, inspectGitHubDrift } from "./github.mjs";
import { buildGitignoreEntries, buildManagedFileSpecs, renderHarnessManifest } from "./init.mjs";
import { renderCodeownersContent } from "./templates/guards.mjs";

const SYNC_DRIVEN_PATHS = new Set([
	"scripts/ci-changes.py",
	".github/workflows/ci.yml",
	".agents/skills/git-workflow/scripts/setup-worktree",
	".agents/skills/git-workflow/scripts/worktree-runtime.mjs",
	"scripts/check-architecture-py.py",
	"scripts/check-architecture-ts.mjs",
	"scripts/check-architecture-go.py",
]);

function readJson(p) {
	if (!existsSync(p)) return null;
	return JSON.parse(readFileSync(p, "utf8"));
}

function defaultModuleArch(mod) {
	if (mod.stack === "python") {
		return {
			id: mod.id,
			dir: mod.dir,
			sourceRoots: ["src"],
			layers: {
				core: [],
				domain: ["core"],
				storage: ["core", "domain"],
				runtime: ["core", "domain", "storage"],
				transport: ["core", "domain", "storage", "runtime"],
			},
			allowlist: {},
			baseline: [],
		};
	}
	if (mod.stack === "ts") {
		return {
			id: mod.id,
			dir: mod.dir,
			sourceRoots: ["src"],
			layers: {
				shared: [],
				core: ["shared"],
				domain: ["shared", "core"],
				features: ["shared", "core", "domain"],
				app: ["shared", "core", "domain", "features"],
			},
			allowlist: {},
			baseline: [],
		};
	}
	return {
		id: mod.id,
		dir: mod.dir,
		internalPrefix: "internal",
		layers: {
			core: [],
			domain: ["core"],
			storage: ["core", "domain"],
			runtime: ["core", "domain", "storage"],
			transport: ["core", "domain", "storage", "runtime"],
		},
		allowlist: {},
		baseline: [],
	};
}

function findStaleDomainPaths(rootDir, ownership) {
	const stale = [];
	for (const [domain, info] of Object.entries(ownership?.domains ?? {})) {
		if (domain === "infra" || domain === "docs") continue;
		for (const pattern of info.paths ?? []) {
			if (pattern.includes("*") && !pattern.endsWith("/**")) continue;
			const base = pattern.endsWith("/**") ? pattern.slice(0, -3) : pattern;
			if (!base || base === "." || base.includes("*")) continue;
			// Only flag top-level module dirs that look deleted once repo has real modules
			if (!existsSync(join(rootDir, base))) {
				stale.push({ domain, path: pattern });
			}
		}
	}
	return stale;
}

function reconcileModules(existingModules, discoveredModules) {
	// Empty freshly-initialized repo (no manifests on disk yet): preserve declared modules
	if (discoveredModules.length === 0) {
		return {
			nextModules: existingModules,
			added: [],
			removed: [],
			emptyRepo: true,
		};
	}

	const existingByKey = new Map(existingModules.map((m) => [`${m.stack}:${m.dir}`, m]));
	const discoveredByKey = new Map(
		discoveredModules.map((m) => [
			`${m.stack}:${m.dir}`,
			{ id: m.id, stack: m.stack, dir: m.dir, manifest: m.manifest },
		]),
	);

	const added = [];
	const removed = [];
	for (const [key, mod] of discoveredByKey.entries()) {
		if (!existingByKey.has(key)) added.push(mod);
	}
	for (const [key, mod] of existingByKey.entries()) {
		if (!discoveredByKey.has(key)) removed.push(mod);
	}

	const nextModules = [...discoveredByKey.values()].sort(
		(a, b) => a.dir.localeCompare(b.dir) || a.stack.localeCompare(b.stack),
	);
	return { nextModules, added, removed, emptyRepo: false };
}

function reconcileOwnership(existingOwnership, nextModules, discoveredContractGlobs, ownerHandle, layout) {
	const next = structuredClone(
		existingOwnership || {
			_managedBy: "repo-harness",
			schemaVersion: 1,
			defaultOwner: ownerHandle,
			contracts: {
				description:
					"Read-only shared contracts during parallel agent runs. Modify via a dedicated Contract PR with AGENT_SCOPE=contracts.",
				paths: [],
				owners: [ownerHandle],
			},
			domains: {},
		},
	);

	const addedDomains = [];
	const addedContracts = [];

	const existingContracts = new Set(next.contracts?.paths ?? []);
	for (const glob of discoveredContractGlobs) {
		if (!existingContracts.has(glob)) {
			existingContracts.add(glob);
			addedContracts.push(glob);
		}
	}
	next.contracts = {
		...(next.contracts || {}),
		paths: [...existingContracts].sort(),
		owners: next.contracts?.owners?.length ? next.contracts.owners : [next.defaultOwner || ownerHandle],
	};

	const coveredDirs = new Set();
	for (const info of Object.values(next.domains ?? {})) {
		for (const p of info.paths ?? []) {
			if (p.endsWith("/**")) coveredDirs.add(p.slice(0, -3));
		}
	}

	for (const mod of nextModules) {
		if (mod.dir === ".") {
			if (layout === "single" && Object.keys(next.domains ?? {}).some((d) => d === "app")) {
				continue;
			}
			continue;
		}
		if (coveredDirs.has(mod.dir)) continue;
		const domainName = next.domains[mod.id] ? `${mod.id}-${mod.stack}` : mod.id;
		next.domains[domainName] = {
			stack: mod.stack,
			paths: [`${mod.dir}/**`],
			owners: [next.defaultOwner || ownerHandle],
		};
		addedDomains.push({ domain: domainName, path: `${mod.dir}/**` });
		coveredDirs.add(mod.dir);
	}

	return { nextOwnership: next, addedDomains, addedContracts };
}

function reconcileCustomEdges(existingEdges, nextModules, contractConsumers) {
	const merged = structuredClone(existingEdges || {});
	const addedEdges = [];
	const backendMods = nextModules.filter((m) => m.stack === "go" || m.stack === "python");
	for (const consumer of contractConsumers) {
		const consumerMod = nextModules.find((m) => m.dir === consumer.dir);
		if (!consumerMod) continue;
		for (const backend of backendMods) {
			if (backend.id === consumerMod.id) continue;
			const list = merged[backend.id] ?? [];
			if (!list.includes(consumerMod.id)) {
				merged[backend.id] = [...list, consumerMod.id].sort();
				addedEdges.push(`${backend.id} -> ${consumerMod.id}`);
			}
		}
	}
	return { customEdges: merged, addedEdges };
}

function reconcileArchRules(existingArchRules, nextModules, archAnalysis, ratchetBaseline) {
	const next = structuredClone(
		existingArchRules || {
			_managedBy: "repo-harness",
			schemaVersion: 2,
			note: "Declarative dependency layering, allowlist, and baseline ratchet rules. New violations fail CI.",
			stacks: {},
		},
	);
	next.schemaVersion = 2;
	next.stacks = next.stacks || {};

	const addedArchModules = [];
	const baselineAdded = [];
	const baselinePruned = [];

	const analysisByKey = new Map(archAnalysis.map((a) => [`${a.stack}:${a.dir}`, a]));
	const stacksPresent = [...new Set(nextModules.map((m) => m.stack))];

	for (const stack of stacksPresent) {
		const stackMods = nextModules.filter((m) => m.stack === stack);
		let stackCfg = next.stacks[stack];
		if (!stackCfg) {
			const first = defaultModuleArch(stackMods[0]);
			stackCfg = { ...first, modules: [] };
			next.stacks[stack] = stackCfg;
		}
		if (!Array.isArray(stackCfg.modules) || stackCfg.modules.length === 0) {
			// Migrate v1 single-dir stack config cleanly into modules[]
			stackCfg.modules = [
				{
					id: stackMods.find((m) => m.dir === stackCfg.dir)?.id || stack,
					dir: stackCfg.dir ?? stackMods[0].dir,
					...(stack === "go"
						? { internalPrefix: stackCfg.internalPrefix || "internal" }
						: { sourceRoots: stackCfg.sourceRoots || ["src"] }),
					layers: stackCfg.layers || defaultModuleArch(stackMods[0]).layers,
					allowlist: stackCfg.allowlist || {},
					baseline: stackCfg.baseline || [],
				},
			];
		}

		for (const mod of stackMods) {
			let entry = stackCfg.modules.find((m) => m.dir === mod.dir);
			if (!entry) {
				entry = defaultModuleArch(mod);
				stackCfg.modules.push(entry);
				addedArchModules.push(`${stack}:${mod.dir}`);
			}

			if (ratchetBaseline) {
				const report = analysisByKey.get(`${stack}:${mod.dir}`);
				if (report) {
					const cur = new Set(entry.baseline ?? []);
					for (const resolved of report.resolvedBaseline) {
						if (cur.delete(resolved)) baselinePruned.push(resolved);
					}
					for (const v of report.violations) {
						if (!cur.has(v.edgeKey)) {
							cur.add(v.edgeKey);
							baselineAdded.push(v.edgeKey);
						}
					}
					entry.baseline = [...cur].sort();
				}
			}
		}
	}

	return { nextArchRules: next, addedArchModules, baselineAdded, baselinePruned };
}

function classifyManagedUpdates(rootDir, specs, storedChecksums, upgradeAll, force) {
	const plan = [];
	for (const spec of specs) {
		const abs = join(rootDir, spec.path);
		const normalized = spec.content.endsWith("\n") ? spec.content : `${spec.content}\n`;
		const nextChecksum = sha256(normalized);

		if (!existsSync(abs)) {
			if (upgradeAll || SYNC_DRIVEN_PATHS.has(spec.path)) {
				plan.push({ path: spec.path, status: "create", executable: spec.executable, content: normalized, nextChecksum });
			}
			continue;
		}
		const existing = readFileSync(abs, "utf8");
		const existingChecksum = sha256(existing);
		if (existing === normalized) {
			plan.push({ path: spec.path, status: "unchanged", nextChecksum });
			continue;
		}
		if (!upgradeAll && !SYNC_DRIVEN_PATHS.has(spec.path)) {
			// Outside sync-driven scope unless --upgrade is explicitly requested
			plan.push({ path: spec.path, status: "upgrade-available", nextChecksum, existingChecksum });
			continue;
		}
		if (!force && !hasManagedMarker(existing)) {
			plan.push({ path: spec.path, status: "user-owned", reason: "no managed marker", existingChecksum });
			continue;
		}
		const recorded = storedChecksums?.[spec.path];
		if (!force && recorded && existingChecksum !== recorded) {
			plan.push({
				path: spec.path,
				status: "conflict",
				reason: "modified locally since last init/sync",
				existingChecksum,
				nextChecksum,
			});
			continue;
		}
		plan.push({ path: spec.path, status: "update", executable: spec.executable, content: normalized, nextChecksum });
	}
	return plan;
}

export function syncRepository(targetDir, options = {}) {
	const absDir = resolve(targetDir);
	const harnessPath = join(absDir, ".agents", "harness.json");
	const ownershipPath = join(absDir, ".agents", "ownership.json");
	const archRulesPath = join(absDir, ".agents", "arch-rules.json");

	const discoveredModules = discoverModules(absDir);
	const discoveredContracts = discoverContracts(absDir);
	const existingHarness = readJson(harnessPath);

	// Uninitialized repo diagnostic mode (read-only)
	if (!existingHarness) {
		const archAnalysis = analyzeArchitecture(absDir, discoveredModules, null);
		const meta = detectRepoMetadata(absDir);
		const stacks = [...new Set(discoveredModules.map((m) => m.stack))];
		const recommendedCmd =
			stacks.length > 0
				? `repo-harness init "${absDir}" --stacks ${stacks.join(",")} --owner ${meta.ownerHandle}`
				: `repo-harness init "${absDir}" --stacks <python|ts|go> --owner ${meta.ownerHandle}`;
		return {
			initialized: false,
			ok: !options.check,
			hasDrift: true,
			targetDir: absDir,
			discoveredModules: discoveredModules.map(({ id, stack, dir, manifest }) => ({ id, stack, dir, manifest })),
			discoveredContracts,
			architecture: archAnalysis,
			recommendedCommand: recommendedCmd,
		};
	}

	const existingOwnership = readJson(ownershipPath);
	const existingArchRules = readJson(archRulesPath);
	const existingModules =
		Array.isArray(existingHarness.modules) && existingHarness.modules.length > 0
			? existingHarness.modules
			: buildModulesFromStackDirs(existingHarness.stacks || [], existingHarness.stackDirs || {});

	const { nextModules, added: addedModules, removed: removedModules, emptyRepo } = reconcileModules(
		existingModules,
		discoveredModules,
	);
	const nextStacks = [...new Set(nextModules.map((m) => m.stack))];
	const nextLayout = nextModules.length > 1 || nextModules.some((m) => m.dir !== ".") ? "monorepo" : "single";
	const nextStackDirs = {};
	for (const mod of nextModules) {
		if (!(mod.stack in nextStackDirs)) nextStackDirs[mod.stack] = mod.dir;
	}

	const { nextOwnership, addedDomains, addedContracts } = reconcileOwnership(
		existingOwnership,
		nextModules,
		discoveredContracts.globs,
		existingHarness.ownerHandle || "@owner",
		nextLayout,
	);
	const staleDomainPaths = emptyRepo ? [] : findStaleDomainPaths(absDir, nextOwnership);

	const { customEdges, addedEdges } = reconcileCustomEdges(
		existingHarness.customEdges,
		nextModules,
		discoveredContracts.consumers,
	);

	const archAnalysis = analyzeArchitecture(absDir, nextModules, existingArchRules);
	const { nextArchRules, addedArchModules, baselineAdded, baselinePruned } = reconcileArchRules(
		existingArchRules,
		nextModules,
		archAnalysis,
		Boolean(options.ratchetBaseline),
	);

	const reconciledConfig = resolveInitConfig(absDir, {
		stacks: nextStacks.join(","),
		layout: nextLayout,
		modules: nextModules,
		runtime: existingHarness.runtime || "ports",
		githubMode: existingHarness.github?.mode || "auto",
		owner: existingHarness.ownerHandle || "@owner",
		repo: existingHarness.repoSlug || "",
		contracts: nextOwnership.contracts?.paths || existingHarness.contracts || ["contracts/**"],
		contractConsumers: discoveredContracts.consumers,
		customEdges,
		domains: nextOwnership.domains,
		dryRun: !options.apply,
		force: Boolean(options.force),
	});
	// Preserve exact stackDirs for multi-module repos
	reconciledConfig.stackDirs = nextStackDirs;
	reconciledConfig.modules = nextModules;

	const managedSpecs = buildManagedFileSpecs(reconciledConfig).filter(
		(s) => s.path !== ".agents/ownership.json" && s.path !== ".github/CODEOWNERS" && s.path !== ".agents/arch-rules.json",
	);
	const filePlan = classifyManagedUpdates(
		absDir,
		managedSpecs,
		existingHarness.managedChecksums || {},
		Boolean(options.upgrade),
		Boolean(options.force),
	);

	// Check CODEOWNERS parity
	const expectedCodeowners = renderCodeownersContent({
		ownerHandle: nextOwnership.defaultOwner || existingHarness.ownerHandle || "@owner",
		contracts: nextOwnership.contracts?.paths || [],
		domains: nextOwnership.domains || {},
	});
	const codeownersPath = join(absDir, ".github", "CODEOWNERS");
	const codeownersDrifted = !existsSync(codeownersPath) || readFileSync(codeownersPath, "utf8") !== expectedCodeowners;

	// Optional GitHub remote drift check
	const githubDrift = options.checkGitHub || options.fixGitHub
		? inspectGitHubDrift(absDir, { runGh: options.runGh, repo: options.repo })
		: null;

	const cycles = archAnalysis.flatMap((a) => a.cycles.map((c) => ({ module: a.id, cycle: c })));
	const archViolations = archAnalysis.flatMap((a) => a.violations.map((v) => ({ module: a.id, ...v })));
	const resolvedBaseline = archAnalysis.flatMap((a) => a.resolvedBaseline.map((e) => ({ module: a.id, edge: e })));

	const pendingFileWrites = filePlan.filter((f) => f.status === "create" || f.status === "update");
	const conflicts = filePlan.filter((f) => f.status === "conflict");
	const upgradesAvailable = filePlan.filter((f) => f.status === "upgrade-available");

	const hasDrift =
		addedModules.length > 0 ||
		removedModules.length > 0 ||
		addedDomains.length > 0 ||
		addedContracts.length > 0 ||
		addedEdges.length > 0 ||
		addedArchModules.length > 0 ||
		codeownersDrifted ||
		pendingFileWrites.length > 0 ||
		conflicts.length > 0 ||
		(githubDrift ? !githubDrift.ok : false);

	const applied = [];
	let githubFixResult = null;

	if (options.apply) {
		const nextChecksums = { ...(existingHarness.managedChecksums || {}) };
		// Record unchanged checksums too
		for (const item of filePlan) {
			if (item.status === "unchanged" && item.nextChecksum) {
				nextChecksums[item.path] = item.nextChecksum;
			}
		}

		// 1. Write ownership.json & CODEOWNERS
		const nextOwnershipStr = `${JSON.stringify(nextOwnership, null, 2)}\n`;
		if (!existsSync(ownershipPath) || readFileSync(ownershipPath, "utf8") !== nextOwnershipStr) {
			writeFileSync(ownershipPath, nextOwnershipStr, "utf8");
			applied.push({ path: ".agents/ownership.json", action: "updated" });
		}
		nextChecksums[".agents/ownership.json"] = sha256(nextOwnershipStr);

		if (codeownersDrifted) {
			const res = writeManagedFile(absDir, ".github/CODEOWNERS", expectedCodeowners, { force: true });
			applied.push(res);
		}
		nextChecksums[".github/CODEOWNERS"] = sha256(expectedCodeowners);

		// 2. Write arch-rules.json
		const nextArchStr = `${JSON.stringify(nextArchRules, null, 2)}\n`;
		if (!existsSync(archRulesPath) || readFileSync(archRulesPath, "utf8") !== nextArchStr) {
			writeFileSync(archRulesPath, nextArchStr, "utf8");
			applied.push({ path: ".agents/arch-rules.json", action: "updated" });
		}
		nextChecksums[".agents/arch-rules.json"] = sha256(nextArchStr);

		// 3. Apply safe managed file creates/updates
		for (const item of pendingFileWrites) {
			const res = writeManagedFile(absDir, item.path, item.content, {
				executable: item.executable,
				force: Boolean(options.force),
				expectedChecksums: existingHarness.managedChecksums || {},
			});
			applied.push(res);
			if (res.action === "created" || res.action === "updated" || res.action === "unchanged") {
				nextChecksums[item.path] = res.checksum;
			}
		}

		// 4. Refresh .gitignore managed entries
		const giRes = mergeGitignore(absDir, buildGitignoreEntries(reconciledConfig), { dryRun: false });
		if (giRes.action !== "unchanged") applied.push(giRes);

		// 5. Update .agents/harness.json
		const manifestConfig = {
			...reconciledConfig,
			harnessVersion: options.upgrade ? getPackageVersion() : existingHarness.harnessVersion || getPackageVersion(),
		};
		const sortedChecksums = Object.fromEntries(Object.entries(nextChecksums).sort(([a], [b]) => a.localeCompare(b)));
		const manifestStr = renderHarnessManifest(manifestConfig, sortedChecksums);
		if (readFileSync(harnessPath, "utf8") !== manifestStr) {
			writeFileSync(harnessPath, manifestStr, "utf8");
			applied.push({ path: ".agents/harness.json", action: "updated" });
		}

		// 6. Optional GitHub fix
		if (options.fixGitHub && githubDrift && !githubDrift.ok) {
			githubFixResult = bootstrapGitHub(absDir, { runGh: options.runGh, repo: options.repo });
		}
	}

	const ok = options.check
		? !hasDrift && cycles.length === 0 && archViolations.length === 0
		: conflicts.length === 0 && (!githubFixResult || githubFixResult.ok);

	return {
		initialized: true,
		ok,
		hasDrift,
		mode: options.apply ? "apply" : options.check ? "check" : "dry-run",
		targetDir: absDir,
		harnessVersion: {
			current: existingHarness.harnessVersion || "unknown",
			available: getPackageVersion(),
		},
		modules: {
			emptyRepo,
			current: nextModules,
			added: addedModules,
			removed: removedModules,
		},
		ownership: {
			addedDomains,
			addedContracts,
			staleDomainPaths,
			codeownersDrifted,
		},
		contracts: {
			globs: nextOwnership.contracts?.paths || [],
			consumers: discoveredContracts.consumers,
			addedEdges,
			customEdges,
		},
		architecture: {
			modules: archAnalysis,
			addedArchModules,
			cycles,
			violations: archViolations,
			resolvedBaseline,
			baselineAdded,
			baselinePruned,
		},
		managedFiles: {
			pending: pendingFileWrites.map(({ path, status }) => ({ path, status })),
			conflicts: conflicts.map(({ path, reason }) => ({ path, reason })),
			upgradesAvailable: upgradesAvailable.map(({ path }) => path),
		},
		github: githubDrift,
		githubFix: githubFixResult,
		applied,
	};
}

export function formatSyncReport(report) {
	const lines = [];
	if (!report.initialized) {
		lines.push(`repo-harness sync (uninitialized repository diagnostic): ${report.targetDir}`);
		lines.push(`  Discovered modules (${report.discoveredModules.length}):`);
		for (const m of report.discoveredModules) {
			lines.push(`    - [${m.stack}] ${m.dir} (${m.manifest})`);
		}
		if (report.discoveredContracts.globs.length > 0) {
			lines.push(`  Discovered contracts: ${report.discoveredContracts.globs.join(", ")}`);
		}
		if (report.discoveredContracts.consumers.length > 0) {
			lines.push(
				`  Contract consumers: ${report.discoveredContracts.consumers.map((c) => `${c.dir} (${c.checkScript || "orval"})`).join(", ")}`,
			);
		}
		for (const mod of report.architecture) {
			if (mod.cycles.length > 0) {
				lines.push(`  Cycles in ${mod.id}: ${mod.cycles.map((c) => c.join(" <-> ")).join("; ")}`);
			} else if (mod.packages.length > 0) {
				lines.push(`  Observed packages in ${mod.id} (${mod.stack}): ${mod.packages.join(", ")}`);
			}
		}
		lines.push(`\nRecommended onboarding command:\n  ${report.recommendedCommand}`);
		return `${lines.join("\n")}\n`;
	}

	lines.push(`repo-harness sync [${report.mode}] ${report.targetDir}`);
	lines.push(`  Version: repo=${report.harnessVersion.current}, plugin=${report.harnessVersion.available}`);
	lines.push(
		`  Modules (${report.modules.current.length}): ` +
			report.modules.current.map((m) => `${m.id}[${m.stack}@${m.dir}]`).join(", "),
	);
	if (report.modules.added.length > 0) {
		lines.push(`    + added: ${report.modules.added.map((m) => `${m.id}(${m.dir})`).join(", ")}`);
	}
	if (report.modules.removed.length > 0) {
		lines.push(`    - missing on disk: ${report.modules.removed.map((m) => `${m.id}(${m.dir})`).join(", ")}`);
	}

	if (report.ownership.addedDomains.length > 0) {
		lines.push(`  Ownership new domains: ${report.ownership.addedDomains.map((d) => `${d.domain}=${d.path}`).join(", ")}`);
	}
	if (report.ownership.addedContracts.length > 0) {
		lines.push(`  Contracts newly discovered: ${report.ownership.addedContracts.join(", ")}`);
	}
	if (report.ownership.staleDomainPaths.length > 0) {
		lines.push(
			`  Ownership stale paths (manual review): ${report.ownership.staleDomainPaths.map((s) => `${s.domain}:${s.path}`).join(", ")}`,
		);
	}
	if (report.ownership.codeownersDrifted) {
		lines.push("  CODEOWNERS: drifted from .agents/ownership.json");
	}
	if (report.contracts.addedEdges.length > 0) {
		lines.push(`  Cross-module CI edges added: ${report.contracts.addedEdges.join(", ")}`);
	}

	if (report.architecture.cycles.length > 0) {
		lines.push(`  Architecture cycles (${report.architecture.cycles.length}):`);
		for (const c of report.architecture.cycles) {
			lines.push(`    ! ${c.module}: ${c.cycle.join(" <-> ")}`);
		}
	}
	if (report.architecture.violations.length > 0) {
		lines.push(`  Architecture violations (${report.architecture.violations.length}):`);
		for (const v of report.architecture.violations.slice(0, 10)) {
			lines.push(`    ! [${v.module}] ${v.edgeKey}`);
		}
	}
	if (report.architecture.resolvedBaseline.length > 0) {
		lines.push(`  Resolved baseline items (${report.architecture.resolvedBaseline.length}) ready to prune with --ratchet-baseline --apply`);
	}
	if (report.architecture.baselineAdded.length > 0 || report.architecture.baselinePruned.length > 0) {
		lines.push(
			`  Ratchet baseline updated: +${report.architecture.baselineAdded.length} frozen, -${report.architecture.baselinePruned.length} pruned`,
		);
	}

	if (report.managedFiles.pending.length > 0) {
		lines.push(`  Managed files to sync (${report.managedFiles.pending.length}):`);
		for (const f of report.managedFiles.pending) {
			lines.push(`    [${f.status}] ${f.path}`);
		}
	}
	if (report.managedFiles.conflicts.length > 0) {
		lines.push(`  Managed file conflicts (${report.managedFiles.conflicts.length}, skipped without --force):`);
		for (const c of report.managedFiles.conflicts) {
			lines.push(`    [conflict] ${c.path} (${c.reason})`);
		}
	}
	if (report.managedFiles.upgradesAvailable.length > 0) {
		lines.push(
			`  Harness script upgrades available (${report.managedFiles.upgradesAvailable.length}): rerun with --upgrade --apply`,
		);
	}

	if (report.github) {
		if (report.github.ok) {
			lines.push(`  GitHub remote (${report.github.repo}): in sync (${report.github.expectedMode})`);
		} else {
			lines.push(`  GitHub remote drift (${report.github.repo}):`);
			for (const d of report.github.drift) lines.push(`    ! ${d}`);
		}
	}
	if (report.githubFix) {
		lines.push(`  GitHub fix: ${report.githubFix.summary}`);
	}

	if (report.applied.length > 0) {
		lines.push(`  Applied (${report.applied.length}):`);
		for (const item of report.applied) {
			lines.push(`    [${item.action}] ${item.path}`);
		}
	}

	if (!report.hasDrift && report.architecture.cycles.length === 0 && report.architecture.violations.length === 0) {
		lines.push("Status: repository harness is in sync.");
	} else if (report.mode === "dry-run") {
		lines.push("Status: drift detected (dry-run; rerun with --apply to reconcile).");
	} else if (report.mode === "check") {
		lines.push(report.ok ? "Status: check passed." : "Status: check failed (drift or architecture issues detected).");
	} else {
		lines.push(report.ok ? "Status: sync applied cleanly." : "Status: sync completed with conflicts/warnings.");
	}
	return `${lines.join("\n")}\n`;
}
