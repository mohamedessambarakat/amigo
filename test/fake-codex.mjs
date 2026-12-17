// A stand-in for Codex in a crew member's tab: records how it was started, then acts out one turn through mate's own hooks
// (the prompt hook, then the Stop hook with a STATUS line), as the real Codex does with the hooks in its profile.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const argv = process.argv.slice(2);
const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
const resume = argv[0] === 'resume' ? argv[1] : null;
const profile = at('-p');
const home = process.env.MATE_CODEX_HOME;
const record = {
  argv,
  resume,
  profile,
  cwd: at('-C'),
  profileText: profile && home && existsSync(join(home, `${profile}.config.toml`)) ? readFileSync(join(home, `${profile}.config.toml`), 'utf8') : null,
  task: process.env.MATE_TASK ?? null,
};
appendFileSync(join(process.env.MATE_HOME, `codex-runs.jsonl`), `${JSON.stringify(record)}\n`);
const session = resume ?? '0190a3c4-1111-7222-8333-944455556666';
const hook = (name, payload) => spawnSync(process.execPath, [cli, '_hook', name], { input: JSON.stringify({ session_id: session, ...payload }), encoding: 'utf8', env: process.env });
hook('prompt', {});
const stop = hook('stop', { stop_hook_active: false, last_assistant_message: `STATUS: done - fake codex ${resume ? 'resumed' : 'started'}` });
appendFileSync(join(process.env.MATE_HOME, `codex-runs.jsonl`), `${JSON.stringify({ stopOut: stop.stdout })}\n`);
