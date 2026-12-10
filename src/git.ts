import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sleepSync } from './fsx.ts';
import { projectsDir, worktreePoolDir } from './paths.ts';
import { run, runOrThrow, type RunOptions, type RunResult } from './proc.ts';

/** A path as paths are compared: real, with forward slashes, lower-cased on Windows. */
const comparable = (p: string): string => {
  let r = resolve(p);
  try {
    // native: on Windows it also expands 8.3 short names (C:\Users\RUNNER~1), which git records in full
    r = realpathSync.native(r);
  } catch {
    // a path that does not exist is compared as written
  }
  r = r.replaceAll('\\', '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

/** Do two paths name the same place (real paths, case-insensitive on Windows)? */
export const samePath = (a: string, b: string): boolean => comparable(a) === comparable(b);

/**
 * Why a project's `live` folder (the Boss's own checkout, where git runs with its hooks) cannot be amigo's own, or null: it must not
 * be inside amigo's projects folder or worktree pool, nor share the git directory of the project's clone (the clone itself, or one of
 * its worktrees), which crew members write.
 */
export function liveProblem(clone: string, live: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (insidePath(live, projectsDir(env)) || insidePath(live, env.TREEHOUSE_ROOT || worktreePoolDir(env))) return "it is inside amigo's own projects folder or worktree pool";
  const common = (dir: string): string | null => {
    const r = run('git', ['-C', dir, 'rev-parse', '--git-common-dir']);
    return r.status === 0 && r.stdout.trim() ? resolve(dir, r.stdout.trim()) : null;
  };
  const mine = common(clone);
  const theirs = common(live);
  if (mine && theirs && samePath(mine, theirs)) return "it shares the git directory of amigo's own clone of the project (it is the clone, or one of its worktrees)";
  return null;
}

/** Is `path` the folder `parent` or somewhere inside it? */
export const insidePath = (path: string, parent: string): boolean => {
  const p = comparable(path);
  const d = comparable(parent).replace(/\/$/, '');
  return p === d || p.startsWith(`${d}/`);
};

/**
 * A crew member controls its worktree, including the `.git` file in it. Pointing that file at a git dir the crew member made lets that
 * dir's config (core.fsmonitor, filter.*.clean, diff.external ...) run a program the moment amigo runs git there,
 * outside the crew member's sandbox. So before amigo runs git in a worktree, `.git` must be a regular file naming a git dir
 * that `git worktree add` made under the repo's own .git/worktrees, whose commondir leads back to the repo and which points
 * back at this worktree. Throws otherwise. A "worktree" that is the repo itself (a project without worktrees) is trusted.
 */
export function assertWorktreeIntact(repo: string, worktree: string, adminDir?: string): void {
  if (samePath(repo, worktree)) return;
  const bad = (why: string) => new Error(`worktree .git was changed; refusing to run git in it (${why}): ${worktree}`);
  const dotGit = join(worktree, '.git');
  let isFile = false;
  try {
    isFile = lstatSync(dotGit).isFile();
  } catch {
    throw bad('.git is missing');
  }
  if (!isFile) throw bad('.git is not a regular file');
  const named = /^gitdir: (.+)$/.exec(readFileSync(dotGit, 'utf8').trim());
  if (!named) throw bad('.git does not name a git dir');
  const gitdir = resolve(worktree, named[1] as string);
  const common = resolve(repo, runOrThrow('git', ['-C', repo, 'rev-parse', '--git-common-dir']).trim());
  if (!samePath(dirname(gitdir), join(common, 'worktrees'))) throw bad(`it points to ${gitdir}, not a worktree git dir of ${repo}`);
  if (adminDir && !samePath(gitdir, adminDir)) throw bad(`it points to ${gitdir}, not to the git dir recorded for this worktree`);
  const read = (name: string): string | null => {
    try {
      return readFileSync(join(gitdir, name), 'utf8').trim();
    } catch {
      return null;
    }
  };
  const commondir = read('commondir');
  if (commondir === null || !samePath(resolve(gitdir, commondir), common)) throw bad("its git dir does not belong to the task's repo");
  const back = read('gitdir');
  if (back === null || !samePath(back, dotGit)) throw bad('its git dir belongs to another worktree');
}

/** What `git lfs install --local` writes (also with --skip-smudge): the only programs a local filter.lfs.* key may name. */
const LFS_FILTER: Readonly<Record<string, readonly string[]>> = {
  'filter.lfs.process': ['git-lfs filter-process', 'git-lfs filter-process --skip'],
  'filter.lfs.clean': ['git-lfs clean -- %f'],
  'filter.lfs.smudge': ['git-lfs smudge -- %f', 'git-lfs smudge --skip -- %f'],
};

/** A remote URL or path that names a remote helper transport (`ext::sh ...`, `foo::bar`), or that git would read as an option. */
const unsafeUrl = (v: string): boolean => /^[A-Za-z0-9+.-]+::/.test(v) || v.startsWith('-');

const bool = (v: string): boolean => /^(true|false|yes|no|on|off|0|1)$/i.test(v);

/**
 * The local and worktree-scope config amigo runs git with: an allowlist, not a blocklist, because git has too many settings that
 * name a program or redirect a write (aliases for remote helpers, `credential.helper`, `core.sshCommand`, `diff.external`,
 * `filter.*`, `core.worktree`, `http.cookiefile` ...). Anything not here is refused. Built from what real clones carry: git's own
 * (`core.*`, `branch.*`, `remote.*`), what treehouse and no-mistakes write (a `remote.no-mistakes` with a local path), an LFS
 * install, `user.*`, an IDE's `branch.*.vscode-merge-base` and the tuning sections. Each rule gets the lower-cased key (subsection
 * names keep their case in git, so a URL base is matched case-insensitively) and the value, and says whether that setting is allowed.
 *   - core.hooksPath and core.fsmonitor are allowed because every git call amigo makes overrides them (see SAFE_GIT_CONFIG): husky sets the first.
 *   - Remote URLs, and `url.<base>.insteadOf`, must not name a `<x>::` helper transport; at run time only https, http, ssh and file
 *     are allowed at all.
 *   - `protocol.*.allow` may only be `never`.
 */
const ALLOWED_CONFIG: readonly ((key: string, value: string) => boolean)[] = [
  (k) => /^core\.(repositoryformatversion|filemode|logallrefupdates|symlinks|ignorecase|precomposeunicode|longpaths|autocrlf|eol|safecrlf|trustctime|checkstat|protecthfs|protectntfs|quotepath|whitespace|sparsecheckout|sparsecheckoutcone|untrackedcache|preloadindex|fscache|abbrev|compression|loosecompression|bigfilethreshold|deltabasecachelimit|packedgitlimit|packedwindowsize|commitgraph|multipackindex|fsync|fsyncmethod|excludesfile|hookspath)$/.test(k),
  (k, v) => k === 'core.bare' && /^(false|no|off|0)$/i.test(v),
  (k, v) => k === 'core.fsmonitor' && bool(v),
  (k) => /^extensions\.(worktreeconfig|objectformat|partialclone|preciousobjects|relativeworktrees)$/.test(k),
  (k, v) => /^remote\.[^.].*\.(url|pushurl)$/.test(k) && !unsafeUrl(v),
  (k) => /^remote\..+\.(fetch|push|tagopt|prune|pruneTags|mirror|skipdefaultupdate|skipfetchall|promisor|partialclonefilter)$/i.test(k),
  (k, v) => k === 'remote.pushdefault' && !unsafeUrl(v),
  (k, v) => /^branch\..+\.(remote|pushremote)$/.test(k) && !unsafeUrl(v),
  (k) => /^branch\..+\.(merge|rebase|description|mergeoptions|vscode-merge-base)$/.test(k) || /^branch\.autosetup(merge|rebase)$/.test(k),
  (k) => k === 'user.name' || k === 'user.email' || k === 'user.useconfigonly',
  (k, v) => /^filter\..+\.(clean|smudge|process)$/.test(k) && (LFS_FILTER[k] ?? []).includes(v),
  (k, v) => k === 'filter.lfs.required' && bool(v),
  (k) => k === 'lfs.repositoryformatversion' || k === 'lfs.locksverify',
  (k, v) => (k === 'lfs.url' || k === 'lfs.pushurl') && !unsafeUrl(v),
  (k, v) => /^url\..+\.(pushinsteadof|insteadof)$/.test(k) && !unsafeUrl(k.slice(4, k.lastIndexOf('.'))) && !unsafeUrl(v),
  (k, v) => (k === 'protocol.allow' || /^protocol\..+\.allow$/.test(k)) && v.toLowerCase() === 'never',
  (k) => k === 'protocol.version',
  (k, v) => /^submodule\..+\.url$/.test(k) && !unsafeUrl(v),
  (k, v) => /^submodule\..+\.update$/.test(k) && !v.startsWith('!'),
  (k) => /^submodule\..+\.(active|branch|ignore|fetchrecursesubmodules)$/.test(k) || k === 'submodule.active' || k === 'submodule.recurse',
  (k) => /^(gc|pack|repack|fetch|transfer|fsck|pull|push|rebase|status|advice|checkout|feature|worktree|rerere|apply|log|column|color|maintenance)\./.test(k) && !/^(maintenance\.repo|log\.showsignature|push\.gpgsign)$/.test(k),
  (k) => /^(index\.(version|sparse|skiphash)|init\.defaultbranch|merge\.(ff|conflictstyle|renames|autostash|stat|verbosity)|diff\.(renames|algorithm|context|ignoresubmodules|colormoved|submodule))$/.test(k),
];

/**
 * Why git must not run in the repo whose git arguments are `gitArgs`, or null when its own config (the shared <clone>/.git/config,
 * and a worktree's config.worktree) is all on the ALLOWED_CONFIG list. A crew member can write that config from any worktree, and a
 * setting that is not on the list may make git run a program, or write outside the clone, as amigo's lead, the next time amigo
 * checks out, merges, diffs or fetches there. Names the first such key.
 */
export function configProblem(gitArgs: string[], where: string): string | null {
  const r = run('git', [...gitArgs, 'config', '--list', '--show-scope', '-z']);
  if (r.error || r.status !== 0) return `could not read the git config of ${where} (${(r.error?.message || r.stderr || r.stdout).trim()}); refusing to run git there`;
  const tokens = r.stdout.split('\0');
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (tokens[i] !== 'local' && tokens[i] !== 'worktree') continue;
    const entry = tokens[i + 1] as string;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? '' : entry.slice(nl + 1);
    if (!ALLOWED_CONFIG.some((allowed) => allowed(key.toLowerCase(), value))) {
      return `refusing to run git in ${where}: its git config sets ${key}, which is not on amigo's list of settings it runs git with (a setting like it can make git run a program, or write outside the clone, as the lead; a crew member can write that config from its worktree). Inspect it in ${tokens[i] === 'worktree' ? 'config.worktree' : '.git/config'}, and if it is not wanted remove it with \`git -C "${where}" config --unset-all ${key}\`, then try again. Nothing was run.`;
    }
  }
  return null;
}

/** Throws configProblem's refusal. `gitArgs` are the leading git arguments that select the repo (-C <dir>, or --git-dir and --work-tree). */
export function assertConfigSafe(gitArgs: string[], where: string): void {
  const problem = configProblem(gitArgs, where);
  if (problem) throw new Error(problem);
}

/** configProblem for the clone itself. */
export const cloneConfigProblem = (clone: string): string | null => configProblem(['-C', clone], clone);

/**
 * The git dir `git worktree add` made for a worktree, found from the repo's own records (each <common>/worktrees/<name>/gitdir
 * names the .git of its worktree). Never reads <worktree>/.git, which the crew member controls.
 */
export function findAdminDir(repo: string, worktree: string): string {
  const common = resolve(repo, runOrThrow('git', ['-C', repo, 'rev-parse', '--git-common-dir']).trim());
  const root = join(common, 'worktrees');
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    // no worktrees at all: reported below
  }
  for (const name of names) {
    try {
      if (samePath(readFileSync(join(root, name, 'gitdir'), 'utf8').trim(), join(worktree, '.git'))) return join(root, name);
    } catch {
      // not a worktree record
    }
  }
  throw new Error(`${repo} has no git worktree record for ${worktree}`);
}

