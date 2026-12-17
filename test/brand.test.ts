import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { codeRoot } from '../src/paths.ts';

/** Every text file under the given roots (folders are walked). */
function files(roots: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) for (const e of readdirSync(p)) walk(join(p, e));
    else out.push(p);
  };
  for (const r of roots) walk(join(codeRoot, r));
  return out;
}

/** The ported workflow's ship words, the retired "squad member", the former product name, and the removed approval gates. */
const FORBIDDEN = /\b(captain|firstmate|first mate|crewmates?|ahoy|shipshape|aye)\b|squad members?|octomaxxing|approve-policy|confirm-gates|policy files?/gi;

/** The only places a forbidden word may appear: tasks-axi's fixed hold kind (its vocabulary, not mate's), and the former home folder mate clear still cleans up after. */
const ALLOWED: { file: string; line: RegExp }[] = [
  { file: 'src/backlog.ts', line: /^export const USER_HOLD_KIND = 'captain';$/ },
  { file: 'src/clear.ts', line: /^  const formerHomes = \[join\(os\.homedir\(\), '\.octomaxxing'\), join\(os\.homedir\(\), '\.amigo'\)\];$/ },
];

describe('brand check', () => {
  it("prompts/, skills/, src/ and README.md use mate's words only", () => {
    const hits: string[] = [];
    for (const f of files(['prompts', 'skills', 'src', 'README.md'])) {
      const rel = relative(codeRoot, f).replaceAll('\\', '/');
      readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (!line.match(FORBIDDEN)) return;
          if (ALLOWED.some((a) => a.file === rel && a.line.test(line))) return;
          hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
    }
    assert.deepEqual(hits, [], 'use the Brand mapping words (user, mate, crew member, build, survey...); the former name and the removed gates stay gone');
  });

  it('the prose never calls the user "Boss" and never names amigo', () => {
    for (const f of files(['prompts', 'skills'])) assert.doesNotMatch(readFileSync(f, 'utf8'), /\b(boss|amigo)\b/i, relative(codeRoot, f));
    assert.doesNotMatch(readFileSync(join(codeRoot, 'README.md'), 'utf8'), /\bBoss\b/, 'README.md');
  });

  it("LICENSE keeps firstmate's MIT notice, which the ported workflow requires", () => {
    const license = readFileSync(join(codeRoot, 'LICENSE'), 'utf8');
    assert.match(license, /firstmate \(https:\/\/github\.com\/kunchenguid\/firstmate\)/);
    assert.match(license, /Copyright \(c\) 2026 Kun Chen/);
  });

  it('prompts and skills stay free of em and en dashes', () => {
    for (const f of files(['prompts', 'skills'])) assert.doesNotMatch(readFileSync(f, 'utf8'), /[–—]/, relative(codeRoot, f));
  });

  it('README.md stays free of em dashes', () => {
    assert.doesNotMatch(readFileSync(join(codeRoot, 'README.md'), 'utf8'), /\u2014/);
  });
});
