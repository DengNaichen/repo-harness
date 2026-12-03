#!/usr/bin/env node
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
		p = `${p.slice(0, -3)}/`;
	}
	if (!p.startsWith("/") && !p.startsWith("*")) {
		p = `/${p}`;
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
		`* ${defaultOwner}`,
		"",
		"# Shared Contracts (read-only during parallel agent work; requires Contract PR)",
	];
	const contractOwners = (ownership.contracts?.owners?.length ? ownership.contracts.owners : [defaultOwner]).join(" ");
	for (const glob of ownership.contracts?.paths ?? []) {
		lines.push(`${toCodeownerPattern(glob)} ${contractOwners}`);
	}
	lines.push("");
	lines.push("# Domain Ownership Boundaries");
	for (const [name, domain] of Object.entries(ownership.domains ?? {})) {
		const owners = (domain.owners?.length ? domain.owners : [defaultOwner]).join(" ");
		lines.push(`# domain: ${name}`);
		for (const glob of domain.paths ?? []) {
			lines.push(`${toCodeownerPattern(glob)} ${owners}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

const ownership = JSON.parse(readFileSync(ownershipPath, "utf8"));
const expected = render(ownership);
const checkOnly = process.argv.includes("--check");

if (checkOnly) {
	if (!existsSync(codeownersPath)) {
		process.stderr.write("render-codeowners: .github/CODEOWNERS is missing. Run 'node scripts/render-codeowners.mjs'.\n");
		process.exit(1);
	}
	const actual = readFileSync(codeownersPath, "utf8");
	if (actual !== expected) {
		process.stderr.write("render-codeowners: .github/CODEOWNERS drifted from .agents/ownership.json. Run 'node scripts/render-codeowners.mjs'.\n");
		process.exit(1);
	}
	process.stdout.write("CODEOWNERS matches .agents/ownership.json\n");
} else {
	mkdirSync(dirname(codeownersPath), { recursive: true });
	writeFileSync(codeownersPath, expected, "utf8");
	process.stdout.write("Updated .github/CODEOWNERS from .agents/ownership.json\n");
}
