import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const SUPPORTED_STACKS = ["python", "ts", "go"];
export const SUPPORTED_RUNTIMES = ["none", "ports", "docker"];
export const SUPPORTED_GITHUB_MODES = ["auto", "native", "local-guard"];
export const SUPPORTED_LAYOUTS = ["single", "monorepo"];

export function getPackageVersion() {
	const pkgPath = new URL("../package.json", import.meta.url);
	return JSON.parse(readFileSync(pkgPath, "utf8")).version;
}

function tryCommand(command, args, cwd) {
	try {
		return execFileSync(command, args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return "";
	}
}

export function parseGitHubRemote(remoteUrl) {
	if (!remoteUrl) return null;
	// Supports git@github.com:owner/repo.git, https://github.com/owner/repo(.git), ssh://git@github.com/owner/repo.git
	const match = remoteUrl.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
	if (!match) return null;
	return { owner: match[1], name: match[2], slug: `${match[1]}/${match[2]}` };
}

export function detectRepoMetadata(targetDir) {
	const absDir = resolve(targetDir);
	const remoteUrl = tryCommand("git", ["remote", "get-url", "origin"], absDir);
	const parsed = parseGitHubRemote(remoteUrl);
	let ghUser = "";
	if (!parsed) {
		ghUser = tryCommand("gh", ["api", "user", "-q", ".login"], absDir);
	}
	const repoName = parsed?.name || basename(absDir) || "app";
	const ownerHandle = parsed?.owner
		? `@${parsed.owner}`
		: ghUser
			? `@${ghUser}`
			: "@owner";
	return {
		repoName,
		repoSlug: parsed?.slug || (ghUser ? `${ghUser}/${repoName}` : ""),
		ownerHandle,
		remoteUrl,
	};
}

export function detectExistingStacks(targetDir) {
	const found = [];
	const candidates = [
		{ stack: "go", paths: ["go.mod", "backend/go.mod", "services/go/go.mod"] },
		{ stack: "python", paths: ["pyproject.toml", "requirements.txt", "backend/pyproject.toml", "worker/pyproject.toml"] },
		{ stack: "ts", paths: ["package.json", "tsconfig.json", "frontend/package.json", "web/package.json"] },
	];
	for (const item of candidates) {
		if (item.paths.some((rel) => existsSync(join(targetDir, rel)))) {
			found.push(item.stack);
		}
	}
	return found;
}

export function parseStacks(raw) {
	if (!raw) return [];
	const items = raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean)
		.map((s) => (s === "typescript" ? "ts" : s === "py" ? "python" : s === "golang" ? "go" : s));
	const unique = [...new Set(items)];
	for (const stack of unique) {
		if (!SUPPORTED_STACKS.includes(stack)) {
			throw new Error(`Unsupported stack "${stack}". Expected one of: ${SUPPORTED_STACKS.join(", ")}`);
		}
	}
	return unique;
}

export function parseDirOverrides(raw) {
	const overrides = {};
	if (!raw) return overrides;
	for (const pair of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
		const eq = pair.indexOf("=");
		if (eq <= 0) {
			throw new Error(`Invalid --dirs entry "${pair}". Expected format stack=dir (e.g. go=backend,ts=frontend).`);
		}
		const stackList = parseStacks(pair.slice(0, eq));
		const dir = pair.slice(eq + 1).replace(/^\/+|\/+$/g, "") || ".";
		if (dir.includes("..")) {
			throw new Error(`Invalid directory "${dir}" in --dirs: parent traversal is not allowed.`);
		}
		overrides[stackList[0]] = dir;
	}
	return overrides;
}

export function resolveStackDirs(stacks, layout, dirOverrides = {}) {
	const dirs = {};
	if (layout === "single" && stacks.length === 1) {
		dirs[stacks[0]] = dirOverrides[stacks[0]] ?? ".";
		return dirs;
	}

	const hasGo = stacks.includes("go");
	const hasPy = stacks.includes("python");
	const hasTs = stacks.includes("ts");

	if (hasGo && hasPy && hasTs) {
		dirs.go = "backend";
		dirs.python = "worker";
		dirs.ts = "frontend";
	} else if (hasGo && hasTs) {
		dirs.go = "backend";
		dirs.ts = "frontend";
	} else if (hasPy && hasTs) {
		dirs.python = "backend";
		dirs.ts = "frontend";
	} else if (hasGo && hasPy) {
		dirs.go = "services/go";
		dirs.python = "services/python";
	} else {
		for (const stack of stacks) {
			dirs[stack] = stack === "ts" ? "web" : "backend";
		}
	}

	for (const stack of stacks) {
		if (dirOverrides[stack]) {
			dirs[stack] = dirOverrides[stack];
		}
	}

	// Ensure distinct directories in monorepo layout
	const seen = new Map();
	for (const stack of stacks) {
		const dir = dirs[stack];
		if (seen.has(dir)) {
			throw new Error(`Stacks "${seen.get(dir)}" and "${stack}" cannot share directory "${dir}". Use --dirs to separate them.`);
		}
		seen.set(dir, stack);
	}
	return dirs;
}

