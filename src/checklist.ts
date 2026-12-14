import { emitKeypressEvents } from 'node:readline';
import { createInterface } from 'node:readline/promises';
import { clearItems, groupLine, itemLine, size, type Group, type Picked } from './clear.ts';

/** The terminal checklist of `amigo clear`: groups to tick, each of which opens into its items. The state is plain data, so keys are testable. */
export interface Checklist {
  groups: Group[];
  /** The ticked items, by group and position. */
  ticked: Set<string>;
  open: Set<number>;
  cursor: number;
  end?: 'go' | 'quit';
}

interface Row {
  group: number;
  /** Left out: the group's own row. */
  item?: number;
}

const key = (group: number, item: number): string => `${group}/${item}`;
const keysOf = (c: Checklist, g: number): string[] => c.groups[g]!.items.map((_, i) => key(g, i));

export function newChecklist(groups: Group[]): Checklist {
  const c: Checklist = { groups, ticked: new Set(), open: new Set(), cursor: 0 };
  groups.forEach((g, i) => g.ticked && keysOf(c, i).forEach((k) => c.ticked.add(k)));
  return c;
}

const rows = (c: Checklist): Row[] => c.groups.flatMap((g, group): Row[] => [{ group }, ...(c.open.has(group) ? g.items.map((_, item) => ({ group, item })) : [])]);

export function press(c: Checklist, name: string): Checklist {
  const all = rows(c);
  const row = all[c.cursor] as Row;
  const next = { ...c, ticked: new Set(c.ticked), open: new Set(c.open) };
  if (name === 'up') next.cursor = (c.cursor + all.length - 1) % all.length;
  else if (name === 'down') next.cursor = (c.cursor + 1) % all.length;
  else if (name === 'space') {
    const keys = row.item === undefined ? keysOf(c, row.group) : [key(row.group, row.item)];
    const on = keys.every((k) => c.ticked.has(k));
    for (const k of keys) on ? next.ticked.delete(k) : next.ticked.add(k);
  } else if (name === 'right') next.open.add(row.group);
  else if (name === 'left') {
    next.open.delete(row.group);
    next.cursor = rows(next).findIndex((r) => r.group === row.group);
  } else if (name === 'return') next.end = 'go';
  else if (name === 'escape' || name === 'q') next.end = 'quit';
  return next;
}

export const picked = (c: Checklist): Picked[] => c.groups.flatMap((g, gi) => g.items.filter((_, i) => c.ticked.has(key(gi, i))).map((item) => ({ group: g.name, item })));

/** The screen, at most `height` lines, scrolled to keep the cursor in view; each line cut to `width`. */
export function render(c: Checklist, width: number, height: number): string[] {
  const body = rows(c).map((r, i) => {
    const at = i === c.cursor ? '>' : ' ';
    const g = c.groups[r.group] as Group;
    if (r.item !== undefined) return `${at}     [${c.ticked.has(key(r.group, r.item)) ? 'x' : ' '}] ${itemLine(g.items[r.item]!)}`;
    const on = keysOf(c, r.group).filter((k) => c.ticked.has(k)).length;
    return `${at} [${on === 0 ? ' ' : on === g.items.length ? 'x' : '-'}] ${groupLine(g)}`;
  });
  const room = Math.max(1, height - 4);
  const from = Math.max(0, Math.min(c.cursor - Math.floor(room / 2), body.length - room));
  const chosen = picked(c);
  return [
    'What should amigo clear?',
    ...body.slice(from, from + room),
    '',
    `${chosen.length} item(s) picked, ${size(chosen.reduce((n, p) => n + p.item.bytes, 0))}`,
    'up/down: move   space: tick   right/left: open/close a group   enter: continue   q: quit',
  ].map((l) => l.slice(0, Math.max(10, width - 1)));
}

/** Run the checklist in this terminal, confirm once, and delete. */
export async function clearInTerminal(groups: Group[], notes: string[]): Promise<{ text: string; ok: boolean }> {
  const { stdin, stdout } = process;
  let c = newChecklist(groups);
  let drawn = 0;
  const draw = (): void => {
    const lines = render(c, stdout.columns || 80, stdout.rows || 24);
    stdout.write(`${drawn ? `\x1b[${drawn}A` : ''}\r\x1b[J${lines.join('\n')}\n`);
    drawn = lines.length;
  };
  emitKeypressEvents(stdin);
  stdin.setRawMode(true);
  stdin.resume();
  draw();
  await new Promise<void>((done) => {
    const onKey = (_: string | undefined, k: { name?: string; ctrl?: boolean }): void => {
      c = press(c, k.ctrl && k.name === 'c' ? 'q' : (k.name ?? ''));
      draw();
      if (c.end) {
        stdin.off('keypress', onKey);
        done();
      }
    };
    stdin.on('keypress', onKey);
  });
  stdin.setRawMode(false);
  const chosen = picked(c);
  if (c.end === 'quit' || !chosen.length) {
    stdin.pause();
    return { text: 'Nothing was deleted.', ok: true };
  }
  stdout.write(`\n${groups.map((g) => [g, chosen.filter((p) => p.group === g.name)] as const).filter(([, p]) => p.length).map(([g, p]) => `${g.title}:\n${p.map((x) => `  ${itemLine(x.item)}`).join('\n')}`).join('\n')}\n${notes.length ? `\n${notes.join('\n')}\n` : ''}`);
  const rl = createInterface({ input: stdin, output: stdout });
  const answer = await rl.question(`\nDelete these ${chosen.length} item(s) (${size(chosen.reduce((n, p) => n + p.item.bytes, 0))}) for good? Type yes: `);
  rl.close();
  return /^y(es)?$/i.test(answer.trim()) ? clearItems(chosen) : { text: 'Nothing was deleted.', ok: true };
}
