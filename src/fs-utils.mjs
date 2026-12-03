import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const MANAGED_MARKERS = [
	"# repo-harness:managed",
	"// repo-harness:managed",
	"<!-- repo-harness:managed -->",
	'"_managedBy": "repo-harness"',
];

export function sha256(content) {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

export function hasManagedMarker(content) {
	const head = content.slice(0, 600);
	return MANAGED_MARKERS.some((marker) => head.includes(marker));
}

export function writeManagedFile(rootDir, relPath, content, options = {}) {
	const absPath = join(rootDir, relPath);
	const executable = Boolean(options.executable);
	const dryRun = Boolean(options.dryRun);
	const force = Boolean(options.force);
	const expectedChecksum = options.expectedChecksums?.[relPath];

	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	const nextChecksum = sha256(normalized);

	if (existsSync(absPath)) {
		const stat = lstatSync(absPath);
		if (stat.isSymbolicLink()) {
			if (!force) {
				return { path: relPath, action: "skipped", reason: "existing symlink", checksum: nextChecksum };
			}
		} else {
			const existing = readFileSync(absPath, "utf8");
			const existingChecksum = sha256(existing);
			if (existing === normalized) {
				if (!dryRun && executable) chmodSync(absPath, 0o755);
				return { path: relPath, action: "unchanged", checksum: nextChecksum };
			}
			if (!force && !hasManagedMarker(existing)) {
				return {
					path: relPath,
					action: "skipped",
					reason: "user-owned file (use --force to overwrite)",
					checksum: existingChecksum,
				};
			}
			if (!force && expectedChecksum && existingChecksum !== expectedChecksum) {
				return {
					path: relPath,
					action: "conflict",
					reason: "managed file was modified locally (checksum mismatch; use --force to overwrite)",
					checksum: existingChecksum,
				};
			}
		}
		if (!dryRun) {
			if (stat.isSymbolicLink()) unlinkSync(absPath);
			writeFileSync(absPath, normalized, "utf8");
			if (executable) chmodSync(absPath, 0o755);
		}
		return { path: relPath, action: "updated", checksum: nextChecksum };
	}

	if (!dryRun) {
		mkdirSync(dirname(absPath), { recursive: true });
		writeFileSync(absPath, normalized, "utf8");
		if (executable) chmodSync(absPath, 0o755);
	}
	return { path: relPath, action: "created", checksum: nextChecksum };
}

export function ensureSymlink(rootDir, relPath, target, options = {}) {
	const absPath = join(rootDir, relPath);
	const dryRun = Boolean(options.dryRun);
	const force = Boolean(options.force);

	try {
		const stat = lstatSync(absPath);
		if (stat.isSymbolicLink()) {
			const current = readlinkSync(absPath);
			if (current === target) {
				return { path: relPath, action: "unchanged" };
			}
			if (!force) {
				return { path: relPath, action: "skipped", reason: `symlink points to ${current}` };
			}
			if (!dryRun) {
				unlinkSync(absPath);
				symlinkSync(target, absPath);
			}
			return { path: relPath, action: "updated" };
		}
		if (!force) {
			return { path: relPath, action: "skipped", reason: "regular file exists (use --force to replace with symlink)" };
		}
		if (!dryRun) {
			unlinkSync(absPath);
			symlinkSync(target, absPath);
		}
		return { path: relPath, action: "updated" };
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
	}

	if (!dryRun) {
		mkdirSync(dirname(absPath), { recursive: true });
		symlinkSync(target, absPath);
	}
	return { path: relPath, action: "created" };
}

export function mergeGitignore(rootDir, managedEntries, options = {}) {
	const relPath = ".gitignore";
	const absPath = join(rootDir, relPath);
	const dryRun = Boolean(options.dryRun);
	const begin = "# >>> repo-harness managed >>>";
	const end = "# <<< repo-harness managed <<<";
	const block = `${begin}\n${managedEntries.join("\n")}\n${end}`;

	if (!existsSync(absPath)) {
		if (!dryRun) writeFileSync(absPath, `${block}\n`, "utf8");
		return { path: relPath, action: "created" };
	}

	const existing = readFileSync(absPath, "utf8");
	const startIdx = existing.indexOf(begin);
	const endIdx = existing.indexOf(end);
	let next;
	if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
		next = `${existing.slice(0, startIdx)}${block}${existing.slice(endIdx + end.length)}`;
		if (!next.endsWith("\n")) next += "\n";
	} else {
		const sep = existing.endsWith("\n") ? "\n" : "\n\n";
		next = `${existing}${sep}${block}\n`;
	}

	if (next === existing) {
		return { path: relPath, action: "unchanged" };
	}
	if (!dryRun) writeFileSync(absPath, next, "utf8");
	return { path: relPath, action: "updated" };
}
