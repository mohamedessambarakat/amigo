// A stand-in for no-mistakes' daemon commands, used by the tests. Its daemon is the word in FAKE_NM_STATE:
//   up        `daemon status` says running
//   down      `daemon status` says not running
//   refused   `daemon status` fails with a refused socket, as v1.84 does when the daemon died without cleaning up
//   stale     `daemon status` fails naming a pid that is no longer running, as v1.84 does after a kill or a reboot
//   hang      `daemon status` never answers (a timeout is not evidence the daemon is down)
//   garbled   `daemon status` prints something it does not recognise
// `axi status` answers from FAKE_NM_RUN, "<branch>|<pr url>": one pipeline run of that branch, with the tip of that branch in FAKE_GH_ORIGIN
// as its head_sha (the pipeline's current head for the run). FAKE_NM_RUN_MODE=table lists it as a runs table, with the detail only under --run, as
// no-mistakes does from a worktree that is on no branch. FAKE_NM_RUN_ID overrides the run id. FAKE_NM_NESTED=1 gives the run another head_sha and puts the real one in a nested block under it
// (a branch_sync with its own id, branch and head_sha), which is not the run's. Without FAKE_NM_RUN it fails.
// The run is a real passed one, with the steps table no-mistakes prints: every step completed. FAKE_NM_REVIEW=<status> sets the review step's status (skipped, failed, running),
// FAKE_NM_STEP_<NAME>=<status> any other step's (FAKE_NM_STEP_PUSH=running; `none` leaves its row out), FAKE_NM_RUN_STATUS the run's status (default completed; `none` leaves the line out), FAKE_NM_OUTCOME the closing `outcome:` line
// (default passed; `none` leaves it out), FAKE_NM_HEAD another head_sha, and FAKE_NM_STEPS=none leaves the steps table out (output in a shape amigo cannot read).
// FAKE_NM_NEWER=1 adds a newer run (id 01FAKENEWER) of the same branch at the same head_sha that failed and has no PR; FAKE_NM_ID_MISMATCH=1 makes `--run <id>` answer with another run's block first.
// `daemon start` turns the state to up, after FAKE_NM_START_DELAY_MS (FAKE_NM_START_FAILS: it fails instead). Every call is logged
// to FAKE_NM_LOG with NM_HOME and the names of any amigo or Claude Code variables it was given.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const stateFile = process.env.FAKE_NM_STATE;
if (process.env.FAKE_NM_LOG) appendFileSync(process.env.FAKE_NM_LOG, `${JSON.stringify({ args, nmHome: process.env.NM_HOME ?? null, leaked: Object.keys(process.env).filter((k) => /^(AMIGO_|CLAUDE)/i.test(k)) })}\n`);
const state = () => readFileSync(stateFile, 'utf8').trim();

if (args[0] === 'axi' && args[1] === 'status') {
  if (!process.env.FAKE_NM_RUN) {
    console.error("error: repo not initialized (run 'no-mistakes init' first)");
    process.exit(1);
  }
  const [branch, pr] = process.env.FAKE_NM_RUN.split('|');
  let sha = '0'.repeat(40); // a branch the origin does not have
  try {
    sha = execFileSync('git', ['--git-dir', process.env.FAKE_GH_ORIGIN, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  } catch {
    // keep the placeholder
  }
  const id = process.env.FAKE_NM_RUN_ID ?? '01FAKERUN';
  const own = process.env.FAKE_NM_HEAD ?? (process.env.FAKE_NM_NESTED ? 'f'.repeat(40) : sha);
  const stepNames = ['intent', 'rebase', 'review', 'test', 'document', 'lint', 'push', 'pr', 'ci'];
  const stepStatus = (n) => (n === 'review' ? process.env.FAKE_NM_REVIEW : process.env[`FAKE_NM_STEP_${n.toUpperCase()}`]) ?? 'completed';
  /** One run as the detail block prints it. */
  const detailOf = (r) => {
    const nested = r.nested ? `\n  branch_sync:\n    id: "${r.id}"\n    branch: ${branch}\n    head_sha: ${sha}` : '';
    const listed = stepNames.filter((n) => stepStatus(n) !== 'none');
    const steps = r.steps ? `\n  steps[${listed.length}]{step,status,findings,duration_ms}:\n${listed.map((n) => `    ${n},${r.failed ? 'failed' : stepStatus(n)},0,1000`).join('\n')}` : '';
    return `  id: "${r.id}"\n  branch: ${branch}\n${r.status === 'none' ? '' : `  status: ${r.status}\n`}  head: ${r.head.slice(0, 8)}\n  head_sha: ${r.head}\n  verification_plan: none\n  pr: "${r.pr}"\n  findings: none${steps}${nested}${r.outcome === 'none' ? '' : `\noutcome: ${r.outcome}`}`;
  };
  const mine = { id, pr, head: own, status: process.env.FAKE_NM_RUN_STATUS ?? 'completed', outcome: process.env.FAKE_NM_OUTCOME ?? 'passed', steps: process.env.FAKE_NM_STEPS !== 'none', nested: Boolean(process.env.FAKE_NM_NESTED) };
  const newer = process.env.FAKE_NM_NEWER ? { id: '01FAKENEWER', pr: '', head: own, status: 'failed', outcome: 'failed', steps: true, failed: true } : null;
  const runs = newer ? [newer, mine] : [mine];
  const want = args.includes('--run') ? args[args.indexOf('--run') + 1] : null;
  if (process.env.FAKE_NM_RUN_MODE !== 'table') {
    console.log(`current_branch: ${branch}\nrun:\n${detailOf(runs[0])}`);
  } else if (want) {
    const r = runs.find((x) => x.id === want) ?? mine;
    const decoy = process.env.FAKE_NM_ID_MISMATCH ? `other_branch_run:\n${detailOf({ id: '01DECOY', pr: '', head: 'd'.repeat(40), status: 'failed', outcome: 'failed', steps: true, failed: true })}\n` : '';
    console.log(`current_branch: other\n${decoy}other_branch_run:\n${detailOf(r)}`);
  } else {
    console.log(`current_branch: other\nruns_on_current_branch: 0\ncount: ${runs.length} of ${runs.length} total\nruns[${runs.length}]{id,branch,status,head,pr}:\n${runs.map((r) => `  "${r.id}",${branch},${r.status},${r.head.slice(0, 8)},"${r.pr}"`).join('\n')}`);
  }
} else if (args[0] === 'daemon' && args[1] === 'status') {
  const s = state();
  if (s === 'hang') setTimeout(() => process.exit(0), 30_000);
  else if (s === 'up') console.log('  ● daemon running (pid 4242)');
  else if (s === 'down') console.log('  ○ daemon not running');
  else if (s === 'refused') {
    console.error('connect to daemon socket: dial ipc: dial tcp 127.0.0.1:1: connectex: No connection could be made because the target machine actively refused it.');
    process.exit(1);
  } else if (s === 'stale') {
    console.error('connect to daemon socket: dial ipc: daemon process 23016 is no longer running');
    process.exit(1);
  } else console.log('something else entirely');
} else if (args[0] === 'daemon' && args[1] === 'start') {
  if (process.env.FAKE_NM_START_FAILS) {
    console.error('managed startup failed');
    process.exit(1);
  }
  const done = () => {
    writeFileSync(stateFile, 'up');
    console.log('daemon started');
  };
  const delay = Number(process.env.FAKE_NM_START_DELAY_MS || 0);
  if (delay > 0) setTimeout(done, delay);
  else done();
} else {
  console.error(`fake no-mistakes: unexpected call ${args.join(' ')}`);
  process.exit(2);
}
