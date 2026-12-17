import os from 'node:os';
import { join } from 'node:path';

/**
 * The parts of config.json the user tunes: which model does which kind of work (`categories`), mate's own model (`mate`), phone
 * notifications, and how many crew members run at once. Types and validation only; config.ts reads the file. Anything malformed
 * or misspelled throws with the field's name: the user's settings are never guessed or quietly ignored.
 */

/** Every effort any agent takes. Which ones an agent takes is effortsFor (config.ts checks each setting against its agent). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Effort = (typeof EFFORTS)[number];
/** Claude Code's --effort levels. */
export const CLAUDE_EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Codex's model_reasoning_effort levels, as its config reference lists them (each model takes a subset). */
export const CODEX_EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** The efforts an agent of this kind takes; another agent CLI gets none passed, so any is recorded. */
export const effortsFor = (kind: 'claude' | 'codex' | 'other'): readonly Effort[] => (kind === 'claude' ? CLAUDE_EFFORTS : kind === 'codex' ? CODEX_EFFORTS : EFFORTS);

export const CATEGORIES = ['simple', 'normal', 'hard', 'premium'] as const;
export type CategoryName = (typeof CATEGORIES)[number];

/** One model that may do a category's work. */
export interface Profile {
  /** A name in `agents`. */
  agent: string;
  model?: string;
  effort?: Effort;
  /** What this model does best, in plain words: how mate chooses between a category's models. */
  bestFor?: string;
}

export interface Category {
  /** The work that belongs here, in plain words. mate judges it; code never matches the prose. */
  when: string;
  /** The models for it. mate picks by `bestFor`; the first one is the default. */
  use: Profile[];
}

export type Categories = Record<CategoryName, Category>;

/** The session the user talks to. Fields left out follow the defaults of the agent and its CLI. */
export interface LeadSettings {
  agent?: string;
  model?: string;
  effort?: Effort;
}

export interface LaneConfig {
  /** How many crew members run at once: a fixed cap, or 'auto' for a budget measured from free memory, CPU load and disk. */
  cap: number | 'auto';
  /** Memory to keep available, in GB. */
  minAvailGb?: number;
  /** Disk to keep free, in GB. */
  minDiskGb?: number;
  /** A 1-minute load ceiling. */
  maxLoad1?: number;
  /** auto only: a ceiling on lanes. */
  maxLanes?: number;
  /** Admit nothing while one of these files exists. */
  reserveFlags: { path: string; label: string }[];
  /** Let the verdict hold spawns back; otherwise it only reports. */
  admitSpawns: boolean;
}

type Fields = Record<string, unknown>;

/** `v` as an object with no field outside `known`. */
export function fields(v: unknown, where: string, known: readonly string[]): Fields {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be an object`);
  for (const key of Object.keys(v)) if (!known.includes(key)) throw new Error(`${where}: unknown field "${key}" (known: ${known.join(', ')})`);
  return v as Fields;
}

function text(v: unknown, where: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${where} must be non-empty text`);
  return v.trim();
}

function effort(v: unknown, where: string): Effort | undefined {
  if (v !== undefined && !EFFORTS.includes(v as Effort)) throw new Error(`${where} must be one of ${EFFORTS.join(', ')}`);
  return v as Effort | undefined;
}

