#!/usr/bin/env python3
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
STACKS = ["ts"]
MODULES = [
  {
    "id": "ts",
    "job_id": "ts",
    "stack": "ts",
    "dir": "."
  }
]
CONTRACTS = [
  "contracts/**"
]
CUSTOM_EDGES = {}
DOCS_ONLY_PREFIXES = ("docs/",)
DOCS_ONLY_FILES = {"README.md", "ROADMAP.md", "AGENTS.md", "CLAUDE.md", "GEMINI.md", "LICENSE"}


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def diff_paths(base: str, head: str) -> list[str]:
    raw = subprocess.check_output(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, head],
        cwd=ROOT,
    )
    return sorted(p.decode("utf-8", errors="surrogateescape") for p in raw.split(b"\0") if p)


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
                fh.write(f"{stack}={'true' if enabled else 'false'}\n")
            for mod in MODULES:
                enabled = selected_mods.get(mod["id"], False)
                fh.write(f"mod_{mod['job_id']}={'true' if enabled else 'false'}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
