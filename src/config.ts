import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { readJson, writeJsonAtomic } from './fsx.ts';
import { validateCategories, validateLaneCapacity, validateLead, validateProjectCapacity, validateTopic, type Categories, type LaneConfig, type LeadSettings } from './settings.ts';
import { clonePath, configDir, configPath, dataDir, projectsDir, projectsPath, stateDir } from './paths.ts';

/** How to start one agent CLI. Each is an argv array; `{prompt}` is replaced by the prompt text. */
export interface AgentTemplate {
  /** Interactive session that stays open for the user (amigo). Optional: some agents can only be crew members. */
  amigo?: string[];
  /**
   * A crew member. Claude Code runs it as an interactive session (any -p is dropped); other agents run one task and exit, unless
   * `interactive` says the template starts an interactive session.
   */
  member: string[];
  /**
   * The member template starts an interactive session (as `agy -i {prompt}`): it gets its tab's terminal, to draw its screen and
   * take input, and stays open after each turn. Left out or false: it runs one task and exits, its output kept in output.log.
   * Claude Code crew members are always interactive.
   */
  interactive?: boolean;
}

/** config.json: every setting of amigo except the project registry (data/projects.json), which amigo itself writes. */
export interface Config {
  /** The switch for phone notifications (notify.ts). Off unless it is true. */
  ENABLE_NOTIFICATIONS: boolean;
  /** The ntfy topic they go to; empty falls back to the NTFY_TOPIC variable. */
  ntfyTopic: string;
  /** The agent, model and effort of amigo's own session. */
  amigo?: LeadSettings;
  /** Which models do simple, normal, hard and premium work (dispatch.ts). */
  categories?: Categories;
  agents: Record<string, AgentTemplate>;
  /** Agent used when --agent is not given. Defaults to the first one in `agents`. */
  defaultAgent?: string;
  /** Memory one crew member needs, in MB. A crew member starts only while free memory minus this stays at or above reserveMb. */
  memberMb: number;
  /** Free memory, in MB, that must remain after a crew member starts. */
  reserveMb: number;
  /** The context size, in tokens, at which amigo's own session rotates to a fresh one (rotate.ts); 0 never rotates. */
  rotateAtTokens: number;
  /**
   * A Claude Code crew member's context window, in tokens: it compacts its conversation shortly before this (Claude Code keeps about
   * 33K back), so a long task does not re-read an ever larger context on every call. 0 leaves the user's own setting.
   */
  memberContextTokens: number;
  /** How many crew members run at once (capacity.ts). Left out: only the memory check above. */
  laneCapacity?: LaneConfig;
  /** At most this many crew members of a project at once. */
  projectCapacity?: Record<string, number>;
}

/** Settings an older amigo wrote into the file itself: dropped quietly, the Boss never chose them. */
const RETIRED_KEYS: readonly string[] = ['checkTimeoutMin', 'armMb', 'maxArms'];

const CONFIG_KEYS: readonly (keyof Config)[] = ['ENABLE_NOTIFICATIONS', 'ntfyTopic', 'amigo', 'categories', 'agents', 'defaultAgent', 'memberMb', 'reserveMb', 'rotateAtTokens', 'memberContextTokens', 'laneCapacity', 'projectCapacity'];

/** The smallest autoCompactWindow Claude Code takes. */
const MIN_CONTEXT_TOKENS = 100_000;

/** How a project's work is delivered. */
export type DeliveryMode = 'no-mistakes' | 'direct-PR' | 'local-only';
export const DELIVERY_MODES: readonly DeliveryMode[] = ['no-mistakes', 'direct-PR', 'local-only'];
/** What an unregistered project, or a registry entry without one, resolves to. */
export const DEFAULT_MODE: DeliveryMode = 'no-mistakes';

/**
 * One registered project. amigo works on its own clone in projects/<name> (`path`, derived, never stored), made from `source`
 * by `amigo add`. The registry records the Boss's standing delivery posture: `mode`, `yolo` (merge authority only: amigo may
 * merge green, in-scope work itself).
 */
