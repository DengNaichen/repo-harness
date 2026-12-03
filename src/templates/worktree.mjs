export function renderNewWorktreeScript() {
	return `#!/usr/bin/env sh
# repo-harness:managed
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel)

usage() {
	printf '%s\n' "usage: .agents/skills/git-workflow/scripts/new-worktree <branch> [--base <ref>] [--no-setup]" >&2
	exit 2
}

fail() {
	printf 'new-worktree: %s\n' "$1" >&2
	exit 1
}

branch=""
base=""
base_given=0
run_setup=1
while [ "$#" -gt 0 ]; do
	case "$1" in
		--base)
			[ "$#" -ge 2 ] || usage
			base=$2
			base_given=1
			shift 2
			;;
		--no-setup)
			run_setup=0
			shift
			;;
		-*) usage ;;
		*)
			[ -z "$branch" ] || usage
			branch=$1
			shift
			;;
	esac
done
[ -n "$branch" ] || usage

normalized=$(git -C "$repo_root" check-ref-format --branch "$branch" 2>/dev/null) || fail "invalid branch name: $branch"
[ "$normalized" = "$branch" ] || fail "invalid branch name: $branch"
case "$branch" in
	main|master) fail "refusing to create a feature worktree for default branch '$branch'" ;;
esac

worktree_list=$(git -C "$repo_root" worktree list --porcelain)
primary=$(printf '%s\n' "$worktree_list" | sed -n '1s/^worktree //p')
[ -n "$primary" ] || fail "cannot determine primary checkout from git worktree list"

slug=$(printf '%s' "$branch" | tr '/' '-')
target="$primary/.worktrees/$slug"
[ ! -e "$target" ] && [ ! -L "$target" ] || fail "target path already exists: $target"
mkdir -p "$primary/.worktrees"

if git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
	[ "$base_given" -eq 0 ] || fail "branch $branch already exists; --base only applies to new branches"
	if printf '%s\n' "$worktree_list" | grep -Fqx "branch refs/heads/$branch"; then
		fail "branch $branch is already checked out in another worktree"
	fi
	git -C "$repo_root" worktree add "$target" "$branch" >&2
else
	if [ "$base_given" -eq 0 ]; then
		if git -C "$repo_root" remote | grep -Fqx "origin"; then
			base="origin/main"
		else
			base="main"
		fi
	fi
	remote_base=\${base#refs/remotes/}
	fetch_remote=""
	for remote in $(git -C "$repo_root" remote); do
		case "$remote_base" in
			"$remote"/*)
				[ "\${#remote}" -le "\${#fetch_remote}" ] || fetch_remote=$remote
				;;
		esac
	done
	if [ -n "$fetch_remote" ]; then
		remote_revision=\${remote_base#"$fetch_remote"/}
		fetch_branch=\${remote_revision%%[~^:]*}
		fetch_branch=\${fetch_branch%%@\\{*}
		remote_ref="refs/remotes/$fetch_remote/$fetch_branch"
		git -C "$repo_root" fetch --no-tags "$fetch_remote" \
			"+refs/heads/$fetch_branch:$remote_ref" >&2 || fail "git fetch $fetch_remote failed for $base; refusing stale base"
		base="refs/remotes/$remote_base"
	fi
	git -C "$repo_root" rev-parse --verify --quiet --end-of-options "$base^{commit}" >/dev/null || fail "base ref not found: $base"
	git -C "$repo_root" worktree add --no-track -b "$branch" "$target" "$base" >&2 || fail "git worktree add failed for $target"
fi

if [ "$run_setup" -eq 1 ]; then
	if ! (cd "$target" && .agents/skills/git-workflow/scripts/setup-worktree --if-needed) >&2; then
		printf '%s\n' "new-worktree: created $target, but setup failed; fix the cause and rerun setup-worktree." >&2
		exit 1
	fi
fi
printf '%s\n' "$target"
`;
}

