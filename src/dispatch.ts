import { loadConfig, type Config } from './config.ts';
import { configPath } from './paths.ts';
import { CATEGORIES, EFFORTS, type Categories, type CategoryName, type Effort, type Profile } from './settings.ts';

/**
 * Which agent, model and effort a crew member gets, from config.json's `categories` (settings.ts). amigo judges the category
 * and chooses between its models by their bestFor notes; code turns `spawn --category` into the concrete launch, read from the
 * file at that moment, so an edit counts from the next spawn.
 *
 * Precedence: the Boss's explicit choice for the task (--agent, --model, --effort), then the category, then the default agent.
 */

export const EFFORT_FALLBACK =
  'Effort, when neither the Boss nor the category names one: low for well-understood work with an explicit bounded path, xhigh for ambiguous investigation or design, the levels between as complexity, uncertainty, blast radius or open-ended reasoning rise. Never max unless the Boss asked for it.';

const describe = (p: Profile): string => `${p.agent}${p.model ? `:${p.model}` : ''}${p.effort ? ` effort=${p.effort}` : ''}`;

/** `amigo dispatch`: the categories and their models, to choose from. */
export function dispatchText(env: NodeJS.ProcessEnv = process.env): string {
  const config = loadConfig(env);
  if (!config.categories) return `No categories in ${configPath(env)}: spawn uses --agent, else the configured default agent.\n${EFFORT_FALLBACK}`;
  const categories: Categories = config.categories;
  return [
    `Categories (${configPath(env)}). Pick the one that fits the task best, then the model whose note fits it best (the first when unsure).`,
    ...CATEGORIES.flatMap((name) => [
      `  ${name}: ${categories[name].when}`,
      ...categories[name].use.map((p) => `    - ${describe(p)}${p.bestFor ? ` - best for: ${p.bestFor}` : ''}`),
    ]),
    'Then: amigo spawn --category <name> (its first model), adding --agent <name> or --model <model> for another one of its models.',
    "The Boss's explicit choice for this task wins: --category, or --agent, --model and --effort.",
  ].join('\n');
}

export interface DispatchInput {
  category?: string;
  agent?: string;
  model?: string;
  effort?: string;
  /** The Boss asked for max effort on this task. */
  bossMax?: boolean;
}

export interface Dispatched {
  category?: CategoryName;
  agent?: string;
  model?: string;
  effort?: Effort;
}

/**
 * Resolve a spawn's flags. Once config.json has categories, every spawn names one, or names its agent when the Boss chose it.
 * max effort needs the Boss: his explicit word for this task (bossMax), or a category that declares it.
 */
export function resolveDispatch(o: DispatchInput, config: Config): Dispatched {
  if (o.effort !== undefined && !EFFORTS.includes(o.effort as Effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}`);
  if (o.model !== undefined && !o.model.trim()) throw new Error('--model is empty');
  const asked = { ...(o.agent ? { agent: o.agent } : {}), ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort as Effort } : {}) };
  const needsBoss = (): void => {
    if (o.effort === 'max' && !o.bossMax) throw new Error('--effort max needs the Boss: pass --boss-max when he asked for it on this task (or declare it in a category).');
  };
  if (o.category === undefined) {
    if (config.categories && !o.agent) throw new Error('Name the task\'s category: --category simple|normal|hard|premium (amigo dispatch lists them), or --agent when the Boss chose the tool himself.');
    needsBoss();
    return asked;
  }
  if (!CATEGORIES.includes(o.category as CategoryName)) throw new Error(`Unknown category "${o.category}": ${CATEGORIES.join(', ')}`);
  if (!config.categories) throw new Error('config.json has no "categories" (see "Configuration" in the README)');
  const category = o.category as CategoryName;
  const use = config.categories[category].use;
  const matches = use.filter((p) => (!o.agent || p.agent === o.agent) && (!o.model || p.model === o.model));
  const [pick, ...more] = matches;
  if (!pick) {
    // A model outside the category is the Boss's own choice for this task: it must then say which agent runs it.
    if (o.agent && o.model) {
      needsBoss();
      return { category, ...asked };
    }
    throw new Error(`Category "${category}" has no ${[o.agent, o.model].filter(Boolean).join(' ')} model. It has: ${use.map(describe).join(' | ')}. For one outside it, pass both --agent and --model.`);
  }
  if (more.length && (o.agent || o.model)) throw new Error(`Category "${category}" has several of those: ${matches.map(describe).join(' | ')}. Name one with both --agent and --model.`);
  if (pick.effort !== 'max') needsBoss();
  return { category, agent: pick.agent, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}), ...asked };
}

/** The launch flags for Claude Code's model and effort. Other agents get none: the values are recorded on the task only. */
export const claudeProfileArgs = (t: { model?: string; effort?: string }): string[] => [...(t.model ? ['--model', t.model] : []), ...(t.effort ? ['--effort', t.effort] : [])];
