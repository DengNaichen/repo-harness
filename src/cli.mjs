import { existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { getPackageVersion, resolveInitConfig } from "./config.mjs";
import { initRepository } from "./init.mjs";
import { bootstrapGitHub } from "./github.mjs";
import { formatSyncReport, syncRepository } from "./sync.mjs";
import { verifyRepository } from "./verify.mjs";

function printHelp() {
	process.stdout.write(`repo-harness v${getPackageVersion()}
Initialize GitHub repositories with multi-agent concurrency guardrails:
  Wall 1: Worktree & runtime isolation (.worktrees/, exclusive port slots, Docker/DB GC)
  Wall 2: Read-only shared contracts, CODEOWNERS write-scope guards, Merge Queue CI

Usage:
  repo-harness init [dir] [options]
  repo-harness sync [dir] [options]
  repo-harness github [dir] [options]
  repo-harness verify [dir]
  repo-harness version

Options for 'init':
  --stacks <list>          Required for empty repos: comma-separated subset of python,ts,go
  --layout <mode>          single | monorepo (default: single for 1 stack, monorepo for >1)
  --dirs <map>             Override stack dirs in monorepo (e.g. go=backend,ts=frontend)
  --runtime <mode>         none | ports | docker (default: ports)
  --github-mode <mode>     auto | native | local-guard (default: auto)
  --owner <@handle>        GitHub owner for CODEOWNERS (default: from origin remote or gh user)
  --repo <owner/name>      GitHub repo slug override
  --contracts <globs>      Comma-separated read-only contract globs (default: contracts/**)
  --git-init               Run 'git init -b main' if target is not a Git repository
  --configure-github       Also run 'repo-harness github' after scaffolding
  --dry-run                Show planned file operations without writing
  --force                  Overwrite unmanaged existing files

Options for 'sync':
  --dry-run                Preview module/ownership/contract/arch/upgrade plan (default)
  --apply                  Apply deterministic updates safely (preserves user edits)
  --check                  Exit non-zero if drift, cycles, or arch violations exist (CI gate)
  --upgrade                Upgrade untouched managed scripts/hooks to current plugin version
  --ratchet-baseline       Freeze current arch violations into baseline and prune resolved ones
  --check-github           Compare live GitHub Ruleset & labels against local harness config
  --fix-github             Reconcile drifted GitHub Ruleset & labels when combined with --apply
  --json                   Output structured JSON report
  --force                  Overwrite locally modified managed files

Options for 'github':
  --repo <owner/name>      GitHub repo slug override
  --approvals <n>          Required approving reviews on main Ruleset (default: 0)
  --require-codeowners     Require CODEOWNERS review on main Ruleset
  --dry-run                Print planned GitHub API payloads without applying

Examples:
  repo-harness init . --stacks go,ts --runtime docker --owner @DengNaichen
  repo-harness init /path/to/new-py-app --stacks python --runtime ports --git-init
  repo-harness github . --dry-run
  repo-harness verify .
`);
}

function parseFlags(args) {
	const positionals = [];
	const flags = {};
	for (let i = 0; i < args.length; i += 1) {
		const token = args[i];
		if (!token.startsWith("--")) {
			positionals.push(token);
			continue;
		}
		const eq = token.indexOf("=");
		if (eq !== -1) {
			const key = token.slice(2, eq);
			flags[key] = token.slice(eq + 1);
			continue;
		}
		const key = token.slice(2);
		const booleanFlags = new Set([
			"dry-run",
			"apply",
			"check",
			"upgrade",
			"ratchet-baseline",
			"check-github",
			"fix-github",
			"json",
			"force",
			"git-init",
			"configure-github",
			"require-codeowners",
			"help",
		]);
		if (booleanFlags.has(key)) {
			flags[key] = true;
			continue;
		}
		if (i + 1 >= args.length) {
			throw new Error(`Option --${key} requires a value`);
		}
		flags[key] = args[i + 1];
		i += 1;
	}
	return { positionals, flags };
}

function formatSummary(results) {
	const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0 };
	for (const item of results) {
		counts[item.action] = (counts[item.action] || 0) + 1;
		const suffix = item.reason ? ` (${item.reason})` : "";
		if (item.action !== "unchanged") {
			process.stdout.write(`  [${item.action.padEnd(7)}] ${item.path}${suffix}\n`);
		}
	}
	process.stdout.write(
		`Summary: ${counts.created} created, ${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.skipped} skipped\n`,
	);
}

