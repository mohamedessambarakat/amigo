import { addedFromPatch, type AddedText } from './git.ts';
import { runGh } from './github.ts';
import { run, safeGitEnv } from './proc.ts';
import type { Task } from './tasks.ts';

/**
 * GitHub pull requests: the live reads `mate merge` and the after-PR watch rely on (GitHub
 * only). Every condition is read live, never taken from recorded metadata.
 */
export interface PrRef {
  url: string;
  owner: string;
  repo: string;
  number: number;
}

/** Parse a canonical GitHub PR URL. Throws on anything else. */
export function parsePrUrl(url: string): PrRef {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)$/.exec(url.trim());
  if (!m) throw new Error(`Not a canonical GitHub pull request URL: ${url}`);
  return { url: url.trim(), owner: m[1] as string, repo: m[2] as string, number: Number(m[3]) };
}

/** One entry of gh's statusCheckRollup: a check run or a commit status. */
export interface RollupEntry {
  __typename?: string;
  name?: string;
  status?: string;
  conclusion?: string;
  startedAt?: string;
  context?: string;
  state?: string;
}

export interface PrView {
  state: string;
  isDraft: boolean | null;
  mergeable: string;
  mergeStateStatus: string;
  headRefOid: string;
  /** The PR's head branch (the one the crew member pushed). */
  headRefName: string;
  baseRefName: string;
  /** The base branch's commit; empty when gh did not give one (then a merge refuses). */
  baseRefOid: string;
  statusCheckRollup: RollupEntry[];
  mergeCommit?: { oid?: string } | null;
}

const VIEW_FIELDS = 'state,isDraft,mergeable,mergeStateStatus,headRefOid,headRefName,baseRefName,baseRefOid,statusCheckRollup,mergeCommit';

function gh(args: string[], cwd: string, env: NodeJS.ProcessEnv): { ok: boolean; out: string; err: string } {
  // gh may run git in cwd (the clone): it gets mate's safe git config like every other program that does.
  const r = runGh(args, cwd, safeGitEnv(env));
  if (r.error) return { ok: false, out: '', err: `gh failed to start: ${r.error.message}` };
  return { ok: r.status === 0, out: r.stdout, err: (r.stderr || r.stdout).trim() };
}

/** The live state of a PR. Throws when it cannot be read: a merge never proceeds on a guess. */
export function viewPr(url: string, cwd: string, env: NodeJS.ProcessEnv): PrView {
  const r = gh(['pr', 'view', url, '--json', VIEW_FIELDS], cwd, env);
  if (!r.ok) throw new Error(`could not read the GitHub pull request state of ${url}: ${r.err}`);
  let j: Partial<PrView>;
  try {
    j = JSON.parse(r.out) as Partial<PrView>;
  } catch {
    throw new Error(`could not read the GitHub pull request state of ${url}: gh printed no JSON`);
  }
  if (typeof j.state !== 'string' || typeof j.headRefOid !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(j.headRefOid) || typeof j.headRefName !== 'string' || !j.headRefName || typeof j.baseRefName !== 'string' || !j.baseRefName || !Array.isArray(j.statusCheckRollup)) {
    throw new Error(`could not read the GitHub pull request state of ${url}: unexpected answer`);
  }
  return {
    state: j.state,
    isDraft: typeof j.isDraft === 'boolean' ? j.isDraft : null,
    mergeable: String(j.mergeable ?? ''),
    mergeStateStatus: String(j.mergeStateStatus ?? ''),
    headRefOid: j.headRefOid,
    headRefName: j.headRefName,
    baseRefName: j.baseRefName,
    baseRefOid: typeof j.baseRefOid === 'string' ? j.baseRefOid : '',
    statusCheckRollup: j.statusCheckRollup,
    mergeCommit: j.mergeCommit ?? null,
  };
}

/** The GitHub repository a clone's origin names (as configured, not as a rewrite rule resolves it); null when origin is missing or not on github.com. */
export function originRepo(clone: string): { owner: string; repo: string } | null {
  const r = run('git', ['-C', clone, 'config', '--get', 'remote.origin.url']);
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|git:\/\/|git@)github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(r.status === 0 ? r.stdout.trim() : '');
  return m ? { owner: m[1] as string, repo: m[2] as string } : null;
}

/**
 * Why a PR is not this task's, or null when it is: it must belong to the repository the project's clone has as origin, and, when
 * its head branch is known, be the task's own branch. A done line or `--pr` is the crew member's or caller's word, not proof.
 */
