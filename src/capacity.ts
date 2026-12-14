import { existsSync, statfsSync } from 'node:fs';
import os from 'node:os';
import { loadConfig, type Config } from './config.ts';
import { sleepSync } from './fsx.ts';
import { configPath, home } from './paths.ts';
import { freeMemMb } from './ram.ts';
import { flagPath, type LaneConfig } from './settings.ts';
import type { Task } from './tasks.ts';

/**
 * Capacity, two optional settings in config.json:
 *
 * laneCapacity: how many crew members this home runs at once (LaneConfig in settings.ts): a fixed cap, or `auto` for a budget measured on
 * every call from free memory, CPU load and disk. It holds spawns back only with admitSpawns; otherwise it reports.
 *
 * projectCapacity: at most N crew members of a project at once (a heavy test suite, a device). A place is held by every build or
 * survey of the project from its start until its PR is recorded or it is closed.
 *
 * A spawn beyond either stays queued and starts when a place frees (drain). A malformed config.json starts nothing.
 */

export interface Vitals {
  availMb: number | null;
  totalMb: number;
  cores: number;
  load1: number | null;
  load5: number | null;
  diskFreeMb: number | null;
}

const envNum = (env: NodeJS.ProcessEnv, key: string): number | null => (env[key] !== undefined && env[key] !== '' && Number.isFinite(Number(env[key])) ? Number(env[key]) : null);

/** Busy share of all cores over a short sample, times the cores: Windows has no load average (os.loadavg() is always 0 there). */
function sampledLoad(ms = 250): number {
  const busy = () => os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, total: a.total + c.times.idle + c.times.user + c.times.nice + c.times.sys + c.times.irq }), { idle: 0, total: 0 });
  const a = busy();
  sleepSync(ms);
  const b = busy();
  const total = b.total - a.total;
  return total > 0 ? ((total - (b.idle - a.idle)) / total) * os.cpus().length : 0;
}

/** This machine's readings. AMIGO_FREE_MB, AMIGO_LOAD1, AMIGO_CORES and AMIGO_DISK_FREE_MB stand in for a probe (tests). */
export function readVitals(env: NodeJS.ProcessEnv = process.env): Vitals {
  const cores = envNum(env, 'AMIGO_CORES') ?? os.availableParallelism();
  let load1 = envNum(env, 'AMIGO_LOAD1');
  let load5 = load1;
  if (load1 === null) {
    if (process.platform === 'win32') {
      load1 = load5 = sampledLoad();
    } else {
      [load1, load5] = os.loadavg() as [number, number];
    }
  }
  let diskFreeMb = envNum(env, 'AMIGO_DISK_FREE_MB');
  if (diskFreeMb === null) {
    try {
      const s = statfsSync(existsSync(home(env)) ? home(env) : os.homedir());
      diskFreeMb = Math.floor((s.bavail * s.bsize) / 1024 / 1024);
    } catch {
      diskFreeMb = null;
    }
  }
  let availMb: number | null;
  try {
    availMb = freeMemMb(env);
  } catch {
    availMb = null;
  }
  return { availMb, totalMb: Math.floor(os.totalmem() / 1024 / 1024), cores, load1, load5, diskFreeMb };
}

/** What one crew member costs before anything is measured (2 GB, 1 core, 3 GB of disk). */
export const LANE_COST = { memMb: 2048, cores: 1, diskMb: 3072 };
/** A lane started this recently reserves a full lane's cost: its footprint is not visible to the probes yet. */
export const YOUNG_MS = 180_000;

/** A task that holds a lane: started and not closed (queued tasks have not started). */
export const holdsLane = (t: Task): boolean => t.status !== 'queued' && t.status !== 'closed';

export interface Verdict {
  admit: boolean;
  /** Lanes open for queued work; null without a cap. */
  freeLanes: number | null;
  reasons: string[];
  /** Whether the verdict may hold spawns back (laneCapacity is set with admitSpawns). */
  gating: boolean;
}

