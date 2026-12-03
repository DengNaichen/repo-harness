function sanitizeJobId(raw) {
	const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return /^[A-Za-z_]/.test(cleaned) ? cleaned : `mod-${cleaned || "app"}`;
}

function getModules(config) {
	if (Array.isArray(config.modules) && config.modules.length > 0) {
		return config.modules;
	}
	return config.stacks.map((stack) => ({
		id: stack,
		stack,
		dir: config.stackDirs[stack] ?? ".",
	}));
}

export function renderCiChangesScript(config) {
	const modules = getModules(config);
	const modulesJson = JSON.stringify(
		modules.map((m) => ({ id: m.id, job_id: sanitizeJobId(m.id), stack: m.stack, dir: m.dir })),
		null,
		2,
	);
	const contractsJson = JSON.stringify(config.contracts, null, 2);
	const stacksJson = JSON.stringify(config.stacks);
	const customEdgesJson = JSON.stringify(config.customEdges ?? {}, null, 2);

	return `#!/usr/bin/env python3
# repo-harness:managed
"""Compute affected stacks & modules for GitHub Actions (pull_request, merge_group, push, workflow_dispatch).

Conservative fallback: unknown root paths, workflow changes, or shared contract edits enable ALL modules.
"""
import fnmatch
import json
import os
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parent.parent
STACKS = ${stacksJson}
MODULES = ${modulesJson}
CONTRACTS = ${contractsJson}
CUSTOM_EDGES = ${customEdgesJson}
DOCS_ONLY_PREFIXES = ("docs/",)
DOCS_ONLY_FILES = {"README.md", "ROADMAP.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md", "LICENSE"}


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def diff_paths(base: str, head: str) -> list[str]:
    raw = subprocess.check_output(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, head],
        cwd=ROOT,
    )
    return sorted(p.decode("utf-8", errors="surrogateescape") for p in raw.split(b"\\0") if p)


def collect_changed_files() -> tuple[list[str], str]:
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    event_path = os.environ.get("GITHUB_EVENT_PATH", "")
    payload = {}
    if event_path and Path(event_path).exists():
        payload = json.loads(Path(event_path).read_text(encoding="utf-8"))

    if event == "workflow_dispatch":
        return [], "workflow_dispatch runs all modules"

    if event == "pull_request":
        base_sha = payload.get("pull_request", {}).get("base", {}).get("sha")
        head_sha = payload.get("pull_request", {}).get("head", {}).get("sha") or "HEAD"
        if base_sha:
            merge_base = git("merge-base", base_sha, head_sha)
            return diff_paths(merge_base, head_sha), f"pull_request {merge_base[:8]}..{head_sha[:8]}"

    if event == "merge_group":
        base_sha = payload.get("merge_group", {}).get("base_sha")
        head_sha = payload.get("merge_group", {}).get("head_sha") or "HEAD"
        if base_sha:
            return diff_paths(base_sha, head_sha), f"merge_group {base_sha[:8]}..{head_sha[:8]}"

    if event == "push":
        before = payload.get("before", "")
        after = payload.get("after", "") or "HEAD"
        if before and before != "0" * 40:
            return diff_paths(before, after), f"push {before[:8]}..{after[:8]}"
        return [], "initial push runs all modules"

    try:
        mb = git("merge-base", "origin/main", "HEAD")
        return diff_paths(mb, "HEAD"), f"local diff {mb[:8]}..HEAD"
    except subprocess.CalledProcessError:
        return [], "no baseline available; running all modules"


def matches_any(path: str, patterns: list[str]) -> bool:
    for pattern in patterns:
        norm = pattern.lstrip("/")
        if norm.endswith("/**"):
            prefix = norm[:-3] + "/"
            if path.startswith(prefix):
                return True
        if fnmatch.fnmatch(path, norm):
            return True
    return False


def expand_edges(selected_mods: dict[str, bool]) -> None:
    changed = True
    while changed:
        changed = False
        for src_id, active in list(selected_mods.items()):
            if not active:
                continue
            for target in CUSTOM_EDGES.get(src_id, []):
                if target == "*":
                    for mid in selected_mods:
                        if not selected_mods[mid]:
                            selected_mods[mid] = True
                            changed = True
                elif target in selected_mods and not selected_mods[target]:
                    selected_mods[target] = True
                    changed = True


def route(paths: list[str], reason: str) -> tuple[dict[str, bool], dict[str, bool]]:
    if not paths:
        enable = "runs all" in reason or "no baseline" in reason
        return ({s: enable for s in STACKS}, {m["id"]: enable for m in MODULES})

    selected_mods = {m["id"]: False for m in MODULES}
    for path in paths:
        if path in DOCS_ONLY_FILES or any(path.startswith(pref) for pref in DOCS_ONLY_PREFIXES):
            continue
        if matches_any(path, CONTRACTS):
            return ({s: True for s in STACKS}, {m["id"]: True for m in MODULES})
        if path.startswith((".github/", ".agents/", "scripts/", ".githooks/")):
            return ({s: True for s in STACKS}, {m["id"]: True for m in MODULES})

        matched = False
        # Match most-specific directory first so nested modules win over root "."
        for mod in sorted(MODULES, key=lambda m: (m["dir"] == ".", -len(m["dir"]))):
            sdir = mod["dir"]
            if sdir == ".":
                selected_mods[mod["id"]] = True
                matched = True
            elif path == sdir or path.startswith(f"{sdir}/"):
                selected_mods[mod["id"]] = True
                matched = True
                break

        if not matched:
            return ({s: True for s in STACKS}, {m["id"]: True for m in MODULES})

    expand_edges(selected_mods)
    selected_stacks = {s: False for s in STACKS}
    for mod in MODULES:
        if selected_mods.get(mod["id"]):
            selected_stacks[mod["stack"]] = True
    return selected_stacks, selected_mods


def main() -> int:
    paths, reason = collect_changed_files()
    selected_stacks, selected_mods = route(paths, reason)
    result = {
        "reason": reason,
        "changed_count": len(paths),
        "stacks": selected_stacks,
        "modules": selected_mods,
    }
    print(json.dumps(result, indent=2))

    gh_output = os.environ.get("GITHUB_OUTPUT")
    if gh_output:
        with open(gh_output, "a", encoding="utf-8") as fh:
            for stack, enabled in selected_stacks.items():
                fh.write(f"{stack}={'true' if enabled else 'false'}\\n")
            for mod in MODULES:
                enabled = selected_mods.get(mod["id"], False)
                fh.write(f"mod_{mod['job_id']}={'true' if enabled else 'false'}\\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function renderPythonJob(jobId, displayName, dir, outputKey) {
	const prefix = dir === "." ? "." : dir;
	const manifest = dir === "." ? "pyproject.toml" : `${dir}/pyproject.toml`;
	return `  ${jobId}:
    name: ${displayName}
    needs: changes
    if: needs.changes.outputs.${outputKey} == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-python@v7
        with:
          python-version: "3.12"

      - name: Architecture boundary check
        run: python3 scripts/check-architecture-py.py

      - name: Run Python checks and tests
        run: |
          if [ ! -f "${manifest}" ]; then
            echo "No ${manifest} yet; architecture check passed."
            exit 0
          fi
          if command -v uv >/dev/null 2>&1 && [ -f "${prefix}/uv.lock" ]; then
            uv sync --frozen --project "${prefix}"
            if uv run --project "${prefix}" python -m ruff --version >/dev/null 2>&1; then
              uv run --project "${prefix}" ruff check .
              uv run --project "${prefix}" ruff format --check .
            fi
            if uv run --project "${prefix}" python -m pytest --version >/dev/null 2>&1; then
              uv run --project "${prefix}" pytest -v
            fi
          else
            python3 -m pip install --upgrade pip
            python3 -m pip install -e "${prefix}[dev]" 2>/dev/null || python3 -m pip install -e "${prefix}"
            if command -v ruff >/dev/null 2>&1; then
              (cd "${prefix}" && ruff check . && ruff format --check .)
            fi
            if command -v pytest >/dev/null 2>&1; then
              (cd "${prefix}" && pytest -v)
            fi
          fi
`;
}

function renderTsJob(jobId, displayName, dir, outputKey, contractConsumer) {
	const prefix = dir === "." ? "." : dir;
	const manifest = dir === "." ? "package.json" : `${dir}/package.json`;
	const apiStep = contractConsumer?.checkScript
		? `
      - name: Contract drift check (${contractConsumer.checkScript})
        run: npm --prefix "${prefix}" run ${contractConsumer.checkScript}
`
		: "";
	return `  ${jobId}:
    name: ${displayName}
    needs: changes
    if: needs.changes.outputs.${outputKey} == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-node@v7
        with:
          node-version: "22"

      - name: Architecture boundary check
        run: node scripts/check-architecture-ts.mjs

      - name: Run TypeScript checks and tests
        run: |
          if [ ! -f "${manifest}" ]; then
            echo "No ${manifest} yet; architecture check passed."
            exit 0
          fi
          if [ -f "${prefix}/package-lock.json" ]; then
            npm ci --prefix "${prefix}"
          else
            npm install --prefix "${prefix}"
          fi
          node -e '
            const fs = require("node:fs");
            const { execSync } = require("node:child_process");
            const pkg = JSON.parse(fs.readFileSync("${manifest}", "utf8"));
            const scripts = pkg.scripts || {};
            const order = scripts.check ? ["check", "test"] : ["lint", "typecheck", "test", "build"];
            for (const name of order) {
              if (!scripts[name]) continue;
              if (name === "test" && scripts.check && scripts.check.includes("npm test")) continue;
              execSync(\`npm --prefix "${prefix}" run \${name}\`, { stdio: "inherit" });
            }
          '
${apiStep}`;
}

function renderGoJob(jobId, displayName, dir, outputKey) {
	const prefix = dir === "." ? "." : dir;
	const manifest = dir === "." ? "go.mod" : `${dir}/go.mod`;
	return `  ${jobId}:
    name: ${displayName}
    needs: changes
    if: needs.changes.outputs.${outputKey} == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7

      - uses: actions/setup-go@v7
        with:
          go-version: "1.24"
          cache: false

      - name: Restore Go cache
        if: hashFiles('${manifest}') != ''
        uses: actions/cache/restore@v6
        with:
          path: |
            ~/.cache/go-build
            ~/go/pkg/mod
          key: go-${jobId}-\${{ runner.os }}-\${{ hashFiles('${prefix}/go.sum') }}-\${{ github.run_id }}
          restore-keys: |
            go-${jobId}-\${{ runner.os }}-\${{ hashFiles('${prefix}/go.sum') }}-
            go-${jobId}-\${{ runner.os }}-

      - name: Architecture boundary check
        run: python3 scripts/check-architecture-go.py

      - name: Run Go vet, format, and tests
        run: |
          if [ ! -f "${manifest}" ]; then
            echo "No ${manifest} yet; skipping Go test suite."
            exit 0
          fi
          cd "${prefix}"
          unformatted=$(gofmt -l .)
          if [ -n "$unformatted" ]; then
            echo "Unformatted Go files:" >&2
            echo "$unformatted" >&2
            exit 1
          fi
          go vet ./...
          go test -race -count=1 ./...

      - name: Save Go cache on main
        if: github.event_name == 'push' && github.ref == 'refs/heads/main' && hashFiles('${manifest}') != ''
        uses: actions/cache/save@v6
        with:
          path: |
            ~/.cache/go-build
            ~/go/pkg/mod
          key: go-${jobId}-\${{ runner.os }}-\${{ hashFiles('${prefix}/go.sum') }}-\${{ github.run_id }}
`;
}

export function renderGitHubWorkflow(config) {
	const modules = getModules(config);
	const countByStack = {};
	for (const m of modules) {
		countByStack[m.stack] = (countByStack[m.stack] || 0) + 1;
	}
	const consumersByDir = new Map((config.contractConsumers ?? []).map((c) => [c.dir, c]));

	const jobSpecs = modules.map((mod) => {
		const multiForStack = countByStack[mod.stack] > 1;
		const stackTitle = mod.stack === "python" ? "Python" : mod.stack === "ts" ? "TypeScript" : "Go";
		const jobId = multiForStack ? sanitizeJobId(`${mod.stack}-${mod.id}`) : mod.stack;
		const outputKey = multiForStack ? `mod_${sanitizeJobId(mod.id)}` : mod.stack;
		const displayName = multiForStack ? `${stackTitle} (${mod.dir})` : stackTitle;
		return { mod, jobId, outputKey, displayName };
	});

	const outputs = [...new Set(jobSpecs.map((j) => j.outputKey))]
		.map((key) => `      ${key}: \${{ steps.scope.outputs.${key} }}`)
		.join("\n");

	const stackJobs = jobSpecs.map(({ mod, jobId, outputKey, displayName }) => {
		if (mod.stack === "python") return renderPythonJob(jobId, displayName, mod.dir, outputKey);
		if (mod.stack === "ts") return renderTsJob(jobId, displayName, mod.dir, outputKey, consumersByDir.get(mod.dir));
		return renderGoJob(jobId, displayName, mod.dir, outputKey);
	});

	const jobIds = jobSpecs.map((j) => j.jobId);
	const needsList = ["changes", ...jobIds].join(", ");
	const stackGateLines = jobIds
		.map(
			(id) => `          case "\${{ needs.${id}.result }}" in
            success|skipped) ;;
            *) echo "Job '${id}' did not pass: \${{ needs.${id}.result }}" >&2; exit 1 ;;
          esac`,
		)
		.join("\n");

	return `# repo-harness:managed
name: CI

on:
  pull_request:
  merge_group:
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read

# Cancel superseded PR runs; never cancel merge_group or main pushes.
concurrency:
  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  changes:
    name: Repository & Harness Checks
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
${outputs}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v7
        with:
          node-version: "22"

      - name: Determine affected stacks
        id: scope
        run: python3 scripts/ci-changes.py

      - name: Validate harness entrypoints & ownership
        run: |
          node scripts/validate-harness.mjs
          node scripts/render-codeowners.mjs --check
          node scripts/write-scope-guard.mjs --self-test

${stackJobs.join("\n")}
  ci-result:
    name: CI Result
    if: always()
    needs: [${needsList}]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Aggregate required gate
        run: |
          if [ "\${{ needs.changes.result }}" != "success" ]; then
            echo "Repository & Harness Checks failed: \${{ needs.changes.result }}" >&2
            exit 1
          fi
${stackGateLines}
          echo "All required checks succeeded."
`;
}
