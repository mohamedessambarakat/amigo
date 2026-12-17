import type { AgentTemplate } from './config.ts';

/**
 * Known agent CLIs: the command templates the README documents and `install-skill` adds to config.json. Flags come from each tool's
 * documentation. Claude Code and Codex can lead (`lead`) and run live crew sessions; the others run crew members that do one task
 * and exit. Codex keeps its sandbox on: `--approve-for-me` sends what the sandbox blocks (a commit in a linked worktree, git over
 * https) to Codex's automatic reviewer instead of the user.
 */
export const TEMPLATES: Record<string, AgentTemplate> = {
  claude: { lead: ['claude', '{prompt}'], member: ['claude', '--permission-mode', 'auto', '{prompt}'] },
  codex: { lead: ['codex', '--approve-for-me', '--sandbox', 'workspace-write', '{prompt}'], member: ['codex', '--approve-for-me', '--sandbox', 'workspace-write', '{prompt}'] },
  gemini: { member: ['gemini', '--approval-mode', 'auto_edit', '-p', '{prompt}'] },
  grok: { member: ['grok', '-p', '--always-approve', '{prompt}'] },
};