/** The lane verdict for one more crew member. `extraYoung` counts crew members started since `tasks` was read. */
export function laneVerdict(cfg: LaneConfig, tasks: Task[], v: Vitals, now: number = Date.now(), extraYoung = 0): Omit<Verdict, 'gating'> {
  const lanes = tasks.filter(holdsLane).length + extraYoung;
  const young = tasks.filter((t) => holdsLane(t) && t.startedAt && now - Date.parse(t.startedAt) < YOUNG_MS).length + extraYoung;
  const reasons: string[] = [];
  for (const f of cfg.reserveFlags) if (existsSync(flagPath(f))) reasons.push(`reserve: ${f.label}`);
  if (cfg.maxLoad1 !== undefined && v.load1 !== null && v.load1 >= cfg.maxLoad1) reasons.push(`load: 1-minute load ${v.load1.toFixed(2)} is at or over maxLoad1 ${cfg.maxLoad1}`);
  if (cfg.cap === 'auto') {
    if (v.load1 !== null && v.load1 / v.cores >= 1) reasons.push(`cpu: 1-minute load ${v.load1.toFixed(2)} is at or over ${v.cores} cores`);
    const budgets: { name: string; open: number }[] = [];
    if (v.availMb !== null) {
      const keptMb = cfg.minAvailGb !== undefined ? cfg.minAvailGb * 1024 : Math.max(v.totalMb * 0.1, 2048);
      budgets.push({ name: 'memory', open: Math.floor((v.availMb - keptMb - young * LANE_COST.memMb) / LANE_COST.memMb) });
    }
    if (v.load1 !== null) budgets.push({ name: 'cpu', open: Math.floor((v.cores * 0.85 - Math.max(v.load1, v.load5 ?? v.load1) - young * LANE_COST.cores) / LANE_COST.cores) });
    if (v.diskFreeMb !== null) {
      const keptMb = (cfg.minDiskGb ?? 10) * 1024;
      budgets.push({ name: 'disk', open: Math.floor((v.diskFreeMb - keptMb - young * LANE_COST.diskMb) / LANE_COST.diskMb) });
    }
    if (cfg.maxLanes !== undefined) budgets.push({ name: 'ceiling', open: cfg.maxLanes - lanes });
    // Memory is the one reading the budget cannot do without: then only the static ceiling counts, or nothing.
    const usable = v.availMb === null ? budgets.filter((b) => b.name === 'ceiling') : budgets;
    if (v.availMb === null) reasons.push(`memory: unmeasurable${cfg.maxLanes === undefined ? ', and no maxLanes to fall back on' : ''}`);
    const tightest = usable.reduce<{ name: string; open: number } | null>((a, b) => (a === null || b.open < a.open ? b : a), null);
    const free = Math.max(0, tightest?.open ?? 0);
    if (free === 0 && tightest) reasons.push(`${tightest.name}: no room for another lane`);
    return { admit: free > 0 && reasons.length === 0, freeLanes: free, reasons };
  }
  if (v.load1 !== null && v.load1 >= v.cores) reasons.push(`cpu: 1-minute load ${v.load1.toFixed(2)} is at or over ${v.cores} cores`);
  if (v.availMb !== null) {
    if (cfg.minAvailGb !== undefined ? v.availMb - cfg.minAvailGb * 1024 < 1024 : (v.availMb / v.totalMb) * 100 < 10) reasons.push(`memory: ${v.availMb} MB available`);
  }
  if (v.diskFreeMb !== null && (v.diskFreeMb < 5120 || (cfg.minDiskGb !== undefined && v.diskFreeMb < cfg.minDiskGb * 1024))) reasons.push(`disk: ${v.diskFreeMb} MB free`);
  const free = reasons.length ? 0 : Math.max(0, cfg.cap - lanes);
  if (!reasons.length && free === 0) reasons.push(`full: ${lanes} of ${cfg.cap} lanes in use`);
  return { admit: free > 0 && reasons.length === 0, freeLanes: free, reasons };
}

/**
 * Whether one more crew member may start now, as far as lane capacity goes. Without laneCapacity, or without its admitSpawns, it is
 * not gating (drain keeps its memory check).
 */
export function laneAdmission(config: Config, tasks: Task[], env: NodeJS.ProcessEnv, extraYoung = 0, vitals: () => Vitals = () => readVitals(env)): Verdict {
  const cfg = config.laneCapacity;
  if (!cfg?.admitSpawns) return { admit: true, freeLanes: null, reasons: [], gating: false };
  return { ...laneVerdict(cfg, tasks, vitals(), Date.now(), extraYoung), gating: true };
}

/** A task that holds one of its project's places: a started build or survey of that project, until its PR is recorded or it is closed. */
const holdsPlace = (t: Task, project: string): boolean => t.project === project && !t.scratch && !t.reviewOf && holdsLane(t) && !t.pr;

/** Why a task of `project` may not start for project capacity, or null. */
export function projectCapacityProblem(config: Config, project: string, tasks: Task[], extra: string[] = []): string | null {
  const cap = config.projectCapacity?.[project];
  if (cap === undefined) return null;
  const holders = [...tasks.filter((t) => holdsPlace(t, project)).map((t) => t.id), ...extra];
  return holders.length >= cap ? `${project} is at its capacity of ${cap} (held by ${holders.join(', ')})` : null;
}

/** `amigo capacity`: one machine-readable line, then a short summary. */
export function capacityReport(tasks: Task[], env: NodeJS.ProcessEnv = process.env): string {
  const { laneCapacity: lane, projectCapacity } = loadConfig(env);
  const v = readVitals(env);
  const lanes = tasks.filter(holdsLane).length;
  const fmt = (x: number | null, digits = 0) => (x === null ? 'unknown' : x.toFixed(digits));
  const host = `load1=${fmt(v.load1, 2)} cores=${v.cores} mem_free_pct=${v.availMb === null ? 'unknown' : Math.round((v.availMb / v.totalMb) * 100)} disk_free_mb=${fmt(v.diskFreeMb)}`;
  const lines: string[] = [];
  if (!lane) {
    lines.push(`capacity: free_lanes=unknown reason=no-target lanes=${lanes} target=none ${host}`, `${lanes} lane(s) in use. No laneCapacity in ${configPath(env)}, so this only reports.`);
  } else {
    const verdict = laneVerdict(lane, tasks, v);
    const reason = verdict.reasons.length ? verdict.reasons.map((r) => r.split(':')[0]).join(',') : 'ok';
    const target = lane.cap === 'auto' ? `auto${lane.maxLanes !== undefined ? `(max ${lane.maxLanes})` : ''}` : String(lane.cap);
    lines.push(`capacity: free_lanes=${verdict.freeLanes} reason=${reason} lanes=${lanes} target=${target} ${host}`);
    lines.push(`${lanes} lane(s) in use, ${verdict.freeLanes} open${verdict.reasons.length ? `. Constrained: ${verdict.reasons.join('; ')}` : ''}.`);
    lines.push(lane.admitSpawns ? 'admitSpawns: a crew member beyond this stays queued.' : 'No admitSpawns: this verdict only reports; spawns are not held back by it.');
  }
  for (const [name, cap] of Object.entries(projectCapacity ?? {})) {
    const holders = tasks.filter((t) => holdsPlace(t, name)).map((t) => t.id);
    lines.push(`project ${name}: ${holders.length} of ${cap}${holders.length ? ` (${holders.join(', ')})` : ''}`);
  }
  return lines.join('\n');
}