/**
 * The arguments for one git call in a crew member's worktree. The git dir is named outright (amigo's own record, else the
 * repo's), so git never reads <worktree>/.git: swapping that file between the guard and git cannot plant a config or filter.
 * A "worktree" that is the repo itself is trusted and found the usual way.
 */
export function worktreeGitArgs(repo: string, worktree: string, args: string[], adminDir?: string): string[] {
  if (samePath(repo, worktree)) return ['-C', worktree, ...args];
  return ['-C', worktree, `--git-dir=${adminDir ?? findAdminDir(repo, worktree)}`, `--work-tree=${worktree}`, ...args];
}

export interface WorktreeOptions extends RunOptions {
  /** The task's recorded git dir; found from the repo when missing (tasks made before it was recorded). */
  gitDir?: string;
}

/** Run git in a crew member's worktree, after assertWorktreeIntact (a tamper alarm) and assertConfigSafe. The one door for every git call there. */
export function worktreeRun(repo: string, worktree: string, args: string[], opts: WorktreeOptions = {}): RunResult {
  const { gitDir, ...runOpts } = opts;
  assertWorktreeIntact(repo, worktree, gitDir);
  assertConfigSafe(worktreeGitArgs(repo, worktree, [], gitDir), worktree);
  return run('git', worktreeGitArgs(repo, worktree, args, gitDir), runOpts);
}

