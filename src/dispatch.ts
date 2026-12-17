import { agentKind, loadConfig, type Config } from './config.ts';
import { describeHeadroom, headroom, usageFor } from './quota.ts';
import { configPath } from './paths.ts';
import { rolesText } from './roles.ts';
import { CATEGORIES, EFFORTS, effortsFor, type Categories, type CategoryName, type Effort, type Profile } from './settings.ts';

/**
 * Which agent, model and effort a crew member gets, from config.json's `categories` (settings.ts). mate judges the category
 * and chooses between its models by their bestFor notes; code turns `spawn --category` into the concrete launch, read from the
 * file at that moment, so an edit counts from the next spawn.
 *
 * Precedence: the user's explicit choice for the task (--agent, --model, --effort), then the category, then the default agent.
 */

export const EFFORT_FALLBACK =
  'Effort, when neither the user nor the category names one: low for well-understood work with an explicit bounded path, xhigh for ambiguous investigation or design, the levels between as complexity, uncertainty, blast radius or open-ended reasoning rise. Never max unless the user asked for it.';

const describe = (p: Profile): string => `${p.agent}${p.model ? `:${p.model}` : ''}${p.effort ? ` effort=${p.effort}` : ''}`;

/** `mate dispatch`: the categories and their models, to choose from. */
export function dispatchText(env: NodeJS.ProcessEnv = process.env): string {
  const config = loadConfig(env);
  if (!config.categories) return [`No categories in ${configPath(env)}: spawn uses --agent, else the configured default agent.`, EFFORT_FALLBACK, ...rolesText(env)].join('\n');
  const categories: Categories = config.categories;
  const agents = [...new Set(CATEGORIES.flatMap((n) => categories[n].use.map((p) => p.agent)))];
  return [
    `Categories (${configPath(env)}). Pick the one that fits the task best, then the model whose note fits it best. When several fit equally, name only the category: mate picks the one with the most usage left.`,
    `Usage: ${agents.map((a) => `${a} ${describeHeadroom(headroom(usageFor(agentKind(config.agents[a]), env)))}`).join('; ')}`,
    ...CATEGORIES.flatMap((name) => [
      `  ${name}: ${categories[name].when}`,
      ...categories[name].use.map((p) => `    - ${describe(p)}${p.bestFor ? ` - best for: ${p.bestFor}` : ''}`),
    ]),
    'Then: mate spawn --category <name>, adding --agent <name> and/or --model <model> to choose one of its models yourself.',
    "The user's explicit choice for this task wins: --category, or --agent, --model and --effort.",
    ...rolesText(env),
  ].join('\n');
}

/** What the quota-aware pick knows about each agent: usage left (0-100, null unknown) and how many crew members it runs now. */
export interface AgentLoad {
  headroom: (agent: string) => number | null;
  running: (agent: string) => number;
}

/** An agent this close to its limit is passed over while another can take the work. */
const NEARLY_OUT = 10;

/**
 * Among models that fit equally (the lead named only the category), the one whose agent is furthest from its usage limit. When a
 * usage reading is missing for any of them, spread the work instead: the agent running the fewest crew members. Ties keep the
 * category's order.
 */
export function pickByUsage<T extends { agent: string }>(options: T[], load: AgentLoad): T {
  const usable = options.filter((p) => (load.headroom(p.agent) ?? 100) >= NEARLY_OUT);
  const pool = usable.length ? usable : options;
  const left = pool.map((p) => load.headroom(p.agent));
  const best = (score: (p: T, i: number) => number): T => pool.reduce((a, p, i) => (score(p, i) > score(a, pool.indexOf(a)) ? p : a), pool[0]!);
  if (left.every((h) => h !== null)) return best((_, i) => left[i] as number);
  return best((p) => -load.running(p.agent));
}

export interface DispatchInput {
  category?: string;
  agent?: string;
  model?: string;
  effort?: string;
  /** The user asked for max effort on this task. */
  approvedMax?: boolean;
}

export interface Dispatched {
  category?: CategoryName;
  agent?: string;
  model?: string;
  effort?: Effort;
}

/**
 * Resolve a spawn's flags. Once config.json has categories, every spawn names one, or names its agent when the user chose it.
 * max effort needs the user: their explicit word for this task (approvedMax), or a category that declares it.
 */
export function resolveDispatch(o: DispatchInput, config: Config, load?: AgentLoad): Dispatched {
  const d = resolveProfile(o, config, load);
  const takes = d.agent ? effortsFor(agentKind(config.agents[d.agent])) : EFFORTS;
  if (d.effort && !takes.includes(d.effort)) throw new Error(`--effort ${d.effort} is not one ${d.agent} takes: ${takes.join(', ')}`);
  return d;
}

function resolveProfile(o: DispatchInput, config: Config, load?: AgentLoad): Dispatched {
  if (o.effort !== undefined && !EFFORTS.includes(o.effort as Effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}`);
  if (o.model !== undefined && !o.model.trim()) throw new Error('--model is empty');
  const asked = { ...(o.agent ? { agent: o.agent } : {}), ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort as Effort } : {}) };
  const needsApproval = (): void => {
    if (o.effort === 'max' && !o.approvedMax) throw new Error('--effort max needs the user: pass --approved-max when they asked for it on this task (or declare it in a category).');
  };
  if (o.category === undefined) {
    if (config.categories && !o.agent) throw new Error('Name the task\'s category: --category simple|normal|hard|premium (mate dispatch lists them), or --agent when the user chose the tool themselves.');
    needsApproval();
    return asked;
  }
  if (!CATEGORIES.includes(o.category as CategoryName)) throw new Error(`Unknown category "${o.category}": ${CATEGORIES.join(', ')}`);
  if (!config.categories) throw new Error('config.json has no "categories" (see "Configuration" in the README)');
  const category = o.category as CategoryName;
  const use = config.categories[category].use;
  const matches = use.filter((p) => (!o.agent || p.agent === o.agent) && (!o.model || p.model === o.model));
  const [first, ...more] = matches;
  const pick = !o.agent && !o.model && more.length && load ? pickByUsage(matches, load) : first;
  if (!pick) {
    // A model outside the category is the user's own choice for this task: it must then say which agent runs it.
    if (o.agent && o.model) {
      needsApproval();
      return { category, ...asked };
    }
    throw new Error(`Category "${category}" has no ${[o.agent, o.model].filter(Boolean).join(' ')} model. It has: ${use.map(describe).join(' | ')}. For one outside it, pass both --agent and --model.`);
  }
  if (more.length && (o.agent || o.model)) throw new Error(`Category "${category}" has several of those: ${matches.map(describe).join(' | ')}. Name one with both --agent and --model.`);
  if (pick.effort !== 'max') needsApproval();
  return { category, agent: pick.agent, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}), ...asked };
}

/** The launch flags for Claude Code's model and effort. Other agents get none: the values are recorded on the task only. */
export const claudeProfileArgs = (t: { model?: string; effort?: string }): string[] => [...(t.model ? ['--model', t.model] : []), ...(t.effort ? ['--effort', t.effort] : [])];