export function prBindingProblem(t: Pick<Task, 'project' | 'repo' | 'branch'>, ref: PrRef, headRefName?: string): string | null {
  const origin = t.repo ? originRepo(t.repo) : null;
  if (!origin) return `cannot tell which GitHub repository ${t.project} is (its clone's origin is not a github.com repository), so ${ref.url} cannot be tied to it`;
  if (ref.owner.toLowerCase() !== origin.owner.toLowerCase() || ref.repo.toLowerCase() !== origin.repo.toLowerCase()) {
    return `${ref.url} is a pull request of ${ref.owner}/${ref.repo}, not of ${t.project}'s repository ${origin.owner}/${origin.repo}`;
  }
  if (headRefName !== undefined && headRefName !== t.branch) return `${ref.url}'s head branch is ${headRefName}, not this task's branch ${t.branch}`;
  return null;
}

const isRun = (e: RollupEntry): boolean => e.__typename === 'CheckRun';
const runOk = (e: RollupEntry): boolean => e.status === 'COMPLETED' && ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(String(e.conclusion));
const settledAt = (e: RollupEntry): string | null => (typeof e.startedAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(e.startedAt) ? e.startedAt : null);
export const checkName = (e: RollupEntry): string => (isRun(e) ? e.name : e.context) || '(unnamed check)';

/**
 * The checks that are not green. A commit status counts by its state. Check runs of one name
 * are judged by their current run: a red run is superseded only by a newer green run of the same name. With settledOnly, checks
 * still running are left out (what has actually failed, rather than what is not green yet).
 */