/** Like worktreeRun, but throws when git fails and returns stdout. */
export function worktreeGit(repo: string, worktree: string, args: string[], opts: WorktreeOptions = {}): string {
  const { gitDir, ...runOpts } = opts;
  assertWorktreeIntact(repo, worktree, gitDir);
  assertConfigSafe(worktreeGitArgs(repo, worktree, [], gitDir), worktree);
  return runOrThrow('git', worktreeGitArgs(repo, worktree, args, gitDir), runOpts);
}

/**
 * File names that usually hold secrets: .env files (.env, .env.local, .env-prod, .env_local, .envrc, prod.env; not .env.example,
 * .env.sample and .env.template), private keys (.pem, .key, .p8, .ppk, id_rsa, id_ecdsa_sk ...), certificates and keystores,
 * credential files (credentials.json, *-key.json, serviceAccountKey.json, credentials, .netrc, .npmrc, .pypirc, .git-credentials),
 * *.tfvars and kubeconfig. amigo never merges or lands work that adds or changes one (see secretRefusal).
 */
export function looksSecret(path: string): boolean {
  const name = path.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  if (/^\.env([._-].*|rc)?$/.test(name)) return !/[._-](example|sample|template)$/.test(name);
  if (/\.env$/.test(name)) return true;
  return (
    /\.(pem|key|p12|pfx|keystore|jks|p8|ppk)$/.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/.test(name) ||
    /^(credentials|secrets?)\.(json|ya?ml|toml)$/.test(name) ||
    /credentials.*\.json$/.test(name) ||
    /(^serviceaccountkey|-key)\.json$/.test(name) ||
    /\.tfvars(\.json)?$/.test(name) ||
    /^(.+\.)?kubeconfig(\.ya?ml)?$/.test(name) ||
    ['credentials', '.netrc', '.npmrc', '.pypirc', '.git-credentials'].includes(name)
  );
}

