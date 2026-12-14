import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { backlogActive, listItems } from './backlog.ts';
import { claudeProjectsDir, transcriptFolder } from './claude.ts';
import { loadProjects } from './config.ts';
import { withLock } from './fsx.ts';
import { dataDir, draftsDir, home, lockPath, scratchDir, stateDir, taskDataDir, taskDir, worktreePoolDir } from './paths.ts';
import { keepMemberNumber, listTasks, runnerAlive, type Task } from './tasks.ts';
import { destroyWorktree, idleWorktrees, treehousePath } from './worktree.ts';

/**
 * `amigo clear`: what finished work leaves on disk, in groups the Boss picks from. Only leftovers are ever listed: settings, projects,
 * the backlog, boss.md, learnings.md, open tasks and whatever they use are not, and treehouse itself refuses a worktree that is leased,
 * in use, dirty or unmerged. Every item is judged again at the moment it is removed.
 */
export const GROUPS = ['tasks', 'worktrees', 'scratch', 'chats', 'reports', 'unknown'] as const;
export type GroupName = (typeof GROUPS)[number];

export interface Item {
  /** Names it within its group (`--keep <label>`). */
  label: string;
  bytes: number;
  /** When it last changed, in ms. */
  at: number;
  /** Delete it; throws with the reason when it cannot or must no longer be deleted. */
  remove: () => void;
}

export interface Group {
  name: GroupName;
  title: string;
  /** What clearing it costs. */
  note: string;
  /** Picked unless the Boss says otherwise. */
  ticked: boolean;
  items: Item[];
}

/** A file this fresh may still be in use (a draft about to be sent, a session about to end). */
const FRESH_MS = 10 * 60_000;

/** Size and last change of a file or folder. Links are counted as themselves, never followed. */
function measure(path: string): { bytes: number; at: number } {
  let bytes = 0;
  let at = 0;
  const walk = (p: string): void => {
    let s;
    try {
      s = lstatSync(p);
    } catch {
      return; // gone meanwhile
    }
    if (s.isDirectory()) {
      let names: string[] = [];
      try {
        names = readdirSync(p);
      } catch {
        // unreadable: counted as empty, and removing it says why it fails
      }
      for (const n of names) walk(join(p, n));
    } else {
      bytes += s.size;
      at = Math.max(at, s.mtimeMs);
    }
  };
  walk(path);
  return { bytes, at };
}

const total = (paths: string[]): { bytes: number; at: number } =>
  paths.map(measure).reduce((a, b) => ({ bytes: a.bytes + b.bytes, at: Math.max(a.at, b.at) }), { bytes: 0, at: 0 });

const del = (path: string): void => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const isDir = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
function dropIfEmpty(dir: string): void {
  if (isDir(dir) && !readdirSync(dir).length) rmdirSync(dir);
}

/** The tasks, split by whether anything still needs their files: not closed, its tab still open, or named by a task that is. */
function splitTasks(env: NodeJS.ProcessEnv): { finished: Map<string, Task>; needed: Map<string, Task> } {
  const all = listTasks(env);
  const open = all.filter((t) => t.status !== 'closed' || runnerAlive(t.id, env));
  const ids = new Set(open.flatMap((t) => [t.id, t.after, t.reviewOf]));
  // A close whose backlog move is still pending needs its record.
  for (const f of entries(join(stateDir(env), 'backlog-close'))) ids.add(f.replace(/\.json$/, ''));
  return { finished: new Map(all.filter((t) => !ids.has(t.id)).map((t) => [t.id, t])), needed: new Map(all.filter((t) => ids.has(t.id)).map((t) => [t.id, t])) };
}

