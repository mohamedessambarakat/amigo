import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { decodeOutput, runAxi } from './backlog.ts';
import { capacityReport } from './capacity.ts';
import { loadConfig } from './config.ts';
import { dispatchText } from './dispatch.ts';
import { answerBoss, completeSurvey, holdForBoss } from './holds.ts';
import { controlRefusal } from './session.ts';
import { crewMember, listTasks, resolveId } from './tasks.ts';

/** The planning commands: the backlog, Boss holds, a survey's completion gate, dispatch categories and capacity. */
export async function planCommand(cmd: string, rest: string[], env: NodeJS.ProcessEnv, out: (s: string) => void): Promise<number> {
  // A crew member by its variable (set, even empty) or by the folder it runs in (see crewMember); `member` is its id when known.
  const crew = crewMember(env);
  const member = crew?.id ?? null;
  const who = member ? `crew member ${member}` : "a crew member's session";
  // Changing the plan is amigo's, and only the controlling session's: another Claude session that does not hold the session lock
  // is read-only (session.ts). Reading the backlog stays open to it.
  const controlling = () => {
    const refusal = controlRefusal(env);
    if (refusal) throw new Error(refusal);
  };
  const managing = (what: string, readOnly = false) => {
    if (crew) throw new Error(`You are running inside ${who}: only amigo can ${what}. Report back with amigo report instead.`);
    if (!readOnly) controlling();
  };
  const parse = (options: ParseArgsOptionsConfig) => parseArgs({ args: rest, options, allowPositionals: true, strict: true });

  switch (cmd) {
    case 'backlog': {
      managing('change or read the backlog', ['list', 'show', 'view', 'ready'].includes(rest[0] ?? 'list'));
      // Everything is passed to tasks-axi as given, on this home's backlog. A --file would silently fork it, and add --start would
      // put an item In flight with no crew member behind it: spawn starts items.
      if (rest.some((a) => a === '--file' || a.startsWith('--file='))) throw new Error('amigo backlog always works on this home\'s data/backlog.md: drop --file');
      if ((rest[0] === 'add' || rest[0] === 'create') && rest.includes('--start')) throw new Error('add --start would put an item In flight with no crew member: add it Queued and let amigo spawn --task start it');
      if (rest[0] === 'setup') throw new Error('tasks-axi setup changes your agent hooks: ask the Boss, then run it yourself outside amigo');
      // tasks-axi runs from the data folder: a relative --to or --*-file value keeps meaning the caller's folder.
      const args = rest.map((a, i) => {
        const prev = rest[i - 1] ?? '';
        if (/^--(to|[a-z-]+-file)$/.test(prev) && a !== '-') return resolve(a);
        const m = /^(--(?:to|[a-z-]+-file))=(.+)$/.exec(a);
        return m ? `${m[1]}=${resolve(m[2] as string)}` : a;
      });
      const r = runAxi(args.length ? args : ['list'], env);
      const show = ['list', 'show', 'view', 'ready'].includes(rest[0] ?? 'list') ? decodeOutput : (s: string) => s;
      if (r.stdout) process.stdout.write(show(r.stdout));
      if (r.stderr) process.stderr.write(r.stderr);
      return r.status ?? 1;
    }

    case 'hold': {
      managing('hold work for the Boss');
      const { values, positionals } = parse({ reason: { type: 'string' }, until: { type: 'string' }, title: { type: 'string' }, project: { type: 'string' }, origin: { type: 'string' } });
      if (!positionals[0]) throw new Error('hold needs a backlog item id: amigo hold <id> --reason "<question and options>"');
      const origin = values.origin === undefined ? undefined : resolveId(values.origin as string, env);
      const lines = holdForBoss(positionals[0], { reason: (values.reason as string | undefined) ?? '', until: values.until as string | undefined, title: values.title as string | undefined, project: values.project as string | undefined, origin }, env);
      for (const line of lines) out(line);
      if (values.until === undefined && loadConfig(env).ENABLE_NOTIFICATIONS) out('His phone is not told by this: run amigo notify decision "<one line>" once, when you put the question to him.');
      return 0;
    }

    case 'answer': {
      managing("record the Boss's answer");
      const { values, positionals } = parse({ file: { type: 'string' }, release: { type: 'boolean' } });
      const [id, ...words] = positionals;
      if (!id) throw new Error('answer needs a backlog item id: amigo answer <id> [--release] (<the Boss\'s words> | --file <file>)');
      const file = values.file as string | undefined;
      const text = file ? readFileSync(file, 'utf8') : words.join(' ');
      for (const line of answerBoss(id, text, { release: Boolean(values.release) }, env)) out(line);
      return 0;
    }

    case 'complete': {
      const { values, positionals } = parse({ none: { type: 'boolean' } });
      const [ref, ...holds] = positionals;
      if (!ref) throw new Error('complete needs a survey: amigo complete <survey id> (--none | <held item id>...)');
      const origin = crew ? ref : resolveId(ref, env);
      // A survey may attest only its own empty inventory; a non-empty one is amigo's to record. A crew member not named by its
      // variable has no survey of its own to attest.
      if (crew && (!member || origin !== member || !values.none || holds.length)) {
        throw new Error(`You are running inside ${who}: you may only run "complete ${member ?? '<your task id>'} --none". List the open Boss calls in your report instead.`);
      }
      if (!crew) controlling();
      for (const line of completeSurvey(origin, holds, Boolean(values.none), env)) out(line);
      return 0;
    }

    case 'dispatch': {
      parse({});
      out(dispatchText(env));
      return 0;
    }

    case 'capacity': {
      parse({});
      out(capacityReport(listTasks(env), env));
      return 0;
    }

    default:
      throw new Error(`Unknown command "${cmd}"`);
  }
}