export interface Project {
  name: string;
  /** What the clone was made from: a URL or a local path, as given to git clone. */
  source: string;
  /** amigo's clone: projects/<name> under the home. Read-only to amigo except through the guarded sync (see sync.ts). */
  path: string;
  mode: DeliveryMode;
  yolo: boolean;
  /** The project has no CI: a PR with no check reported may then merge. Off by default, an empty check list is not green. */
  noCi?: boolean;
  /** The Boss confirmed the hooks in the project's own .claude/settings.json: crew worktrees are then auto-trusted although the default branch defines hooks (see trust.ts). */
  trustHooks?: boolean;
  /** New builds of this project run on this machine (a hc machine, see remote.ts) instead of here; spawn --on names one for a single task. */
  machine?: string;
  /** A live install of this project (a folder the Boss runs it from), fast-forwarded after a confirmed merge. */
  live?: string;
  addedAt?: string;
  /** Rules every crew member working on this project must follow. */
  notes?: string;
  /** Shell commands the startup briefing runs in the clone (see briefing.ts). Not gates. Left out: the defaults for a GitHub repo; an empty list: none. */
  liveCommands?: string[];
  /** Plain-words things a crew member looks at for the startup briefing. Not gates. */
  watch?: string[];
}

const STARTER_CONFIG: Config = { ENABLE_NOTIFICATIONS: false, ntfyTopic: '', agents: {}, memberMb: 600, reserveMb: 2048, rotateAtTokens: 300_000, memberContextTokens: 300_000 };

/**
 * A satellite home belongs to a PC's amigo (remote-side.ts): it holds the crew members that run on this machine, and never drains,
 * refreshes or spawns on its own. config/satellite.json marks it.
 */
export const satellitePath = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'satellite.json');
export const isSatellite = (env: NodeJS.ProcessEnv = process.env): boolean => existsSync(satellitePath(env));

/** Create the home's folders with an empty config and project registry. Returns true on the first run. */
export function ensureHome(env: NodeJS.ProcessEnv = process.env): boolean {
  let created = false;
  for (const dir of [configDir(env), dataDir(env), stateDir(env), projectsDir(env)]) mkdirSync(dir, { recursive: true });
  if (!existsSync(configPath(env))) {
    writeJsonAtomic(configPath(env), STARTER_CONFIG);
    created = true;
  }
  if (!existsSync(projectsPath(env))) writeJsonAtomic(projectsPath(env), { projects: [] });
  return created;
}

function isArgv(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x !== '');
}