/** Text a change adds to one file (the added lines of its diff, without the leading +). */
export interface AddedText {
  path: string;
  text: string;
}

/**
 * What high-confidence secrets look like inside text: key headers and the fixed formats of the common providers' tokens. A built-in,
 * deliberately short list (no scanner dependency): a match is almost never a false alarm (AWS's documented example key aside), and a miss is what looksSecret and the
 * project's own CI are for.
 */
const SECRET_PATTERNS: readonly (readonly [string, RegExp, RegExp?])[] = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ['AWS access key id', /\bAKIA[0-9A-Z]{16}\b/, /EXAMPLE$/], // AWS's documentation key (AKIAIOSFODNN7EXAMPLE) is public
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ['Slack token', /\bxox[baprs]-[0-9A-Za-z-]{10,}/],
  ['Stripe live key', /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/],
  ['Anthropic API key', /\bsk-ant-[0-9A-Za-z_-]{20,}/],
  ['OpenAI API key', /\bsk-proj-[0-9A-Za-z_-]{20,}/],
];

/** The files in `added` whose added text holds a secret, each with the first kind found. Never returns the secret itself. */
export function secretContents(added: readonly AddedText[]): { path: string; kind: string }[] {
  const found = new Map<string, string>();
  for (const { path, text } of added) {
    if (found.has(path)) continue;
    const hit = SECRET_PATTERNS.find(([, re, exempt]) => [...text.matchAll(new RegExp(re.source, 'g'))].some((m) => !exempt?.test(m[0])));
    if (hit) found.set(path, hit[0]);
  }
  return [...found].map(([path, kind]) => ({ path, kind }));
}

