#!/usr/bin/env python3
# repo-harness:managed
"""Compute affected stacks for GitHub Actions (pull_request, merge_group, push, workflow_dispatch).

Conservative fallback: unknown root paths, workflow changes, or shared contract edits enable ALL stacks.
"""
import fnmatch
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent.parent
STACKS = ["ts"]
STACK_DIRS = {
  "ts": "."
}
CONTRACTS = [
  "contracts/**"
]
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
        return [], "workflow_dispatch runs all stacks"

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
        return [], "initial push runs all stacks"

    # Local invocation fallback: diff against origin/main if present
    try:
        mb = git("merge-base", "origin/main", "HEAD")
        return diff_paths(mb, "HEAD"), f"local diff {mb[:8]}..HEAD"
    except subprocess.CalledProcessError:
        return [], "no baseline available; running all stacks"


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


def route_stacks(paths: list[str], reason: str) -> dict[str, bool]:
    if not paths:
        if "runs all stacks" in reason or "no baseline" in reason:
            return {s: True for s in STACKS}
        return {s: False for s in STACKS}

    selected = {s: False for s in STACKS}
    for path in paths:
        if path in DOCS_ONLY_FILES or any(path.startswith(pref) for pref in DOCS_ONLY_PREFIXES):
            continue
        if matches_any(path, CONTRACTS):
            return {s: True for s in STACKS}
        if path.startswith((".github/", ".agents/", "scripts/", ".githooks/")):
            return {s: True for s in STACKS}

        matched_stack = False
        for stack, sdir in STACK_DIRS.items():
            if sdir == ".":
                selected[stack] = True
                matched_stack = True
            elif path == sdir or path.startswith(f"{sdir}/"):
                selected[stack] = True
                matched_stack = True

        if not matched_stack:
            # Conservative fallback: unknown root path triggers all stacks
            return {s: True for s in STACKS}
    return selected


def main() -> int:
    paths, reason = collect_changed_files()
    selected = route_stacks(paths, reason)
    result = {"reason": reason, "changed_count": len(paths), "stacks": selected}
    print(json.dumps(result, indent=2))

    gh_output = os.environ.get("GITHUB_OUTPUT")
    if gh_output:
        with open(gh_output, "a", encoding="utf-8") as fh:
            for stack, enabled in selected.items():
                fh.write(f"{stack}={'true' if enabled else 'false'}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