/** Everything that can be cleared now, and what could not be looked at. */
export function leftovers(env: NodeJS.ProcessEnv = process.env): { groups: Group[]; notes: string[] } {
  const notes: string[] = [];
  const { finished, needed } = splitTasks(env);
  const known = new Set([...finished.keys(), ...needed.keys()]);
  const stillFinished = (id: string): void => {
    if (!splitTasks(env).finished.has(id)) throw new Error('it is in use again');
  };
  const fresh = (at: number): boolean => Date.now() - at < FRESH_MS;

  const tasks = [...finished.keys()].map((id): Item => {
    // The report is an item of its own; the record goes last, so a half-removed task is offered again.
    const paths = () => [...entries(taskDataDir(id, env)).filter((f) => f !== 'report.md').map((f) => join(taskDataDir(id, env), f)), taskDir(id, env)];
    return {
      label: id,
      ...total(paths()),
      remove: () =>
        withLock(lockPath('queue', env), () => {
          stillFinished(id);
          keepMemberNumber(id, env);
          paths().forEach(del);
          dropIfEmpty(taskDataDir(id, env));
        }),
    };
  });

  const reports: Item[] = [];
  const unknown: Item[] = [];
  const waiting = new Set(backlogActive(env) ? listItems(env).filter((i) => i.state !== 'done').map((i) => i.id) : []);
  for (const name of entries(dataDir(env))) {
    const dir = join(dataDir(env), name);
    if (!isDir(dir) || needed.has(name) || waiting.has(name)) continue;
    const report = join(dir, 'report.md');
    if (existsSync(report)) {
      reports.push({
        label: name,
        ...measure(report),
        remove: () => {
          if (known.has(name) && existsSync(taskDir(name, env))) stillFinished(name);
          del(report);
          dropIfEmpty(dir);
        },
      });
    }
    if (known.has(name) || !readdirSync(dir).some((f) => f !== 'report.md')) continue;
    const size = total(readdirSync(dir).filter((f) => f !== 'report.md').map((f) => join(dir, f)));
    // A task being spawned right now has its folder before its record.
    if (fresh(size.at)) continue;
    unknown.push({
      label: `data/${name}`,
      ...size,
      remove: () => {
        for (const f of readdirSync(dir)) if (f !== 'report.md') del(join(dir, f));
        dropIfEmpty(dir);
      },
    });
  }

  const scratch: Item[] = [];
  for (const name of entries(join(stateDir(env), 'scratch'))) {
    if (needed.has(name)) continue;
    const dir = scratchDir(name, env);
    const size = measure(dir);
    if (finished.has(name)) scratch.push({ label: `scratch/${name}`, ...size, remove: () => (existsSync(taskDir(name, env)) && stillFinished(name), del(dir)) });
    else if (!fresh(size.at)) unknown.push({ label: `scratch/${name}`, ...size, remove: () => del(dir) });
  }
  for (const [from, dir] of [['drafts', draftsDir(env)], ['archive', join(home(env), 'archive')]] as const) {
    for (const name of entries(dir)) {
      const size = measure(join(dir, name));
      if (!fresh(size.at)) scratch.push({ label: `${from}/${name}`, ...size, remove: () => del(join(dir, name)) });
    }
  }

  const worktrees: Item[] = [];
  if (!treehousePath(env)) notes.push('Idle worktrees were not checked: treehouse is not installed.');
  else {
    for (const p of loadProjects(env).filter((x) => existsSync(x.path))) {
      try {
        const { idle, kept } = idleWorktrees(p.path, env);
        for (const w of idle) worktrees.push({ label: idle.length > 1 ? `${p.name}/${w.name}` : p.name, bytes: w.bytes, at: lstatSync(w.path).mtimeMs, remove: () => destroyWorktree(p.path, w.path, env) });
        notes.push(...kept.map((k) => `Kept a worktree of ${p.name}: ${k}`));
      } catch (err) {
        notes.push(`The worktrees of ${p.name} could not be checked: ${(err as Error).message}`);
      }
    }
  }

  const titles: Record<GroupName, [string, string, boolean, Item[]]> = {
    tasks: ['Finished tasks', 'records, briefs and logs', true, tasks],
    worktrees: ['Idle worktrees', 'the next task there starts slower', true, worktrees],
    scratch: ['Scratch, drafts, archive', 'files of finished one-off tasks', true, scratch],
    chats: ["Workers' Claude chats", 'cannot be reopened afterwards', false, workerChats(finished, needed, env)],
    reports: ['Survey reports', 'backlog items may link to them', false, reports],
    unknown: ['Folders with no task record', 'amigo cannot tell what they are for', false, unknown],
  };
  const groups = GROUPS.map((name): Group => {
    const [title, note, ticked, items] = titles[name];
    return { name, title, note, ticked, items: items.sort((a, b) => b.bytes - a.bytes) };
  });
  return { groups: groups.filter((g) => g.items.length), notes };
}

/**
 * Claude Code's transcripts of crew sessions, one item per folder: the sessions of finished tasks, and any other in a folder only crew
 * members work in (this home's scratch folders and worktrees, and those of its earlier layouts). amigo's own sessions run in the home
 * itself, and the Boss's anywhere else, so neither is ever listed; nor is a session an open task can resume.
 */