/**
 * The added lines of a unified diff as git prints it, per file; deletions and binary files carry none. The `+++ b/<path>` line names
 * the file only in a file's header, before its first hunk: inside a hunk every line starting with + is added text, whatever it reads like.
 */
export function addedFromDiff(diff: string): AddedText[] {
  const files = new Map<string, string[]>();
  let lines: string[] | null = null;
  let inHeader = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      lines = null;
    } else if (inHeader && line.startsWith('+++ ')) {
      const target = line.slice(4).replace(/^"(.*)"$/, '$1');
      const path = target.replace(/^b\//, '');
      if (target === '/dev/null') lines = null;
      else {
        lines = files.get(path) ?? [];
        files.set(path, lines);
      }
    } else if (line.startsWith('@@')) inHeader = false;
    else if (!inHeader && lines && line.startsWith('+')) lines.push(line.slice(1));
  }
  return [...files].map(([path, text]) => ({ path, text: text.join('\n') }));
}

/** The added lines of one file's hunks (a forge's `patch`, which has no file header). */
export function addedFromPatch(path: string, patch: string): AddedText {
  return { path, text: patch.split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n') };
}

/**
 * The refusal for work whose final files (`paths`) or any of whose commits (`history`) add or change secret-looking files, or
 * whose added lines (`added`, from every commit) hold what looks like a secret, or null when none does. Names the files and the kind
 * of secret, never the secret; a file in `unscanned` (its added lines could not be read) refuses too. Not a waivable check: --boss does not bypass it.
 */
export function secretRefusal(what: string, paths: string[], history: string[] = [], added: readonly AddedText[] = [], unscanned: readonly string[] = []): string | null {
  const now = [...new Set(paths.filter(looksSecret))];
  const past = [...new Set(history.filter(looksSecret))].filter((p) => !now.includes(p));
  const inside = secretContents(added);
  if (!now.length && !past.length && !inside.length && !unscanned.length) return null;
  const found = [
    now.length ? `it adds or changes files that may hold secrets: ${now.join(', ')}` : '',
    past.length ? `its history contains files that may hold secrets, even where a later commit deletes them: ${past.join(', ')}` : '',
    inside.length ? `lines it adds look like secrets (in its commits, even where a later commit deletes them): ${inside.map((i) => `${i.path} (${i.kind})`).join(', ')}` : '',
    unscanned.length ? `${[...new Set(unscanned)].join(', ')} could not be scanned for secrets (GitHub sent no patch for it, as for a very large file): the Boss looks at it first` : '',
  ].filter(Boolean);
  return `refusing to land ${what}: ${found.join('; ')}. Have the crew member remove them from the branch, rewriting its commits when the history holds them (and rotate the secret if it was real), then merge again. This check is not waivable, not even with --boss; the Boss can still merge by hand on GitHub. Nothing was merged.`;
}

/** The kinds of change a build's branch can be named after: the commit types. */
export const BRANCH_TYPES: readonly string[] = ['feat', 'fix', 'refactor', 'docs', 'style', 'test', 'chore', 'perf', 'build', 'ci'];

const SLUG_MAX = 40;

/**
 * A branch named after its task: <type>/<the title in a few words>, as "fix/sidebar-alignment" for "Fix sidebar alignment"
 * (a title that starts with the type word drops it). A title with no latin letters or digits gives <type>/task.
 */
export function branchName(type: string, title: string): string {
  let words = title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length > 1 && words[0] === type) words = words.slice(1);
  let slug = (words[0] ?? '').slice(0, SLUG_MAX);
  for (const w of words.slice(1)) {
    if (slug.length + 1 + w.length > SLUG_MAX) break;
    slug += `-${w}`;
  }
  return `${type}/${slug || 'task'}`;
}

