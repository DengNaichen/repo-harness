export function renderClaudeSettings() {
	const cfg = {
		_managedBy: "repo-harness",
		hooks: {
			SessionStart: [
				{
					matcher: "startup|resume",
					hooks: [
						{
							type: "command",
							command: '"${CLAUDE_PROJECT_DIR}/.agents/skills/git-workflow/scripts/setup-worktree" --if-needed',
							timeout: 300,
						},
					],
				},
			],
			PreToolUse: [
				{
					matcher: "Edit|Write|MultiEdit|NotebookEdit",
					hooks: [
						{
							type: "command",
							command: 'node "${CLAUDE_PROJECT_DIR}/scripts/write-scope-guard.mjs" --hook',
							timeout: 15,
						},
					],
				},
			],
			WorktreeRemove: [
				{
					hooks: [
						{
							type: "command",
							command: 'node "${CLAUDE_PROJECT_DIR}/.agents/skills/git-workflow/scripts/worktree-runtime.mjs" cleanup-hook',
							timeout: 120,
						},
					],
				},
			],
		},
	};
	return `${JSON.stringify(cfg, null, 2)}\n`;
}

export function renderCodexEnvironment(config) {
	return `# repo-harness:managed
version = 1
name = "${config.projectSlug}"

[setup]
script = "./.agents/skills/git-workflow/scripts/setup-worktree"

[setup.darwin]
script = "./.agents/skills/git-workflow/scripts/setup-worktree"
`;
}

export function renderCodexHooks() {
	const cfg = {
		_managedBy: "repo-harness",
		hooks: {
			SessionStart: [
				{
					matcher: "startup|resume",
					hooks: [
						{
							type: "command",
							command: '"./.agents/skills/git-workflow/scripts/setup-worktree" --if-needed',
							timeout: 300,
						},
					],
				},
			],
			PreToolUse: [
				{
					matcher: "Edit|Write|MultiEdit|NotebookEdit",
					hooks: [
						{
							type: "command",
							command: 'node "./scripts/write-scope-guard.mjs" --hook',
							timeout: 15,
						},
					],
				},
			],
		},
	};
	return `${JSON.stringify(cfg, null, 2)}\n`;
}

export function renderCursorWorktrees() {
	const cfg = {
		_managedBy: "repo-harness",
		"setup-worktree-unix": "./.agents/skills/git-workflow/scripts/setup-worktree",
	};
	return `${JSON.stringify(cfg, null, 2)}\n`;
}

export function renderDockerComposeWorktree(config) {
	return `# repo-harness:managed
# Worktree-isolated Docker Compose override.
# Usage (from a secondary worktree after setup-worktree):
#   docker compose --env-file .env.worktree -f docker-compose.yml -f docker-compose.worktree.yml up -d
x-harness-labels: &harness-labels
  com.repo-harness.dev-runtime: "true"
  com.repo-harness.clone-id: "\${HARNESS_CLONE_ID:-primary}"
  com.repo-harness.worktree-id: "\${HARNESS_WORKTREE_ID:-primary}"

services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: ${config.projectSlug}
      POSTGRES_PASSWORD: dev-only-password
      POSTGRES_DB: \${POSTGRES_DB:-${config.projectSlug.replaceAll("-", "_")}_dev}
    ports:
      - "127.0.0.1:\${POSTGRES_PORT:-55432}:5432"
    labels: *harness-labels
    volumes:
      - pgdata:/var/lib/postgresql/data

volumes:
  pgdata:
    name: \${POSTGRES_VOLUME:-${config.projectSlug}-dev-pgdata}
    labels: *harness-labels
`;
}