export function renderSetupWorktreeScript(config) {
	const modules = config.modules ?? config.stacks.map((s) => ({ stack: s, dir: config.stackDirs[s] ?? "." }));
	const stackInstallBlocks = [];
	for (const mod of modules) {
		const { stack, dir } = mod;
		const prefix = dir === "." ? "$repo_root" : `$repo_root/${dir}`;
		if (stack === "go") {
			stackInstallBlocks.push(`if [ -f "${prefix}/go.mod" ] && command -v go >/dev/null 2>&1; then
	(cd "${prefix}" && go mod download)
fi`);
		} else if (stack === "ts") {
			stackInstallBlocks.push(`if [ -f "${prefix}/package-lock.json" ] && command -v npm >/dev/null 2>&1; then
	if [ "$mode" != "--if-needed" ] || [ "$deps_changed" -eq 1 ] || [ ! -d "${prefix}/node_modules" ]; then
		npm ci --prefix "${prefix}"
	fi
fi`);
		} else if (stack === "python") {
			stackInstallBlocks.push(`if [ -f "${prefix}/pyproject.toml" ]; then
	if command -v uv >/dev/null 2>&1 && [ -f "${prefix}/uv.lock" ]; then
		if [ "$mode" != "--if-needed" ] || [ "$deps_changed" -eq 1 ] || [ ! -d "${prefix}/.venv" ]; then
			uv sync --frozen --project "${prefix}"
		fi
	fi
fi`);
		}
	}

	const runtimeLine =
		config.runtime === "none"
			? "# runtime isolation disabled (--runtime none)"
			: 'node "$repo_root/.agents/skills/git-workflow/scripts/worktree-runtime.mjs" setup';

	return `#!/usr/bin/env sh
# repo-harness:managed
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel)

mode=\${1:-}
case "$mode" in
	"" | --if-needed) ;;
	*) printf '%s\n' "usage: setup-worktree [--if-needed]" >&2; exit 2 ;;
esac

if [ -d "$repo_root/.githooks" ]; then
	git -C "$repo_root" config core.hooksPath .githooks
fi

${runtimeLine}

stamp_file="$repo_root/.harness-worktree-deps.sha256"
current_stamp=$(node "$repo_root/.agents/skills/git-workflow/scripts/worktree-runtime.mjs" dependency-stamp)
deps_changed=1
if [ -f "$stamp_file" ] && [ "$(cat "$stamp_file")" = "$current_stamp" ]; then
	deps_changed=0
fi

${stackInstallBlocks.join("\n\n")}

if [ "$deps_changed" -eq 1 ] || [ ! -f "$stamp_file" ]; then
	printf '%s\n' "$current_stamp" >"$stamp_file"
	chmod 600 "$stamp_file"
fi
`;
}

