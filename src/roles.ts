import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeRoot, dataDir, home } from './paths.ts';
import { CATEGORIES, type CategoryName } from './settings.ts';

/**
 * Roles: a kind of crew member (designer, backend, reviewer, researcher) the lead picks per task with `spawn --role`.
 *
 *   roles/<name>.md                 built-in roles, in the code
 *   <home>/roles/<name>.md          the user's own roles; one with a built-in's name replaces it whole
 *   <home>/data/roles/<name>/_general.md, <project>.md
 *                                   role notes: what earlier crew members of the role taught the lead, one line each,
 *                                   curated by the lead through /remember and injected into the crew member's prompt
 *
 * A role file is front matter (description, category, skills) and a short body of instructions.
 */

export interface Role {
  name: string;
  description: string;
  /** The category a spawn of this role gets when it names no --category, --agent or --model. */
  category?: CategoryName;
  /** Skills the crew member loads before the work. */
  skills: string[];
  body: string;
  /** Where the role was read from. */
  file: string;
}

const ROLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** Each notes file is cut at this size in the prompt (about 30 lines), so a role's notes never cost more than about 1k tokens. */
export const NOTES_FILE_BYTES = 1536;

export const builtinRolesDir = (root: string = codeRoot): string => join(root, 'roles');
export const userRolesDir = (env: NodeJS.ProcessEnv = process.env): string => join(home(env), 'roles');
export const roleNotesDir = (env: NodeJS.ProcessEnv = process.env): string => join(dataDir(env), 'roles');

function parseRole(name: string, file: string): Role {
  const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const end = src.startsWith('---\n') ? src.indexOf('\n---', 4) : -1;
  if (end < 0) throw new Error(`${file}: a role file starts with front matter (---, description, category, skills, ---)`);
  const fields = new Map<string, string>();
  for (const line of src.slice(4, end).split('\n')) {
    const m = /^(\w+):\s*(.*)$/.exec(line.trim());
    if (m) fields.set(m[1] as string, (m[2] as string).trim());
  }
  const description = fields.get('description') ?? '';
  if (!description) throw new Error(`${file}: the front matter needs a description`);
  const category = fields.get('category') || undefined;
  if (category && !CATEGORIES.includes(category as CategoryName)) throw new Error(`${file}: category "${category}" is not one of ${CATEGORIES.join(', ')}`);
  const skills = (fields.get('skills') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const body = src.slice(end + 4).trim();
  if (!body) throw new Error(`${file}: the role has no instructions below its front matter`);
  return { name, description, ...(category ? { category: category as CategoryName } : {}), skills, body, file };
}

const roleFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md') && ROLE_RE.test(f.slice(0, -3))).map((f) => f.slice(0, -3)) : []);

const roleNames = (env: NodeJS.ProcessEnv, root: string = codeRoot): string[] => [...new Set([...roleFiles(builtinRolesDir(root)), ...roleFiles(userRolesDir(env))])].sort();

/** Every role, the user's over the built-ins, by name. Throws on a broken role file. */
export function listRoles(env: NodeJS.ProcessEnv = process.env, root: string = codeRoot): Role[] {
  return roleNames(env, root).map((n) => loadRole(n, env, root));
}

export function loadRole(name: string, env: NodeJS.ProcessEnv = process.env, root: string = codeRoot): Role {
  if (!ROLE_RE.test(name)) throw new Error(`"${name}" is not a role name (lowercase letters, digits and -)`);
  const own = join(userRolesDir(env), `${name}.md`);
  const builtin = join(builtinRolesDir(root), `${name}.md`);
  const file = existsSync(own) ? own : existsSync(builtin) ? builtin : null;
  if (!file) throw new Error(`Unknown role "${name}". Roles: ${roleNames(env, root).join(', ') || 'none'} (mate dispatch lists them)`);
  return parseRole(name, file);
}

/** The role notes files that apply to a task of this project: the role's general notes, then the project's. */
export function roleNotesFiles(role: string, project: string | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = join(roleNotesDir(env), role);
  // _general cannot be a project's name (they start with a letter or digit), so the two never meet.
  return [join(dir, '_general.md'), ...(project && project !== 'scratch' ? [join(dir, `${project}.md`)] : [])];
}

/** A notes file's text, cut at NOTES_FILE_BYTES on a line boundary, with a marker when cut. */
const notesOf = (file: string): string => readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
const overBudget = (text: string): boolean => Buffer.byteLength(text) > NOTES_FILE_BYTES;

function readNotes(file: string): string {
  if (!existsSync(file)) return '';
  const text = notesOf(file);
  if (!overBudget(text)) return text;
  const head = Buffer.from(text).subarray(0, NOTES_FILE_BYTES).toString('utf8');
  const cut = head.slice(0, Math.max(0, head.lastIndexOf('\n'))).trim();
  return `${cut}\n(more notes were cut here: this file is over its budget)`;
}

/** The prompt section a crew member of this role gets: its instructions, the skills to load and its notes. */
export function roleSection(name: string, project: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const role = loadRole(name, env);
  const parts = [`## Your role: ${role.name}\n\n${role.body}`];
  if (role.skills.length) parts.push(`Load these skills before the work: ${role.skills.join(', ')}. One you do not have: say so in your final report and go on without it.`);
  const notes = roleNotesFiles(name, project, env).map(readNotes).filter(Boolean);
  if (notes.length) parts.push(`## ${role.name} notes (what earlier ${role.name} crew members learned; follow them)\n\n${notes.join('\n')}`);
  return parts.join('\n\n');
}

/** For the digest: where role notes live, and any file over its budget, which /remember should trim. */
export function roleNotesLine(env: NodeJS.ProcessEnv = process.env): string {
  const dir = roleNotesDir(env);
  const files = existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) => readdirSync(join(dir, d.name)).filter((f) => f.endsWith('.md')).map((f) => `${d.name}/${f}`))
    : [];
  const over = files.filter((f) => overBudget(notesOf(join(dir, f))));
  const where = dir.replaceAll('\\', '/');
  return `--- role notes: ${where}/<role>/_general.md and <project>.md, ${files.length} file${files.length === 1 ? '' : 's'}${over.length ? `; OVER BUDGET (trim with /remember): ${over.join(', ')}` : ''} ---`;
}

/** `mate dispatch`'s roles block. */
export function rolesText(env: NodeJS.ProcessEnv = process.env): string[] {
  const lines = roleNames(env).map((n) => {
    try {
      const r = loadRole(n, env);
      return `  ${r.name}${r.category ? ` (${r.category})` : ''}: ${r.description}`;
    } catch (err) {
      return `  ${n}: BROKEN, cannot be used until fixed: ${(err as Error).message}`;
    }
  });
  if (!lines.length) return [];
  return ['Roles: add --role <name> when one fits the task; it sets the default category and gives the crew member its instructions and notes.', ...lines];
}

/**
 * A task's role section: rendered fresh (current notes), else the snapshot taken at spawn or sent by the PC, so a role file
 * removed or broken since never stops a crew member from starting again. A reviewer recorded before roles existed is a reviewer.
 */
export function roleFor(t: { role?: string; roleText?: string; reviewOf?: string; project: string; scratch?: boolean }, env: NodeJS.ProcessEnv = process.env): string {
  const name = t.role ?? (t.reviewOf ? 'reviewer' : undefined);
  if (!name) return t.roleText ?? '';
  try {
    return roleSection(name, t.scratch ? undefined : t.project, env);
  } catch {
    return t.roleText ?? '';
  }
}