export async function main(argv) {
	if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
		printHelp();
		return 0;
	}

	const command = argv[0];
	if (command === "version" || command === "--version" || command === "-v") {
		process.stdout.write(`${getPackageVersion()}\n`);
		return 0;
	}

	try {
		const { positionals, flags } = parseFlags(argv.slice(1));
		if (flags.help) {
			printHelp();
			return 0;
		}
		const targetDir = resolve(positionals[0] || ".");

		if (command === "init") {
			if (!existsSync(targetDir) && !flags["dry-run"]) {
				mkdirSync(targetDir, { recursive: true });
			}
			if (flags["git-init"] && !existsSync(resolve(targetDir, ".git"))) {
				if (flags["dry-run"]) {
					process.stdout.write(`[dry-run] would run: git init -b main in ${targetDir}\n`);
				} else {
					execFileSync("git", ["init", "-b", "main"], { cwd: targetDir, stdio: "inherit" });
				}
			}

			const config = resolveInitConfig(targetDir, {
				stacks: flags.stacks,
				layout: flags.layout,
				dirs: flags.dirs,
				runtime: flags.runtime,
				githubMode: flags["github-mode"],
				owner: flags.owner,
				repo: flags.repo,
				contracts: flags.contracts,
				dryRun: flags["dry-run"],
				force: flags.force,
			});

			process.stdout.write(
				`Initializing repo-harness in ${config.targetDir}\n` +
					`  stacks=${config.stacks.join(",")} layout=${config.layout} runtime=${config.runtime} github=${config.githubMode} owner=${config.ownerHandle}\n`,
			);
			const results = initRepository(config);
			formatSummary(results);

			if (flags["configure-github"]) {
				const ghResult = bootstrapGitHub(config.targetDir, {
					repo: flags.repo || config.repoSlug,
					approvals: flags.approvals ? Number(flags.approvals) : 0,
					requireCodeowners: Boolean(flags["require-codeowners"]),
					dryRun: Boolean(flags["dry-run"]),
				});
				process.stdout.write(`${ghResult.summary}\n`);
			}

			if (!config.dryRun) {
				process.stdout.write(
					`\nNext steps:\n` +
						`  1. Activate Git hooks: git config core.hooksPath .githooks\n` +
						`  2. Verify harness:     repo-harness verify "${config.targetDir}"\n` +
						`  3. Configure GitHub:   repo-harness github "${config.targetDir}" [--dry-run]\n`,
				);
			}
			return 0;
		}

		if (command === "sync") {
			const report = syncRepository(targetDir, {
				apply: Boolean(flags.apply),
				check: Boolean(flags.check),
				upgrade: Boolean(flags.upgrade),
				ratchetBaseline: Boolean(flags["ratchet-baseline"]),
				checkGitHub: Boolean(flags["check-github"]),
				fixGitHub: Boolean(flags["fix-github"]),
				repo: flags.repo,
				force: Boolean(flags.force),
			});
			if (flags.json) {
				process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			} else {
				process.stdout.write(formatSyncReport(report));
			}
			return report.ok ? 0 : 1;
		}

		if (command === "github") {
			const approvals = flags.approvals !== undefined ? Number(flags.approvals) : 0;
			if (!Number.isInteger(approvals) || approvals < 0) {
				throw new Error("--approvals must be a non-negative integer");
			}
			const result = bootstrapGitHub(targetDir, {
				repo: flags.repo,
				approvals,
				requireCodeowners: Boolean(flags["require-codeowners"]),
				dryRun: Boolean(flags["dry-run"]),
			});
			process.stdout.write(`${result.summary}\n`);
			return result.ok ? 0 : 1;
		}

		if (command === "verify") {
			const result = verifyRepository(targetDir);
			for (const check of result.checks) {
				const mark = check.ok ? "PASS" : "FAIL";
				process.stdout.write(`  [${mark}] ${check.name}${check.detail ? ` — ${check.detail}` : ""}\n`);
			}
			process.stdout.write(result.ok ? "Harness verification passed.\n" : "Harness verification failed.\n");
			return result.ok ? 0 : 1;
		}

		throw new Error(`Unknown command "${command}". Run 'repo-harness --help' for usage.`);
	} catch (error) {
		process.stderr.write(`repo-harness: ${error.message}\n`);
		return 1;
	}
}