export function renderFinishBranchScript() {
	return `#!/usr/bin/env sh
# repo-harness:managed
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(git -C "$script_dir" rev-parse --show-toplevel)
primary=$(git -C "$repo_root" worktree list --porcelain | sed -n '1s/^worktree //p')

usage() {
	cat >&2 <<'EOF'
usage:
  finish-branch <branch> [--dry-run] [--skip-remote]
  finish-branch --merge-serialized <pr-number> [--method squash|rebase|merge]
EOF
	exit 2
}

fail() {
	printf 'finish-branch: %s\n' "$1" >&2
	exit 1
}

if [ "\${1:-}" = "--merge-serialized" ]; then
	shift
	pr_number=\${1:-}
	[ -n "$pr_number" ] || usage
	shift
	method="squash"
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--method) method=\${2:-}; shift 2 ;;
			*) usage ;;
		esac
	done
	branch=$(git -C "$repo_root" rev-parse --abbrev-ref HEAD)
	[ "$branch" != "main" ] && [ "$branch" != "HEAD" ] || fail "must run --merge-serialized from a feature branch worktree"
	[ -z "$(git -C "$repo_root" status --porcelain)" ] || fail "working tree is dirty; commit or clean before serialized merge"
	command -v gh >/dev/null 2>&1 || fail "gh CLI is required for --merge-serialized"

	git -C "$repo_root" fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main
	git -C "$repo_root" rebase origin/main || fail "rebase onto origin/main failed; resolve conflicts and retry"

	node "$repo_root/scripts/validate-harness.mjs"
	node "$repo_root/scripts/render-codeowners.mjs" --check

	head_sha=$(git -C "$repo_root" rev-parse HEAD)
	git -C "$repo_root" push --force-with-lease origin "$branch"
	gh pr merge "$pr_number" "--$method" --match-head-commit "$head_sha" --delete-branch
	printf 'Merged PR #%s (%s) after rebase onto latest origin/main.\n' "$pr_number" "$head_sha"
	exit 0
fi

branch=""
dry_run=0
skip_remote=0
while [ "$#" -gt 0 ]; do
	case "$1" in
		--dry-run) dry_run=1; shift ;;
		--skip-remote) skip_remote=1; shift ;;
		-*) usage ;;
		*) [ -z "$branch" ] || usage; branch=$1; shift ;;
	esac
done
[ -n "$branch" ] || usage
[ "$branch" != "main" ] && [ "$branch" != "master" ] || fail "refusing to delete default branch '$branch'"

slug=$(printf '%s' "$branch" | tr '/' '-')
wt_path=$(git -C "$primary" worktree list --porcelain | awk -v b="refs/heads/$branch" '
	/^worktree / { p = substr($0, 10) }
	/^branch /   { if (substr($0, 8) == b) print p }
')

if [ -n "$wt_path" ] && [ "$wt_path" = "$primary" ]; then
	fail "branch $branch is checked out in the primary checkout; switch primary to main first"
fi

if [ -n "$wt_path" ] && [ -n "$(git -C "$wt_path" status --porcelain)" ]; then
	fail "worktree $wt_path has uncommitted changes; refusing to discard"
fi

merged=0
if git -C "$primary" show-ref --verify --quiet "refs/heads/$branch"; then
	if git -C "$primary" merge-base --is-ancestor "refs/heads/$branch" refs/remotes/origin/main 2>/dev/null \
		|| git -C "$primary" merge-base --is-ancestor "refs/heads/$branch" refs/heads/main 2>/dev/null; then
		merged=1
	elif command -v gh >/dev/null 2>&1; then
		pr_state=$(gh pr list --head "$branch" --state merged --json number --jq 'length' 2>/dev/null || printf '0')
		[ "$pr_state" -gt 0 ] 2>/dev/null && merged=1
	fi
	[ "$merged" -eq 1 ] || fail "cannot confirm branch '$branch' is merged (neither ancestor of main nor merged GitHub PR)"
fi

if [ "$dry_run" -eq 1 ]; then
	printf '[dry-run] branch=%s worktree=%s merged=%s\n' "$branch" "\${wt_path:-<none>}" "$merged"
	exit 0
fi

if [ -n "$wt_path" ]; then
	if [ -f "$primary/.agents/skills/git-workflow/scripts/worktree-runtime.mjs" ]; then
		node "$primary/.agents/skills/git-workflow/scripts/worktree-runtime.mjs" clean "$wt_path" || true
	fi
	rm -f "$wt_path/.harness-worktree-deps.sha256"
	git -C "$primary" worktree remove "$wt_path"
fi

if git -C "$primary" show-ref --verify --quiet "refs/heads/$branch"; then
	git -C "$primary" branch -D "$branch"
fi

if [ "$skip_remote" -eq 0 ] && git -C "$primary" remote | grep -Fqx "origin"; then
	if git -C "$primary" ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
		git -C "$primary" push origin --delete "$branch" || true
	fi
	git -C "$primary" fetch --prune origin
fi

printf 'Cleaned up branch %s (slug %s).\n' "$branch" "$slug"
`;
}