function workerChats(finished: Map<string, Task>, needed: Map<string, Task>, env: NodeJS.ProcessEnv): Item[] {
  const root = claudeProjectsDir(env);
  const sessions = new Set([...finished.values()].flatMap((t) => (t.sessionId ? [t.sessionId] : [])));
  const inUse = new Set([...needed.values()].flatMap((t) => (t.sessionId ? [t.sessionId] : [])));
  const places = [scratchDir('', env), worktreePoolDir(env), join(home(env), 'worktrees'), join(home(env), 'scratch')];
  // Before it was amigo, the default home was ~/.octomaxxing.
  if (home(env) === join(os.homedir(), '.amigo')) places.push(...['worktrees', 'scratch'].map((d) => join(os.homedir(), '.octomaxxing', d)));
  const prefixes = places.map((p) => `${transcriptFolder(p.replace(/[\\/]+$/, ''))}-`);
  const items: Item[] = [];
  for (const folder of entries(root)) {
    const dir = join(root, folder);
    if (!isDir(dir)) continue;
    const crewOnly = prefixes.some((p) => folder.startsWith(p));
    // A session is <id>.jsonl, with a folder <id> beside it when it kept more than the transcript.
    const ids = [...new Set(readdirSync(dir).map((f) => f.replace(/\.jsonl$/, '')))].filter((id) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && !inUse.has(id) && (crewOnly || sessions.has(id)));
    const old = ids.map((id) => ({ paths: [join(dir, `${id}.jsonl`), join(dir, id)], ...total([join(dir, `${id}.jsonl`), join(dir, id)]) })).filter((s) => Date.now() - s.at >= FRESH_MS);
    if (!old.length) continue;
    items.push({
      label: folder,
      bytes: old.reduce((n, s) => n + s.bytes, 0),
      at: Math.max(...old.map((s) => s.at)),
      remove: () => {
        old.flatMap((s) => s.paths).forEach(del);
        dropIfEmpty(dir);
      },
    });
  }
  return items;
}

export function size(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 || n >= 10 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

const age = (at: number): string => {
  const days = Math.floor((Date.now() - at) / 86_400_000);
  return days < 1 ? 'today' : days === 1 ? '1 day old' : `${days} days old`;
};
const sum = (items: Item[]): number => items.reduce((n, i) => n + i.bytes, 0);
export const itemLine = (i: Item): string => `${i.label}  ${size(i.bytes)}${i.at ? `, ${age(i.at)}` : ''}`;
export const groupLine = (g: Group): string => `${g.title.padEnd(28)}${String(g.items.length).padStart(4)}  ${size(sum(g.items)).padStart(8)}   ${g.note}`;

/** Everything listed, for --dry-run and for amigo itself. */
export function leftoversText({ groups, notes }: ReturnType<typeof leftovers>): string {
  if (!groups.length) return ['Nothing to clear.', ...notes].join('\n');
  return [
    ...groups.flatMap((g) => [`${g.name}: ${g.title}, ${g.items.length} item(s), ${size(sum(g.items))} - ${g.note}`, ...g.items.map((i) => `  ${itemLine(i)}`)]),
    ...notes,
    `Nothing was deleted. In a terminal, amigo clear asks what to remove; otherwise: amigo clear <group>... [--keep <item>]... --yes`,
  ].join('\n');
}

export interface Picked {
  group: GroupName;
  item: Item;
}

/** The items of the named groups, less the kept ones. An unknown name throws: nothing is deleted on a typo. */
export function pickItems(groups: Group[], names: string[], keep: string[]): Picked[] {
  for (const n of names) if (!GROUPS.includes(n as GroupName)) throw new Error(`Unknown group "${n}": ${GROUPS.join(', ')}`);
  const picked = groups.filter((g) => names.includes(g.name)).flatMap((g) => g.items.map((item) => ({ group: g.name, item })));
  for (const k of keep) if (!picked.some((p) => p.item.label === k)) throw new Error(`--keep ${k}: no such item in ${names.join(', ')} (see amigo clear --dry-run). Nothing was deleted.`);
  return picked.filter((p) => !keep.includes(p.item.label));
}

/** Delete the picked items. One that fails is reported with its reason and the rest go on. */
export function clearItems(picked: Picked[]): { text: string; ok: boolean } {
  let bytes = 0;
  let removed = 0;
  const failed: string[] = [];
  for (const { item } of picked) {
    try {
      item.remove();
      removed++;
      bytes += item.bytes;
    } catch (err) {
      failed.push(`  ${item.label}: ${(err as Error).message}`);
    }
  }
  return { text: [`Cleared ${removed} item(s), ${size(bytes)}.`, ...(failed.length ? [`Not cleared (${failed.length}):`, ...failed] : [])].join('\n'), ok: !failed.length };
}