export function validateConfig(raw: unknown, where = 'config.json'): Config {
  const o = raw as Partial<Config> | null;
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${where}: must be a JSON object`);
  for (const key of Object.keys(o)) if (!(CONFIG_KEYS as readonly string[]).includes(key) && !RETIRED_KEYS.includes(key)) throw new Error(`${where}: unknown setting "${key}" (known: ${CONFIG_KEYS.join(', ')})`);
  if (o.ENABLE_NOTIFICATIONS !== undefined && typeof o.ENABLE_NOTIFICATIONS !== 'boolean') throw new Error(`${where}: "ENABLE_NOTIFICATIONS" must be true or false`);
  const agents = o.agents ?? {};
  if (typeof agents !== 'object' || Array.isArray(agents)) throw new Error(`${where}: "agents" must be an object`);
  for (const [name, t] of Object.entries(agents)) {
    for (const kind of ['amigo', 'member'] as const) {
      const argv = (t as Partial<AgentTemplate> | null)?.[kind];
      if (kind === 'amigo' && argv === undefined) continue;
      if (!isArgv(argv)) throw new Error(`${where}: agents.${name}.${kind} must be a non-empty array of strings`);
      if (!argv.slice(1).some((a) => a.includes('{prompt}'))) throw new Error(`${where}: agents.${name}.${kind} needs a "{prompt}" argument`);
    }
    const interactive = (t as Partial<AgentTemplate>).interactive;
    if (interactive !== undefined && typeof interactive !== 'boolean') throw new Error(`${where}: agents.${name}.interactive must be true or false`);
  }
  const mb = (key: 'memberMb' | 'reserveMb'): number => {
    const v = o[key] ?? STARTER_CONFIG[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`${where}: "${key}" must be a number of MB, 0 or more`);
    return v;
  };
  const memberMb = mb('memberMb');
  const reserveMb = mb('reserveMb');
  const rotateAtTokens = o.rotateAtTokens ?? STARTER_CONFIG.rotateAtTokens;
  if (typeof rotateAtTokens !== 'number' || !Number.isInteger(rotateAtTokens) || rotateAtTokens < 0) throw new Error(`${where}: "rotateAtTokens" must be a whole number of tokens, 0 or more (0 never rotates)`);
  const memberContextTokens = o.memberContextTokens ?? STARTER_CONFIG.memberContextTokens;
  if (typeof memberContextTokens !== 'number' || !Number.isInteger(memberContextTokens) || (memberContextTokens !== 0 && memberContextTokens < MIN_CONTEXT_TOKENS)) throw new Error(`${where}: "memberContextTokens" must be a whole number of tokens, ${MIN_CONTEXT_TOKENS} or more, or 0 (the user's own setting)`);
  if (o.defaultAgent !== undefined && !(o.defaultAgent in agents)) throw new Error(`${where}: defaultAgent "${o.defaultAgent}" is not in "agents"`);
  const amigo = o.amigo === undefined ? undefined : validateLead(o.amigo, `${where}: amigo`);
  const categories = o.categories === undefined ? undefined : validateCategories(o.categories, `${where}: categories`);
  for (const [name, c] of Object.entries(categories ?? {})) {
    for (const [i, p] of c.use.entries()) if (!(p.agent in agents)) throw new Error(`${where}: categories.${name}.use[${i}].agent "${p.agent}" is not in "agents"`);
  }
  if (amigo?.agent && !(amigo.agent in agents)) throw new Error(`${where}: amigo.agent "${amigo.agent}" is not in "agents"`);
  return {
    ENABLE_NOTIFICATIONS: o.ENABLE_NOTIFICATIONS ?? false,
    ntfyTopic: validateTopic(o.ntfyTopic, `${where}: ntfyTopic`),
    ...(amigo ? { amigo } : {}),
    ...(categories ? { categories } : {}),
    agents,
    ...(o.defaultAgent ? { defaultAgent: o.defaultAgent } : {}),
    memberMb,
    reserveMb,
    rotateAtTokens,
    memberContextTokens,
    ...(o.laneCapacity === undefined ? {} : { laneCapacity: validateLaneCapacity(o.laneCapacity, `${where}: laneCapacity`) }),
    ...(o.projectCapacity === undefined ? {} : { projectCapacity: validateProjectCapacity(o.projectCapacity, `${where}: projectCapacity`) }),
  };
}

/** Settings files that config.json replaced. One left behind is reported, never quietly ignored. */
const REPLACED: Record<string, string> = { 'crew-dispatch.json': 'categories', 'lane-capacity': 'laneCapacity', 'project-capacity': 'projectCapacity' };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  for (const [file, key] of Object.entries(REPLACED)) {
    const old = join(configDir(env), file);
    if (existsSync(old)) throw new Error(`${old} is no longer read: move its settings to "${key}" in ${configPath(env)} (see "Configuration" in the README), then delete it.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath(env), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return validateConfig(STARTER_CONFIG, configPath(env));
    // Node's message quotes the text around a syntax error, which can be the ntfy topic: only where it is may be shown.
    const where = /\(line \d+ column \d+\)/.exec((err as Error).message)?.[0];
    throw new Error(err instanceof SyntaxError ? `${configPath(env)} is not valid JSON${where ? ` ${where}` : ''}: look for a missing quote, comma or bracket there.` : `Cannot read ${configPath(env)}: ${(err as Error).message}`);
  }
  return validateConfig(raw, configPath(env));
}

/** Why config.json cannot be used, or null. Nothing queued starts and amigo's session does not rotate until it is fixed. */
export function configProblem(env: NodeJS.ProcessEnv): string | null {
  try {
    loadConfig(env);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** The agent to use: the one asked for, else defaultAgent, else the first configured. */
export function pickAgent(config: Config, wanted: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const names = Object.keys(config.agents);
  if (names.length === 0) throw new Error(`No agent configured yet. Add one to ${configPath(env)} (see "Agents" in the README).`);
  const name = wanted ?? config.defaultAgent ?? (names[0] as string);
  if (!config.agents[name]) throw new Error(`Unknown agent "${name}". Configured: ${names.join(', ')}`);
  return name;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** An hc machine name: it is passed to hc as an argument and written into records, so it is as plain as a project name. */
export const MACHINE_RE = NAME_RE;

export function validProjectName(name: string): boolean {
  return NAME_RE.test(name);
}

const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');

/** The registry as stored: every field but the derived `path`. */
export type StoredProject = Omit<Project, 'path'>;

export function validateProjects(raw: unknown, where = 'projects.json', env: NodeJS.ProcessEnv = process.env): Project[] {
  const list = (raw as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(list)) throw new Error(`${where}: must look like {"projects": [...]}`);
  const seen = new Set<string>();
  return list.map((p: Partial<Project> & Record<string, unknown>, i) => {
    if (typeof p?.name !== 'string' || !NAME_RE.test(p.name)) throw new Error(`${where}: project #${i + 1} needs a "name" (letters, digits, . _ -)`);
    const bad = (what: string) => new Error(`${where}: project "${p.name}": ${what}`);
    if (seen.has(p.name)) throw new Error(`${where}: project "${p.name}" is listed twice`);
    seen.add(p.name);
    if (typeof p.source !== 'string' || !p.source.trim()) throw bad('needs a "source" (the URL or path its clone was made from)');
    const mode = p.mode ?? DEFAULT_MODE;
    if (!DELIVERY_MODES.includes(mode)) throw bad(`"mode" must be one of ${DELIVERY_MODES.join(', ')}`);
    if (p.yolo !== undefined && typeof p.yolo !== 'boolean') throw bad('"yolo" must be true or false');
    if (p.live !== undefined && (typeof p.live !== 'string' || !isAbsolute(p.live))) throw bad('"live" must be an absolute folder path');
    if (p.noCi !== undefined && typeof p.noCi !== 'boolean') throw bad('"noCi" must be true or false');
    if (p.trustHooks !== undefined && typeof p.trustHooks !== 'boolean') throw bad('"trustHooks" must be true or false');
    if (p.machine !== undefined && (typeof p.machine !== 'string' || !MACHINE_RE.test(p.machine))) throw bad('"machine" must be a machine name (letters, digits, . _ -)');
    if (p.notes !== undefined && typeof p.notes !== 'string') throw bad('"notes" must be text');
    if (p.addedAt !== undefined && typeof p.addedAt !== 'string') throw bad('"addedAt" must be text');
    // checks, risky (the per-project gates before the delivery modes) and branchPrefix (branches are named after their task now)
    // are no longer read: an old entry keeps working without them, and drops them when the registry is next saved.
    for (const key of ['liveCommands', 'watch'] as const) {
      if (p[key] !== undefined && !isTextList(p[key])) throw bad(`"${key}" must be a list of non-empty strings`);
    }
    return {
      name: p.name,
      source: p.source,
      path: clonePath(p.name, env),
      mode,
      yolo: p.yolo ?? false,
      ...(p.noCi ? { noCi: true } : {}),
      ...(p.trustHooks ? { trustHooks: true } : {}),
      ...(p.machine ? { machine: p.machine } : {}),
      ...(p.live ? { live: p.live } : {}),
      ...(p.addedAt ? { addedAt: p.addedAt } : {}),
      ...(p.notes ? { notes: p.notes } : {}),
      ...(p.liveCommands ? { liveCommands: p.liveCommands } : {}),
      ...(p.watch?.length ? { watch: p.watch } : {}),
    };
  });
}

