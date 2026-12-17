import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { codexHome } from './codex.ts';
import { readJson, writeJsonAtomic } from './fsx.ts';
import { stateDir } from './paths.ts';

/**
 * How much of each agent's usage limit is left, so a spawn whose category lists several equally fitting models goes to the agent
 * furthest from its limit. Read from what the tools record themselves, never guessed:
 *
 *   Codex        its session logs ($CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl) carry `rate_limits` (primary and secondary
 *                windows, used_percent, resets_at in epoch seconds) on every token count.
 *   Claude Code  hands `rate_limits` (five_hour and seven_day: used_percentage, resets_at) to its status line. mate's sessions run
 *                `mate _statusline`, which keeps the latest reading in state/quota/claude.json and then runs the user's own
 *                status line.
 *
 * A window whose reset time has passed counts as unused. No reading, or one older than STALE_MS: unknown.
 */

export interface Window {
  usedPercent: number;
  /** Epoch milliseconds. */
  resetsAt: number | null;
}

export interface Usage {
  windows: Window[];
  /** When the reading was taken, epoch milliseconds. */
  at: number;
}

/** A reading this old says too little about now. */
const STALE_MS = 6 * 60 * 60_000;
const TAIL_BYTES = 256 * 1024;

const claudePath = (env: NodeJS.ProcessEnv): string => join(stateDir(env), 'quota', 'claude.json');

/** Keep Claude Code's latest rate-limit reading (from a status-line payload). Readings with no windows are ignored. */
export function recordClaudeUsage(payload: unknown, env: NodeJS.ProcessEnv, now = Date.now()): void {
  const limits = (payload as { rate_limits?: Record<string, { used_percentage?: unknown; resets_at?: unknown }> } | null)?.rate_limits;
  if (!limits || typeof limits !== 'object') return;
  const windows: Window[] = [];
  for (const w of Object.values(limits)) {
    if (typeof w?.used_percentage !== 'number') continue;
    windows.push({ usedPercent: w.used_percentage, resetsAt: epochMs(w.resets_at) });
  }
  if (!windows.length) return;
  mkdirSync(join(stateDir(env), 'quota'), { recursive: true });
  writeJsonAtomic(claudePath(env), { windows, at: now } satisfies Usage);
}

/** A reset time as epoch milliseconds: from epoch seconds, epoch milliseconds or an ISO date. */
function epochMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** The newest Codex session log: the date folders sort by name, the files in the newest day by modification time. */
function newestRollout(root: string): string | null {
  const newestDir = (dir: string): string | null => {
    if (!existsSync(dir)) return null;
    const names = readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort();
    return names.length ? join(dir, names.at(-1)!) : null;
  };
  let dir: string | null = join(root, 'sessions');
  for (let i = 0; i < 3 && dir; i++) dir = newestDir(dir);
  if (!dir) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => join(dir as string, f));
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

function tail(file: string): string {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

export function codexUsage(env: NodeJS.ProcessEnv): Usage | null {
  let file: string | null;
  try {
    file = newestRollout(codexHome(env));
  } catch {
    return null;
  }
  if (!file) return null;
  const lines = tail(file).split('\n').reverse();
  for (const line of lines) {
    if (!line.includes('"rate_limits"')) continue;
    try {
      const o = JSON.parse(line) as { timestamp?: string; payload?: { rate_limits?: Record<string, { used_percent?: unknown; resets_at?: unknown } | null> } };
      const limits = o.payload?.rate_limits;
      if (!limits) continue;
      const windows = (['primary', 'secondary'] as const)
        .map((k) => limits[k])
        .filter((w): w is { used_percent: number; resets_at?: unknown } => typeof w?.used_percent === 'number')
        .map((w) => ({ usedPercent: w.used_percent, resetsAt: epochMs(w.resets_at) }));
      if (windows.length) return { windows, at: Date.parse(o.timestamp ?? '') || statSync(file).mtimeMs };
    } catch {
      // a cut line at the start of the read
    }
  }
  return null;
}

export const claudeUsage = (env: NodeJS.ProcessEnv): Usage | null => readJson<Usage | null>(claudePath(env), null);

/** Percent of the tightest limit still free (0-100), or null when unknown. */
export function headroom(u: Usage | null, now = Date.now()): number | null {
  if (!u || now - u.at > STALE_MS) return null;
  const used = u.windows.map((w) => (w.resetsAt !== null && w.resetsAt <= now ? 0 : w.usedPercent));
  return Math.max(0, Math.round(100 - Math.max(0, ...used)));
}

export function usageFor(kind: 'claude' | 'codex' | 'other', env: NodeJS.ProcessEnv): Usage | null {
  return kind === 'claude' ? claudeUsage(env) : kind === 'codex' ? codexUsage(env) : null;
}

/** One line per agent for `mate dispatch`. */
export function describeHeadroom(left: number | null): string {
  return left === null ? 'usage left: unknown' : `usage left: ${left}%`;
}

/** The user's own status line command, from Claude Code's settings, or null. */
export function userStatusLine(env: NodeJS.ProcessEnv, home: string): string | null {
  const file = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json');
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as { statusLine?: { type?: string; command?: string } };
    return s.statusLine?.type === 'command' && s.statusLine.command?.trim() ? s.statusLine.command : null;
  } catch {
    return null;
  }
}
