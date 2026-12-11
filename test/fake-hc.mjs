// A stand-in for hc in the remote crew member tests. `exec --on fake-mac [--json] [--timeout N] [-i] -- argv...` runs argv here, as the
// machine would: with HOME and AMIGO_HOME in a second temporary "Mac home" (FAKE_HC_MAC_HOME), its own environment (FAKE_HC_ENV, JSON)
// and none of the PC's AMIGO_* variables. Every exec is logged to FAKE_HC_LOG. FAKE_HC_DOWN names a file: while it exists the machine does not answer.
// FAKE_HC_SAT_SHA is the commit the satellite's amigo "runs" (AMIGO_CODE_SHA there); `git -C <its code folder> fetch|cat-file|checkout` is simulated:
// checkout moves that commit (kept in <mac home>/code-sha), and FAKE_HC_NO_SHA makes cat-file answer that the commit is not on origin.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
const machine = process.env.FAKE_HC_MACHINE ?? 'fake-mac';
const fail = (kind, message, code = 4) => {
  process.stderr.write(`${JSON.stringify({ error: { kind, message } })}\n`);
  process.exit(code);
};
if (args[0] === '--version') {
  console.log('hc 0.0.0 (fake)');
  process.exit(0);
}
if (args[0] === 'machine' && args[1] === 'ls') {
  console.log(JSON.stringify({ machines: [{ name: machine, state: 'connected' }] }));
  process.exit(0);
}
if (args[0] !== 'exec') fail('unsupported', `fake hc does not do "${args[0]}"`, 2);

let json = false;
let on = null;
let timeout = 60;
let stdin = false;
const dash = args.indexOf('--');
const head = dash < 0 ? args.slice(1) : args.slice(1, dash);
const argv = dash < 0 ? [] : args.slice(dash + 1);
for (let i = 0; i < head.length; i++) {
  if (head[i] === '--json') json = true;
  else if (head[i] === '--on') on = head[++i];
  else if (head[i] === '--timeout') timeout = Number(head[++i]);
  else if (head[i] === '-i' || head[i] === '--stdin') stdin = true;
}
const input = stdin ? readFileSync(0, 'utf8') : undefined;
if (process.env.FAKE_HC_LOG) appendFileSync(process.env.FAKE_HC_LOG, `${JSON.stringify({ on, argv, timeout, ...(input !== undefined ? { input } : {}) })}\n`);
if (on !== machine) fail('machine_unknown', `unknown machine "${on}"`);
if (process.env.FAKE_HC_DOWN && existsSync(process.env.FAKE_HC_DOWN)) fail('machine_unreachable', `machine "${machine}" is not connected`, 1);

const macHome = process.env.FAKE_HC_MAC_HOME;
mkdirSync(macHome, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(AMIGO_|TREEHOUSE_|FAKE_HC_|GIT_|T3CODE_)/i.test(k)));
Object.assign(env, { HOME: macHome, USERPROFILE: macHome, AMIGO_HOME: join(macHome, '.amigo'), AMIGO_REMOTE_CLI: process.env.FAKE_HC_CLI, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL ?? '' }, JSON.parse(process.env.FAKE_HC_ENV ?? '{}'));
const shaFile = join(macHome, 'code-sha');
const sha = existsSync(shaFile) ? readFileSync(shaFile, 'utf8').trim() : process.env.FAKE_HC_SAT_SHA;
if (sha) env.AMIGO_CODE_SHA = sha;

const send = (code, stdout, stderr, timedOut = false) => {
  if (json) {
    process.stdout.write(`${JSON.stringify({ code, ms: 1, signal: null, stderr: Buffer.from(stderr).toString('base64'), stdout: Buffer.from(stdout).toString('base64'), timed_out: timedOut, truncated: false })}\n`);
    process.exit(0);
  }
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exit(code);
};

// Where amigo lives on the machine: what amigo's probe (a POSIX sh script) would print there.
if (argv[0] === 'sh' && argv[1] === '-c' && /AMIGO_REMOTE_CLI/.test(argv[2] ?? '')) send(0, `${macHome}\n${env.AMIGO_HOME}\n${process.env.FAKE_HC_CLI}\n`, '');

// The machine's own git commands for matching amigo's version.
const root = dirname(dirname(process.env.FAKE_HC_CLI ?? ''));
if (argv[0] === 'git' && argv[1] === '-C' && argv[2] === root) {
  const verb = argv[3];
  if (verb === 'rev-parse' && sha) send(0, `${sha}\n`, '');
  if (verb === 'fetch') send(0, '', '');
  // `git branch -r --contains <sha>`: a branch of origin has it, unless FAKE_HC_NO_SHA says nothing there does.
  if (verb === 'branch') send(process.env.FAKE_HC_NO_SHA ? 129 : 0, process.env.FAKE_HC_NO_SHA ? '' : '  origin/main\n', process.env.FAKE_HC_NO_SHA ? 'error: no such commit\n' : '');
  if (verb === 'cat-file') send(process.env.FAKE_HC_NO_SHA ? 1 : 0, '', process.env.FAKE_HC_NO_SHA ? 'fatal: Not a valid object name\n' : '');
  if (verb === 'checkout') {
    writeFileSync(shaFile, argv[argv.length - 1]);
    send(0, '', '');
  }
}

const [cmd, ...rest] = argv;
const r = spawnSync(cmd === 'node' ? process.execPath : cmd, rest, { env, input, encoding: 'utf8', timeout: timeout * 1000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
if (r.error && r.error.code === 'ETIMEDOUT') send(124, r.stdout ?? '', r.stderr ?? '', true);
if (r.error) send(127, '', `${r.error.message}\n`);
send(r.status ?? 1, r.stdout ?? '', r.stderr ?? '');