export function loadProjects(env: NodeJS.ProcessEnv = process.env): Project[] {
  return validateProjects(readJson<unknown>(projectsPath(env), { projects: [] }), projectsPath(env), env);
}

/** Write the registry (validated first). `path` is derived, so it is never stored. */
export function saveProjects(projects: Project[], env: NodeJS.ProcessEnv = process.env): Project[] {
  const stored: StoredProject[] = projects.map(({ path: _path, ...rest }) => rest);
  const next = validateProjects({ projects: stored }, projectsPath(env), env);
  writeJsonAtomic(projectsPath(env), { projects: next.map(({ path: _path, ...rest }) => rest) });
  return next;
}

export function findProject(projects: Project[], name: string): Project {
  const p = projects.find((x) => x.name === name);
  if (!p) throw new Error(`Unknown project "${name}". Known: ${projects.map((x) => x.name).join(', ') || '(none yet: amigo add <git url or path>)'}`);
  return p;
}

/** Do two clone sources name the same place (a local path compared as a real path, a URL as written, less trailing slashes)? */
export const sameSource = (a: string, b: string): boolean => {
  const n = (s: string) => (isAbsolute(s) ? (process.platform === 'win32' ? resolve(s).toLowerCase() : resolve(s)) : s.replace(/\/+$/, ''));
  return n(a) === n(b);
};