/** The branch names `repo` already has: local, origin's as it is now (ls-remote), and the tracking refs from its last fetch. */
function branchNames(repo: string): Set<string> {
  const names = new Set<string>();
  // origin is asked directly because the tracking refs can be stale; if it cannot be reached, the tracking refs are all there is.
  const remote = run('git', ['-C', repo, 'ls-remote', '--heads', 'origin'], { timeoutMs: 60_000 });
  for (const line of remote.status === 0 ? remote.stdout.split(/\r?\n/) : []) {
    const ref = line.split('\t')[1];
    if (ref?.startsWith('refs/heads/')) names.add(ref.slice('refs/heads/'.length));
  }
  const local = run('git', ['-C', repo, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin']).stdout;
  for (const ref of local.split(/\r?\n/)) {
    if (ref.startsWith('refs/heads/')) names.add(ref.slice('refs/heads/'.length));
    else if (ref.startsWith('refs/remotes/origin/') && ref !== 'refs/remotes/origin/HEAD') names.add(ref.slice('refs/remotes/origin/'.length));
  }
  return names;
}

/**
 * `name`, else name-2, name-3...: the first that no branch of `repo` (local or origin's) and nothing in `taken` holds. Git
 * cannot keep a/b beside a or a/b/c, so a name also counts as taken when an existing one is a folder of it or inside it.
 */
export function freeBranch(repo: string, name: string, taken: ReadonlySet<string>): string {
  const names = new Set([...branchNames(repo), ...taken]);
  const type = name.split('/')[0] as string;
  if (names.has(type)) throw new Error(`${repo} has a branch named "${type}", so git cannot make ${name} beside it. Rename or delete that branch, or pick another --type.`);
  const used = (b: string) => [...names].some((n) => n === b || b.startsWith(`${n}/`) || n.startsWith(`${b}/`));
  for (let i = 1; i <= 100; i++) {
    const b = i === 1 ? name : `${name}-${i}`;
    if (!used(b)) return b;
  }
  throw new Error(`Branches ${name} to ${name}-100 are all taken in ${repo}; give the task a more specific title`);
}

export function isGitRepo(path: string): boolean {
  const r = run('git', ['-C', path, 'rev-parse', '--is-inside-work-tree']);
  return r.status === 0 && r.stdout.trim() === 'true';
}

/** Changed, new and deleted files (git status --porcelain), every untracked file listed. */
export function changedFiles(repo: string, cwd: string, gitDir?: string): string[] {
  return worktreeGit(repo, cwd, ['status', '--porcelain', '--untracked-files=all'], { gitDir })
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '');
}

function listWorktrees(repo: string): string[] {
  return runOrThrow('git', ['-C', repo, 'worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

/** Remove a worktree (the branch stays). Retries because a just-stopped process can still hold files on Windows. */
export function removeWorktree(repo: string, worktree: string): void {
  if (!existsSync(worktree)) {
    run('git', ['-C', repo, 'worktree', 'prune']);
    return;
  }
  try {
    assertWorktreeIntact(repo, worktree);
  } catch {
    // A tampered .git makes `git worktree remove` fail its own validation: delete the folder and let the repo forget it.
    // Nothing runs git inside the worktree (rmSync does not follow links).
    rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    run('git', ['-C', repo, 'worktree', 'prune']);
    return;
  }
  let last = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = run('git', ['-C', repo, 'worktree', 'remove', '--force', worktree]);
    if (r.status === 0) return;
    last = (r.stderr || r.stdout).trim();
    // git can drop its metadata and then fail to delete the folder: finish the delete ourselves.
    if (!listWorktrees(repo).some((p) => samePath(p, worktree))) {
      run('git', ['-C', repo, 'worktree', 'prune']);
      rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
      return;
    }
    sleepSync(400);
  }
  throw new Error(`git worktree remove failed: ${last}`);
}

/** Delete a branch only if nothing was committed on it since it was created. */
export function deleteBranchIfUnused(repo: string, branch: string, baseSha: string | null): boolean {
  if (!baseSha) return false;
  const tip = run('git', ['-C', repo, 'rev-parse', '--verify', branch]);
  if (tip.status !== 0 || tip.stdout.trim() !== baseSha) return false;
  return run('git', ['-C', repo, 'branch', '-D', branch]).status === 0;
}

/** The full sha a branch points at, or null when it does not exist. */
export function branchSha(repo: string, branch: string): string | null {
  const r = run('git', ['-C', repo, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

export function deleteBranch(repo: string, branch: string): void {
  runOrThrow('git', ['-C', repo, 'branch', '-D', branch]);
}