export function renderWorktreeRuntimeScript(config) {
	const modules = config.modules ?? config.stacks.map((s) => ({ stack: s, dir: config.stackDirs[s] ?? "." }));
	const depFiles = [
		"go.mod",
		"go.sum",
		"pyproject.toml",
		"uv.lock",
		"package.json",
		"package-lock.json",
	];
	for (const mod of modules) {
		const { stack, dir } = mod;
		if (dir === ".") continue;
		if (stack === "go") depFiles.push(`${dir}/go.mod`, `${dir}/go.sum`);
		if (stack === "python") depFiles.push(`${dir}/pyproject.toml`, `${dir}/uv.lock`);
		if (stack === "ts") depFiles.push(`${dir}/package.json`, `${dir}/package-lock.json`);
	}
	const uniqueDepFiles = [...new Set(depFiles)];

	return `#!/usr/bin/env node
// repo-harness:managed
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "# HARNESS_MANAGED_WORKTREE_ENV_V1";
const PROJECT_SLUG = ${JSON.stringify(config.projectSlug)};
const RUNTIME_MODE = ${JSON.stringify(config.runtime)};
const OWNER_LABEL_NAME = "com.repo-harness.dev-runtime";
const CLONE_LABEL = "com.repo-harness.clone-id";
const WT_LABEL = "com.repo-harness.worktree-id";
const DEPENDENCY_FILES = ${JSON.stringify(uniqueDepFiles, null, 2)};

const scriptDir = dirname(fileURLToPath(import.meta.url));
const checkoutRoot = resolve(scriptDir, "../../../..");

function fail(message) {
	throw new Error(message);
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		encoding: "utf8",
		stdio: options.stdio ?? "pipe",
	});
	if (result.error) fail(\`\${command} is unavailable\`);
	if (result.status !== 0 && !options.allowFailure) {
		fail(\`\${command} \${args.join(" ")} failed (exit \${result.status})\`);
	}
	return result;
}

function canonical(p) {
	return realpathSync.native(resolve(p));
}

function git(args, cwd = checkoutRoot) {
	return run("git", ["-C", cwd, ...args]).stdout.trim();
}

function worktrees() {
	const output = git(["worktree", "list", "--porcelain"]);
	return output
		.split("\\n")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => line.slice("worktree ".length))
		.filter((p) => existsSync(p))
		.map(canonical);
}

function worktreeId(p) {
	return \`wt-\${createHash("sha256").update(canonical(p)).digest("hex").slice(0, 12)}\`;
}

function gitCommonDir(primaryRoot) {
	const raw = git(["rev-parse", "--git-common-dir"], primaryRoot);
	return canonical(resolve(primaryRoot, raw));
}

function cloneId(primaryRoot) {
	const statePath = join(gitCommonDir(primaryRoot), "repo-harness-clone-id");
	if (existsSync(statePath)) {
		const stored = readFileSync(statePath, "utf8").trim();
		if (/^clone-[0-9a-f]{12}$/.test(stored)) return stored;
	}
	const generated = \`clone-\${createHash("sha256").update(canonical(primaryRoot)).digest("hex").slice(0, 12)}\`;
	writeFileSync(statePath, \`\${generated}\\n\`, { mode: 0o600 });
	return generated;
}

function readManagedEnv(envPath) {
	let stat;
	try {
		stat = lstatSync(envPath);
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
	if (stat.isSymbolicLink()) return { managed: false, symlink: true };
	if (!stat.isFile()) return { managed: false, nonRegular: true };
	const content = readFileSync(envPath, "utf8");
	if (!content.startsWith(\`\${MARKER}\\n\`)) return { managed: false, content };
	const values = new Map();
	for (const line of content.split("\\n")) {
		const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
		if (match) values.set(match[1], match[2]);
	}
	return { managed: true, content, values };
}

function occupiedSlots(paths, currentRoot) {
	const slots = new Set();
	for (const p of paths) {
		if (p === currentRoot) continue;
		const env = readManagedEnv(join(p, ".env.worktree"));
		if (!env?.managed) continue;
		const slot = env.values.get("HARNESS_WORKTREE_SLOT");
		if (/^\\d{1,3}$/.test(slot ?? "")) slots.add(Number(slot));
	}
	return slots;
}

function chooseSlot(id, occupied) {
	const start = (Number.parseInt(id.slice(3, 11), 16) % 999) + 1;
	for (let offset = 0; offset < 999; offset += 1) {
		const candidate = ((start - 1 + offset) % 999) + 1;
		if (!occupied.has(candidate)) return candidate;
	}
	fail("no available worktree port slot in 1..999");
}

function buildValues(currentRoot, primaryRoot, slot) {
	const id = worktreeId(currentRoot);
	const cId = cloneId(primaryRoot);
	const apiPort = 18000 + slot;
	const pgPort = 19000 + slot;
	const webPort = 20000 + slot;
	const base = {
		HARNESS_WORKTREE_RUNTIME: RUNTIME_MODE,
		HARNESS_CLONE_ID: cId,
		HARNESS_WORKTREE_ID: id,
		HARNESS_WORKTREE_SLOT: String(slot),
		API_PORT: String(apiPort),
		WEB_PORT: String(webPort),
		DATA_DIR: join(currentRoot, ".harness-data"),
		ALLOWED_ORIGINS: \`http://127.0.0.1:\${webPort},http://localhost:\${webPort}\`,
		VITE_API_BASE_URL: \`http://127.0.0.1:\${apiPort}\`,
	};
	if (RUNTIME_MODE === "docker") {
		Object.assign(base, {
			COMPOSE_PROJECT_NAME: \`\${PROJECT_SLUG}-\${cId}-\${id}\`,
			POSTGRES_PORT: String(pgPort),
			POSTGRES_DB: \`\${PROJECT_SLUG.replaceAll("-", "_")}_\${id.replaceAll("-", "_")}\`,
			POSTGRES_VOLUME: \`\${PROJECT_SLUG}-\${cId}-\${id}-pgdata\`,
		});
	}
	return base;
}

function renderEnv(values) {
	const lines = [
		MARKER,
		"# Generated by worktree-runtime.mjs. Do not commit or store secrets here.",
	];
	for (const [k, v] of Object.entries(values)) {
		lines.push(\`\${k}=\${v}\`);
	}
	return \`\${lines.join("\\n")}\\n\`;
}

function setup(root = checkoutRoot) {
	if (RUNTIME_MODE === "none") {
		process.stdout.write("worktree runtime isolation is disabled (mode=none)\\n");
		return;
	}
	const currentRoot = canonical(root);
	const paths = worktrees();
	const primaryRoot = paths[0];
	if (!primaryRoot) fail("primary git worktree is unavailable");
	if (currentRoot === primaryRoot) {
		process.stdout.write("primary checkout keeps its default local environment\\n");
		return;
	}
	if (!paths.includes(currentRoot)) fail("directory is not a registered git worktree");

	const envPath = join(currentRoot, ".env.worktree");
	const existing = readManagedEnv(envPath);
	if (existing?.symlink) fail("refusing to overwrite symlinked .env.worktree");
	if (existing && !existing.managed) fail("refusing to overwrite user-owned .env.worktree");

	const id = worktreeId(currentRoot);
	if (existing?.managed && existing.values.get("HARNESS_WORKTREE_ID") !== id) {
		fail("managed .env.worktree belongs to a different worktree");
	}
	const occupied = occupiedSlots(paths, currentRoot);
	const existingSlot = existing?.managed ? existing.values.get("HARNESS_WORKTREE_SLOT") : undefined;
	let slot;
	if (/^\\d{1,3}$/.test(existingSlot ?? "") && Number(existingSlot) >= 1 && Number(existingSlot) <= 999) {
		slot = Number(existingSlot);
		if (occupied.has(slot)) fail("managed worktree slot collides with another active worktree");
	} else {
		slot = chooseSlot(id, occupied);
	}

	const values = buildValues(currentRoot, primaryRoot, slot);
	const rendered = renderEnv(values);
	if (existing?.content !== rendered) {
		writeFileSync(envPath, rendered, { mode: 0o600 });
	}
	chmodSync(envPath, 0o600);
	mkdirSync(values.DATA_DIR, { recursive: true });
	process.stdout.write(\`managed worktree runtime ready (id=\${id}, slot=\${slot}, api=\${values.API_PORT}, web=\${values.WEB_PORT})\\n\`);
}

function dockerAvailable() {
	return run("docker", ["info", "--format", "{{.ServerVersion}}"], { allowFailure: true }).status === 0;
}

function removeDockerByLabels(cId, wtId) {
	if (!dockerAvailable()) return;
	const filterArgs = [
		"--filter",
		\`label=\${OWNER_LABEL_NAME}=true\`,
		"--filter",
		\`label=\${CLONE_LABEL}=\${cId}\`,
		"--filter",
		\`label=\${WT_LABEL}=\${wtId}\`,
	];
	const containers = run("docker", ["ps", "-aq", ...filterArgs], { allowFailure: true }).stdout.trim().split("\\n").filter(Boolean);
	if (containers.length > 0) run("docker", ["rm", "-f", "-v", ...containers], { allowFailure: true });
	const volumes = run("docker", ["volume", "ls", "-q", ...filterArgs], { allowFailure: true }).stdout.trim().split("\\n").filter(Boolean);
	if (volumes.length > 0) run("docker", ["volume", "rm", "-f", ...volumes], { allowFailure: true });
	const networks = run("docker", ["network", "ls", "-q", ...filterArgs], { allowFailure: true }).stdout.trim().split("\\n").filter(Boolean);
	if (networks.length > 0) run("docker", ["network", "rm", ...networks], { allowFailure: true });
}

function clean(root = checkoutRoot, allowMissing = false) {
	const currentRoot = existsSync(root) ? canonical(root) : resolve(root);
	const envPath = join(currentRoot, ".env.worktree");
	const env = readManagedEnv(envPath);
	if (!env) {
		if (allowMissing) return;
		process.stdout.write("no managed .env.worktree found; nothing to clean\\n");
		return;
	}
	if (!env.managed) fail("refusing to clean user-owned or symlinked .env.worktree");
	const cId = env.values.get("HARNESS_CLONE_ID");
	const wtId = env.values.get("HARNESS_WORKTREE_ID");
	if (RUNTIME_MODE === "docker" && cId && wtId) {
		removeDockerByLabels(cId, wtId);
	}
	const dataDir = join(currentRoot, ".harness-data");
	if (existsSync(dataDir) && !lstatSync(dataDir).isSymbolicLink()) {
		rmSync(dataDir, { recursive: true, force: true });
	}
	rmSync(envPath, { force: true });
	process.stdout.write(\`cleaned managed worktree runtime (\${wtId})\\n\`);
}

function gc() {
	if (RUNTIME_MODE !== "docker") {
		process.stdout.write("gc skipped: runtime mode is not docker\\n");
		return;
	}
	if (!dockerAvailable()) fail("docker daemon unavailable; cannot run gc");
	const paths = worktrees();
	const primaryRoot = paths[0];
	if (!primaryRoot) fail("primary git worktree is unavailable");
	const cId = cloneId(primaryRoot);
	const activeIds = new Set(paths.slice(1).map(worktreeId));
	const containers = run("docker", [
		"ps", "-a",
		"--filter", \`label=\${OWNER_LABEL_NAME}=true\`,
		"--filter", \`label=\${CLONE_LABEL}=\${cId}\`,
		"--format", \`{{.Label "\${WT_LABEL}"}}\`,
	]);
	const foundIds = new Set(containers.stdout.split("\\n").map((s) => s.trim()).filter((id) => /^wt-[0-9a-f]{12}$/.test(id)));
	let removed = 0;
	for (const id of foundIds) {
		if (!activeIds.has(id)) {
			removeDockerByLabels(cId, id);
			removed += 1;
		}
	}
	process.stdout.write(\`worktree runtime gc cleaned \${removed} orphaned worktree(s)\\n\`);
}

function dependencyStamp(root = checkoutRoot) {
	const hash = createHash("sha256");
	for (const rel of DEPENDENCY_FILES) {
		const p = join(root, rel);
		hash.update(rel);
		hash.update("\\0");
		if (existsSync(p) && lstatSync(p).isFile()) {
			hash.update(readFileSync(p));
		} else {
			hash.update("<missing>");
		}
	}
	return hash.digest("hex");
}

function info(root = checkoutRoot) {
	const currentRoot = canonical(root);
	const env = readManagedEnv(join(currentRoot, ".env.worktree"));
	if (!env?.managed) {
		process.stdout.write(JSON.stringify({ mode: "primary", runtime: RUNTIME_MODE, root: currentRoot }, null, 2) + "\\n");
		return;
	}
	process.stdout.write(
		JSON.stringify({ mode: "secondary", runtime: RUNTIME_MODE, root: currentRoot, env: Object.fromEntries(env.values) }, null, 2) + "\\n",
	);
}

function cleanupHook() {
	const raw = readFileSync(0, "utf8");
	if (raw.length > 1024 * 1024) fail("hook payload too large");
	const payload = JSON.parse(raw || "{}");
	if (typeof payload.worktree_path !== "string" || !payload.worktree_path) return;
	clean(payload.worktree_path, true);
}

const cmd = process.argv[2] ?? "info";
try {
	switch (cmd) {
		case "setup":
			setup(process.argv[3] ?? checkoutRoot);
			break;
		case "clean":
			clean(process.argv[3] ?? checkoutRoot);
			break;
		case "cleanup-hook":
			cleanupHook();
			break;
		case "gc":
			gc();
			break;
		case "info":
			info(process.argv[3] ?? checkoutRoot);
			break;
		case "dependency-stamp":
			process.stdout.write(\`\${dependencyStamp(process.argv[3] ?? checkoutRoot)}\\n\`);
			break;
		default:
			fail("usage: worktree-runtime.mjs setup|clean|cleanup-hook|gc|info|dependency-stamp [path]");
	}
} catch (error) {
	process.stderr.write(\`worktree-runtime: \${error.message}\\n\`);
	process.exitCode = 1;
}
`;
}