/** A project name from a clone source: "https://github.com/me/My App.git" -> "my-app". */
export function nameFromSource(source: string): string {
  const last = source.replace(/[\\/]+$/, '').split(/[\\/:]/).pop() ?? '';
  const slug = last
    .replace(/\.git$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|-+$/g, '');
  return slug || 'project';
}

/**
 * Why a project's builds cannot run on another machine, or null when they can. Only direct-PR works: local-only would leave the
 * branch on the machine alone, and no-mistakes needs its tool and daemon there (a later phase). The machine clones the project from
 * its source, so that must be a URL it can reach.
 */
export function remoteDeliveryProblem(p: Pick<Project, 'name' | 'mode' | 'source'>, machine: string): string | null {
  if (p.mode === 'local-only') return `${p.name} delivers local-only: its branch would exist only on ${machine}, so its work could never land. Remote crew members need a pushed branch (direct-PR).`;
  if (p.mode === 'no-mistakes') return `${p.name} delivers through no-mistakes, which needs the no-mistakes tool and its daemon on ${machine}; amigo does not set that up yet. Remote crew members work in direct-PR projects for now.`;
  if (!/^(https?:\/\/|ssh:\/\/|git@)/i.test(p.source)) return `${p.name} was cloned from ${p.source}, a path on this machine, which ${machine} cannot clone. Register it from its git URL (amigo add <url>).`;
  return null;
}

/** A registered project's delivery posture, or the default for an unregistered one (`warning` says so). */
export function projectPosture(name: string, env: NodeJS.ProcessEnv = process.env): { mode: DeliveryMode; yolo: boolean; warning?: string } {
  const p = loadProjects(env).find((x) => x.name === name);
  if (!p) return { mode: DEFAULT_MODE, yolo: false, warning: `project "${name}" is not registered; defaulting to ${DEFAULT_MODE}, yolo off` };
  return { mode: p.mode, yolo: p.yolo };
}

/** Add a line to a project's notes (the hard rules every later crew member gets). */
export function addNote(name: string, text: string, env: NodeJS.ProcessEnv = process.env): Project {
  const projects = loadProjects(env);
  const old = findProject(projects, name);
  if (!text.trim()) throw new Error('The note is empty');
  const project: Project = { ...old, notes: [old.notes?.trim(), text.trim()].filter(Boolean).join('\n') };
  return findProject(saveProjects(projects.map((p) => (p.name === name ? project : p)), env), name);
}