/** The object without its undefined fields. */
function given<T extends object>(o: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

export function validateCategories(v: unknown, where: string): Categories {
  const o = fields(v, where, CATEGORIES);
  return Object.fromEntries(
    CATEGORIES.map((name) => {
      const at = `${where}.${name}`;
      if (o[name] === undefined) throw new Error(`${at} is missing: all of ${CATEGORIES.join(', ')} are needed`);
      const c = fields(o[name], at, ['when', 'use']);
      const when = text(c.when, `${at}.when`);
      if (!when) throw new Error(`${at}.when is required: the work that belongs here`);
      if (!Array.isArray(c.use) || !c.use.length) throw new Error(`${at}.use must be a list with at least one model`);
      const use = c.use.map((p, i): Profile => {
        const pat = `${at}.use[${i}]`;
        const x = fields(p, pat, ['agent', 'model', 'effort', 'bestFor']);
        const agent = text(x.agent, `${pat}.agent`);
        if (!agent) throw new Error(`${pat}.agent is required`);
        return given<Profile>({ agent, model: text(x.model, `${pat}.model`), effort: effort(x.effort, `${pat}.effort`), bestFor: text(x.bestFor, `${pat}.bestFor`) });
      });
      return [name, { when, use }];
    }),
  ) as Categories;
}

export function validateLead(v: unknown, where: string): LeadSettings {
  const o = fields(v, where, ['agent', 'model', 'effort']);
  return given<LeadSettings>({ agent: text(o.agent, `${where}.agent`), model: text(o.model, `${where}.model`), effort: effort(o.effort, `${where}.effort`) });
}

/** An ntfy topic. The name is all anyone needs to read or send its messages, so an error never repeats it. */
export function validateTopic(v: unknown, where: string): string {
  if (v === undefined || v === '') return '';
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) throw new Error(`${where} must be an ntfy topic name: up to 64 letters, digits, _ or - (not a URL)`);
  return v;
}

const isAbsoluteAnywhere = (p: string): boolean => p.startsWith('~/') || p.startsWith('~\\') || /^([A-Za-z]:[\\/]|\/)/.test(p);
export const expandHome = (p: string): string => (p.startsWith('~/') || p.startsWith('~\\') ? join(os.homedir(), p.slice(2)) : p);

export function validateLaneCapacity(v: unknown, where: string): LaneConfig {
  const o = fields(v, where, ['cap', 'minAvailGb', 'minDiskGb', 'maxLoad1', 'maxLanes', 'reserveFlags', 'admitSpawns']);
  const whole = (x: unknown): boolean => Number.isInteger(x) && (x as number) >= 0;
  if (o.cap !== 'auto' && !whole(o.cap)) throw new Error(`${where}.cap must be a whole number or "auto"`);
  const num = (key: string): number | undefined => {
    const x = o[key];
    if (x !== undefined && (typeof x !== 'number' || !Number.isFinite(x) || x < 0)) throw new Error(`${where}.${key} must be a number, 0 or more`);
    return x as number | undefined;
  };
  if (o.maxLanes !== undefined && o.cap !== 'auto') throw new Error(`${where}.maxLanes only goes with "cap": "auto"`);
  if (o.maxLanes !== undefined && !whole(o.maxLanes)) throw new Error(`${where}.maxLanes must be a whole number`);
  if (o.admitSpawns !== undefined && typeof o.admitSpawns !== 'boolean') throw new Error(`${where}.admitSpawns must be true or false`);
  const flags = o.reserveFlags ?? [];
  if (!Array.isArray(flags)) throw new Error(`${where}.reserveFlags must be a list`);
  return {
    ...given<Omit<LaneConfig, 'reserveFlags' | 'admitSpawns'>>({ cap: o.cap as LaneConfig['cap'], minAvailGb: num('minAvailGb'), minDiskGb: num('minDiskGb'), maxLoad1: num('maxLoad1'), maxLanes: num('maxLanes') }),
    reserveFlags: flags.map((f, i) => {
      const at = `${where}.reserveFlags[${i}]`;
      const x = fields(f, at, ['path', 'label']);
      const path = text(x.path, `${at}.path`);
      if (!path || !isAbsoluteAnywhere(path)) throw new Error(`${at}.path must be an absolute or ~/ path`);
      return { path, label: text(x.label, `${at}.label`) ?? 'reserved' };
    }),
    admitSpawns: o.admitSpawns === true,
  };
}

/** A reserve flag's path with ~ resolved. The config keeps it as written, so saving the file never rewrites the user's text. */
export const flagPath = (f: { path: string }): string => expandHome(f.path);

/** `{"<project>": <at most this many of its crew members at once>}`. */
export function validateProjectCapacity(v: unknown, where: string): Record<string, number> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${where} must be an object of project names and numbers`);
  for (const [name, cap] of Object.entries(v)) if (!Number.isInteger(cap) || (cap as number) < 1) throw new Error(`${where}.${name} must be a whole number, 1 or more`);
  return v as Record<string, number>;
}
