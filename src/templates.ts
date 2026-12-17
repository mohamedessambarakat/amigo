import type { AgentTemplate } from './config.ts';

/**
 * Known agent CLIs: the command templates the README documents and `install-skill` adds to config.json. Flags come from each tool's
 * documentation. Claude Code and Codex can lead (`lead`) and run live crew sessions; the others run crew members that do one task
 * and exit. Codex keeps its sandbox on: `--approve-for-me` runs it in workspace-write and sends what the sandbox blocks (a commit in a linked worktree, git over
 * https) to Codex's automatic reviewer instead of the user. The Codex lead runs without the sandbox, like a Claude lead: on Windows
 * the sandbox is a separate offline user, so mate's own git calls (owned by another user) and GitHub calls would fail. The lead only
 * runs mate's guarded commands; the user chose this on 2026-12-17.
 */
export const TEMPLATES: Record<string, AgentTemplate> = {
  claude: { lead: ['claude', '{prompt}'], member: ['claude', '--permission-mode', 'auto', '{prompt}'] },
  codex: { lead: ['codex', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '{prompt}'], member: ['codex', '--approve-for-me', '{prompt}'] },
  gemini: { member: ['gemini', '--approval-mode', 'auto_edit', '-p', '{prompt}'] },
  grok: { member: ['grok', '-p', '--always-approve', '{prompt}'] },
};