export function buildDomains(stacks, stackDirs, layout, ownerHandle) {
	const domains = {};
	if (layout === "single" && stacks.length === 1 && stackDirs[stacks[0]] === ".") {
		const stack = stacks[0];
		if (stack === "go") {
			domains.app = { paths: ["cmd/**", "internal/**", "pkg/**", "go.mod", "go.sum"], owners: [ownerHandle] };
		} else if (stack === "python") {
			domains.app = { paths: ["src/**", "tests/**", "pyproject.toml", "uv.lock"], owners: [ownerHandle] };
		} else if (stack === "ts") {
			domains.app = { paths: ["src/**", "tests/**", "package.json", "tsconfig*.json"], owners: [ownerHandle] };
		}
	} else {
		for (const stack of stacks) {
			const dir = stackDirs[stack];
			const domainName = dir === "." ? stack : dir.replaceAll("/", "-");
			domains[domainName] = {
				stack,
				paths: dir === "." ? ["src/**"] : [`${dir}/**`],
				owners: [ownerHandle],
			};
		}
	}

	domains.infra = {
		paths: [
			".github/**",
			".githooks/**",
			".agents/**",
			".claude/**",
			".codex/**",
			".cursor/**",
			"scripts/**",
			"docker/**",
			"docker-compose*.yml",
			"Makefile",
		],
		owners: [ownerHandle],
	};
	domains.docs = {
		paths: ["docs/**", "README.md", "ROADMAP.md", "AGENTS.md"],
		owners: [ownerHandle],
	};
	return domains;
}

export function resolveInitConfig(targetDir, options = {}) {
	const absDir = resolve(targetDir);
	const meta = detectRepoMetadata(absDir);

	let stacks = parseStacks(options.stacks);
	if (stacks.length === 0) {
		stacks = detectExistingStacks(absDir);
	}
	if (stacks.length === 0) {
		throw new Error("No stack specified or detected. Pass --stacks <python|ts|go> (comma-separated for monorepos, e.g. --stacks go,ts).");
	}

	const layout = options.layout
		? options.layout.trim().toLowerCase()
		: stacks.length > 1
			? "monorepo"
			: "single";
	if (!SUPPORTED_LAYOUTS.includes(layout)) {
		throw new Error(`Unsupported layout "${layout}". Expected one of: ${SUPPORTED_LAYOUTS.join(", ")}`);
	}
	if (layout === "single" && stacks.length > 1) {
		throw new Error(`Layout "single" supports only one stack; got: ${stacks.join(", ")}. Use --layout monorepo.`);
	}

	const runtime = (options.runtime || "ports").trim().toLowerCase();
	if (!SUPPORTED_RUNTIMES.includes(runtime)) {
		throw new Error(`Unsupported runtime "${runtime}". Expected one of: ${SUPPORTED_RUNTIMES.join(", ")}`);
	}

	const githubMode = (options.githubMode || "auto").trim().toLowerCase();
	if (!SUPPORTED_GITHUB_MODES.includes(githubMode)) {
		throw new Error(`Unsupported github-mode "${githubMode}". Expected one of: ${SUPPORTED_GITHUB_MODES.join(", ")}`);
	}

	const dirOverrides = parseDirOverrides(options.dirs);
	const stackDirs = resolveStackDirs(stacks, layout, dirOverrides);

	let ownerHandle = (options.owner || meta.ownerHandle || "@owner").trim();
	if (!ownerHandle.startsWith("@")) {
		ownerHandle = `@${ownerHandle}`;
	}

	const repoSlug = (options.repo || meta.repoSlug || "").trim();
	const repoName = repoSlug ? repoSlug.split("/")[1] : meta.repoName;
	const projectSlug = repoName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";

	const contracts = options.contracts
		? options.contracts.split(",").map((s) => s.trim()).filter(Boolean)
		: ["contracts/**"];

	const domains = buildDomains(stacks, stackDirs, layout, ownerHandle);

	return {
		harnessVersion: getPackageVersion(),
		targetDir: absDir,
		repoName,
		projectSlug,
		repoSlug,
		ownerHandle,
		stacks,
		layout,
		stackDirs,
		runtime,
		githubMode,
		contracts,
		domains,
		dryRun: Boolean(options.dryRun),
		force: Boolean(options.force),
	};
}