export function checksNotGreen(rollup: RollupEntry[], settledOnly = false): string[] {
  const bad = new Set<string>();
  const entries = rollup.filter((e) => !settledOnly || (isRun(e) ? e.status === 'COMPLETED' : e.state !== 'PENDING' && e.state !== 'EXPECTED'));
  for (const e of entries) if (!isRun(e) && e.state !== 'SUCCESS') bad.add(checkName(e));
  const groups = new Map<string, RollupEntry[]>();
  entries.filter(isRun).forEach((e, i) => {
    const key = e.name ? `n:${e.name}` : `i:${i}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  });
  for (const runs of groups.values()) {
    const reds = runs.filter((e) => !runOk(e));
    if (!reds.length) continue;
    const greens = runs.filter(runOk).map(settledAt).filter((s): s is string => s !== null);
    const newestGreen = greens.sort().at(-1) ?? null;
    const redTimes = reds.map(settledAt);
    if (newestGreen === null || reds.some((e) => e.status !== 'COMPLETED') || redTimes.some((s) => s === null) || (redTimes as string[]).sort().at(-1)! >= newestGreen) bad.add(checkName(runs[0] as RollupEntry));
  }
  return [...bad];
}

export function pendingChecks(rollup: RollupEntry[]): string[] {
  return rollup.filter((e) => (isRun(e) ? e.status !== 'COMPLETED' : e.state === 'PENDING' || e.state === 'EXPECTED')).map(checkName);
}

/**
 * GitHub's own words (its plan-gated 403) when branch rules are a paid feature on this plan: then there are none to read, which
 * is not an error. Any other failure (auth, rate limit, network, a 404, an unrelated 403) stays unreadable.
 */
const RULES_UNAVAILABLE = /Upgrade to GitHub Pro or make this repository public/;

/** A required check: its name, and the GitHub app that must produce it when the rule binds one (null: any producer). */
export interface Requirement {
  context: string;
  appId: number | null;
}

export interface RequiredChecks {
  names: string[];
  errors: string[];
  /** Requirements bound to a producing app: a same-named check run from another app does not satisfy them. */
  bound?: Requirement[];
  /** The check runs at the head with their producing app, read only when a requirement is bound. */
  producers?: { name: string; appId: number }[];
}

/** An app id as GitHub gives it: -1 and null both mean any producer. */
const appIdOf = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);

/**
 * The checks the base branch requires (classic branch protection and active rulesets), by name, keeping each one's producer
 * app binding. A source that cannot be read is an error, so a required check that never reported cannot be ruled out.
 */
export function requiredChecks(ref: PrRef, base: string, cwd: string, env: NodeJS.ProcessEnv): RequiredChecks {
  const all: Requirement[] = [];
  const names = { add: (context: string, appId: unknown = null) => all.push({ context, appId: appIdOf(appId) }) };
  const errors: string[] = [];
  const branch = encodeURIComponent(base);
  const b = gh(['api', `repos/${ref.owner}/${ref.repo}/branches/${branch}`], cwd, env);
  try {
    if (!b.ok) throw new Error(b.err);
    const j = JSON.parse(b.out) as { protected?: boolean; protection?: { required_status_checks?: { checks?: { context?: string; app_id?: number | null }[]; contexts?: string[] } } };
    if (typeof j.protected !== 'boolean') throw new Error('unreadable');
    if (j.protected) {
      const rsc = j.protection?.required_status_checks;
      if (!rsc || typeof rsc !== 'object') throw new Error('unreadable');
      for (const c of rsc.checks ?? []) if (c.context) names.add(c.context, c.app_id);
      for (const c of rsc.contexts ?? []) if (c) names.add(c);
    }
  } catch {
    errors.push(`the branch protection summary for base branch ${base} could not be read`);
  }
  const rules = gh(['api', '--paginate', `repos/${ref.owner}/${ref.repo}/rules/branches/${branch}`], cwd, env);
  if (!rules.ok) {
    if (!RULES_UNAVAILABLE.test(rules.err)) errors.push(`the branch rules for base branch ${base} could not be read`);
  } else {
    try {
      const list = JSON.parse(rules.out || '[]') as { type?: string; parameters?: { required_status_checks?: { context?: string; integration_id?: number | null }[] } }[];
      if (!Array.isArray(list)) throw new Error('unreadable');
      for (const rule of list) {
        if (rule.type !== 'required_status_checks') continue;
        for (const c of rule.parameters?.required_status_checks ?? []) if (c.context) names.add(c.context, c.integration_id);
      }
    } catch {
      errors.push(`the branch rules for base branch ${base} could not be read`);
    }
  }
  // A name bound to an app anywhere is judged by its bound producers only (an unbound duplicate adds nothing).
  const bound = all.filter((r, i) => r.appId !== null && all.findIndex((x) => x.context === r.context && x.appId === r.appId) === i);
  return { names: [...new Set(all.map((r) => r.context))], errors, bound };
}

/**
 * The check runs at `head` with their producing app, needed only when a requirement is bound to an app. A read that fails is
 * an error: a bound requirement cannot then be proven satisfied.
 */
export function readProducers(ref: PrRef, head: string, required: RequiredChecks, cwd: string, env: NodeJS.ProcessEnv): RequiredChecks {
  if (!required.bound?.length) return required;
  const unreadable = { ...required, producers: [], errors: [...required.errors, `the check runs at head ${head} (their producing apps) could not be read`] };
  const r = gh(['api', '--paginate', `repos/${ref.owner}/${ref.repo}/commits/${head}/check-runs`, '--jq', '.check_runs[] | {name, app: .app.id, head_sha}'], cwd, env);
  if (!r.ok) return unreadable;
  const producers: { name: string; appId: number }[] = [];
  for (const line of r.out.split(/\r?\n/).filter((l) => l.trim())) {
    try {
      const c = JSON.parse(line) as { name?: unknown; app?: unknown; head_sha?: unknown };
      if (typeof c.name !== 'string' || typeof c.app !== 'number' || c.head_sha !== head) return unreadable;
      producers.push({ name: c.name, appId: c.app });
    } catch {
      return unreadable;
    }
  }
  return { ...required, producers };
}

export interface MergeChecks {
  /** Every failing condition, not just the first. */
  refusals: string[];
  /** mergeable=UNKNOWN is the only failing condition: GitHub is still computing it, so read again. */
  unknownOnly: boolean;
  head: string;
  red: string[];
  pending: string[];
  unreported: string[];
}

/**
 * The pre-merge conditions: open, not a draft, mergeable, no conflicts, at least one check reported (unless the project has no
 * CI: an empty list proves nothing is green), every unwaived check green at the current head, every unwaived required check reported, and the head the caller pinned (if any).
 */
export function verifyMergeable(view: PrView, required: RequiredChecks, opts: { allowRed?: string; allowMissing?: string; expectedHead?: string; noCi?: boolean } = {}): MergeChecks {
  const refusals: string[] = [];
  if (view.state.toUpperCase() !== 'OPEN') refusals.push(`state is "${view.state || 'unreadable'}", not open`);
  if (view.isDraft !== false) refusals.push('the pull request is a draft');
  if (view.mergeStateStatus === 'DIRTY') refusals.push('mergeStateStatus is DIRTY (conflicts)');
  if (!view.statusCheckRollup.length && !opts.noCi) {
    refusals.push(`no checks have reported at head ${view.headRefOid} (CI may not have started yet; a project with no CI is registered with mate add <source> --no-ci)`);
  }
  const red = checksNotGreen(view.statusCheckRollup).filter((n) => n !== opts.allowRed);
  for (const n of red) refusals.push(`check '${n}' is not green`);
  for (const e of required.errors) refusals.push(`${e}, so a required check that has not reported cannot be ruled out`);
  const reported = (n: string): boolean => {
    const apps = (required.bound ?? []).filter((r) => r.context === n).map((r) => r.appId);
    if (!apps.length) return view.statusCheckRollup.some((e) => checkName(e) === n);
    // A bound requirement: a commit status of that name, or a check run of that name from one of the bound apps.
    return view.statusCheckRollup.some((e) =>
      isRun(e) ? e.name === n && (required.producers ?? []).some((p) => p.name === n && apps.includes(p.appId)) : e.context === n,
    );
  };
  const unreported = required.names.filter((n) => !reported(n) && n !== opts.allowMissing);
  for (const n of unreported) refusals.push(`required check '${n}' has not reported at head ${view.headRefOid}`);
  if (opts.expectedHead && opts.expectedHead !== view.headRefOid) refusals.push(`the head is ${view.headRefOid}, not the expected ${opts.expectedHead}`);
  const unknownOnly = !refusals.length && view.mergeable === 'UNKNOWN';
  if (view.mergeable !== 'MERGEABLE') refusals.push(`mergeable is "${view.mergeable || 'unreadable'}", not MERGEABLE`);
  return { refusals, unknownOnly, head: view.headRefOid, red, pending: pendingChecks(view.statusCheckRollup), unreported };
}

/**
 * GitHub's caps: a compare lists at most 300 files and 250 commits, and a commit at most 3000 files. A list at its cap may be
 * cut short, so it is not a complete read.
 */
const COMPARE_FILES_CAP = 300;
const COMPARE_COMMITS_CAP = 250;
const COMMIT_FILES_CAP = 3000;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The added or changed paths of a file list (removed files left out; a rename counts by its new path). */
function addedOrChanged(files: unknown, fail: (why: string) => Error): string[] {
  if (!Array.isArray(files)) throw fail('unexpected answer');
  const list = files as { filename?: unknown; status?: unknown }[];
  if (list.some((f) => !f || typeof f.filename !== 'string' || !f.filename || typeof f.status !== 'string')) throw fail('unexpected answer');
  return list.filter((f) => f.status !== 'removed').map((f) => f.filename as string);
}

/** Every path a file list touches: added, changed, removed, and both names of a rename (the risky-change check needs them all). */
function touchedPaths(files: unknown[]): string[] {
  return (files as { filename: string; previous_filename?: unknown }[]).flatMap((f) => [f.filename, ...(typeof f.previous_filename === 'string' ? [f.previous_filename] : [])]);
}

/** The added lines of the files of a list that carry a patch (GitHub leaves it out for binary and very large files; removed files add nothing). */
function addedText(files: unknown[]): AddedText[] {
  return (files as { filename: string; status: string; patch?: unknown }[]).filter((f) => f.status !== 'removed' && typeof f.patch === 'string').map((f) => addedFromPatch(f.filename, f.patch as string));
}

/** File types that are not text: GitHub sends no patch for them, and there is no line to read. */
const BINARY_NAME = /\.(png|jpe?g|gif|ico|webp|bmp|pdf|zip|gz|tgz|bz2|xz|7z|jar|war|woff2?|ttf|otf|eot|mp[34]|mov|wav|ogg|wasm|exe|dll|so|dylib|bin|class|o|a)$/i;

/** A changed file whose added lines GitHub did not send (in the final diff, or in the commit `sha`). */
export interface Unscanned {
  file: string;
  sha?: string;
}

/** The added or changed files of a list whose patch GitHub left out although they changed lines (a very large file), known binary types aside: the clone reads those itself (see localAdded). */
function unscannedFiles(files: unknown[], sha?: string): Unscanned[] {
  return (files as { filename: string; status: string; patch?: unknown; changes?: unknown }[])
    .filter((f) => f.status !== 'removed' && typeof f.patch !== 'string' && typeof f.changes === 'number' && f.changes > 0 && !BINARY_NAME.test(f.filename))
    .map((f) => ({ file: f.filename, ...(sha ? { sha } : {}) }));
}

/** One gh read printing a single JSON value. */
function ghJson(args: string[], fail: (why: string) => Error, cwd: string, env: NodeJS.ProcessEnv): unknown {
  const r = gh(args, cwd, env);
  if (!r.ok) throw fail(r.err || 'gh failed');
  try {
    return JSON.parse(r.out) as unknown;
  } catch {
    throw fail('unexpected answer');
  }
}

/**
 * What a merge of a PR would land, read live and pinned to commits (never to the PR's current base, which can be retargeted,
 * nor to a file list that may lag a fresh push): `files`, the paths the PR adds or changes from `base` to `head` overall, and
 * `history`, the paths any of its commits adds or changes, a file a later commit deletes again included, and `added`, the lines
 * every non-merge commit adds (from GitHub's patches), `unscanned`, the changed files it sent no patch for, and `merges`, the merge
 * commits, whose conflict resolutions only the clone can show (see localAdded). Throws when any list
 * cannot be read in full: a merge never proceeds on a guess.
 */
export function prLandedFiles(ref: PrRef, base: string, head: string, cwd: string, env: NodeJS.ProcessEnv): { files: string[]; touched: string[]; history: string[]; added: AddedText[]; unscanned: Unscanned[]; merges: string[] } {
  const fail = (why: string) => new Error(`could not read the files and commits of ${ref.url} (${base.slice(0, 12)}...${head.slice(0, 12)}): ${why}`);
  if (!SHA.test(base) || !SHA.test(head)) throw fail('its base or head commit is unknown');
  const cmp = ghJson(['api', `repos/${ref.owner}/${ref.repo}/compare/${base}...${head}`, '--jq', '{total: .total_commits, commits: [.commits[]?.sha], merges: [.commits[]? | select((.parents | length) > 1) | .sha], files: .files}'], fail, cwd, env) as { total?: unknown; commits?: unknown; merges?: unknown; files?: unknown };
  if (!cmp || typeof cmp.total !== 'number' || !Array.isArray(cmp.commits) || cmp.commits.some((s) => typeof s !== 'string' || !SHA.test(s))) throw fail('unexpected answer');
  const shas = cmp.commits as string[];
  if (cmp.total >= COMPARE_COMMITS_CAP || shas.length !== cmp.total) throw fail(`GitHub lists at most ${COMPARE_COMMITS_CAP} commits, so the list may be incomplete`);
  if (!shas.includes(head)) throw fail(`the head ${head} is not among the listed commits`);
  const files = addedOrChanged(cmp.files, fail);
  if ((cmp.files as unknown[]).length >= COMPARE_FILES_CAP) throw fail(`GitHub lists at most ${COMPARE_FILES_CAP} files, so the list may be incomplete`);
  // The compare is the branch's own net change (its merge base to head). A merge commit's own diff is against main's side, so its
  // patch is left out of the scan: it shows main's changes as the branch's.
  const merges = new Set(Array.isArray(cmp.merges) ? (cmp.merges as unknown[]).filter((m): m is string => typeof m === 'string') : []);
  const added: AddedText[] = [...addedText(cmp.files as unknown[])];
  const unscanned: Unscanned[] = [...unscannedFiles(cmp.files as unknown[])];
  const history = shas.flatMap((sha) => {
    const r = gh(['api', '--paginate', `repos/${ref.owner}/${ref.repo}/commits/${sha}?per_page=100`, '--jq', '.files[] | {filename, status, patch, changes}'], cwd, env);
    if (!r.ok) throw fail(r.err || 'gh failed');
    const lines = r.out.split(/\r?\n/).filter((l) => l.trim());
    let list: unknown[];
    try {
      list = lines.map((l) => JSON.parse(l) as unknown);
    } catch {
      throw fail('unexpected answer');
    }
    if (list.length >= COMMIT_FILES_CAP) throw fail(`GitHub lists at most ${COMMIT_FILES_CAP} files of a commit, so the list may be incomplete`);
    const names = addedOrChanged(list, fail);
    if (!merges.has(sha)) {
      added.push(...addedText(list));
      unscanned.push(...unscannedFiles(list, sha));
    }
    return names;
  });
  return { files, touched: touchedPaths(cmp.files as unknown[]), history, added, unscanned, merges: [...merges] };
}

/** Merge with the verified head pinned: a push that lands between the read and the merge fails the merge. */
export function mergePinned(url: string, head: string, method: 'squash' | 'merge' | 'rebase', cwd: string, env: NodeJS.ProcessEnv): { ok: boolean; said: string } {
  const r = gh(['pr', 'merge', url, `--${method}`, '--match-head-commit', head], cwd, env);
  return { ok: r.ok, said: r.err || r.out.trim() };
}

/** One line on CI and merge state, for the after-PR watch. */
export function describePr(view: PrView): string {
  const red = checksNotGreen(view.statusCheckRollup, true);
  const pending = pendingChecks(view.statusCheckRollup);
  const ci = red.length ? `CI red (${red.join(', ')})` : pending.length ? `CI running (${pending.join(', ')})` : view.statusCheckRollup.length ? 'CI green' : 'no checks reported';
  return `${view.state.toLowerCase()}${view.isDraft ? ', draft' : ''}, ${ci}, mergeable ${view.mergeable || 'unknown'}, head ${view.headRefOid.slice(0, 12)}`;
}
