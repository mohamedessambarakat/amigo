import { loadConfig, type Config } from './config.ts';
import { configPath } from './paths.ts';

/**
 * Phone notifications through ntfy: `amigo notify <kind> "<one line>"`. amigo decides when one is due (prompts/amigo.md, section 9);
 * this module owns the switch (config.json's ENABLE_NOTIFICATIONS), the topic and the send. The topic name works like a password,
 * so it never appears in output or errors.
 */
export const NOTICE_TITLES = { decision: 'amigo: needs your decision', failed: 'amigo: failed or stuck', pr: 'amigo: PR waiting for your yes' } as const;
export type NoticeKind = keyof typeof NOTICE_TITLES;
export const NOTICE_KINDS = Object.keys(NOTICE_TITLES) as NoticeKind[];

const MAX_CHARS = 300;
const TIMEOUT_MS = 10_000;

/** Where notices go, or why none is sent. */
export function noticeTarget(config: Config, env: NodeJS.ProcessEnv): { topic: string } | { off: string } {
  if (!config.ENABLE_NOTIFICATIONS) return { off: `Notifications are off (ENABLE_NOTIFICATIONS in ${configPath(env)}): nothing was sent.` };
  const topic = config.ntfyTopic || env.NTFY_TOPIC?.trim() || '';
  if (!topic) throw new Error(`Notifications are on but there is no topic: set ntfyTopic in ${configPath(env)} (or the NTFY_TOPIC variable).`);
  return { topic };
}

/** Send one line to the Boss's phone. Returns what happened; throws when it was due and could not be sent. */
export async function notify(kind: string, message: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!NOTICE_KINDS.includes(kind as NoticeKind)) throw new Error(`notify needs a kind: ${NOTICE_KINDS.join(', ')}`);
  const line = message.replace(/\s+/g, ' ').trim();
  if (!line) throw new Error('notify needs a message: one short line');
  if (line.length > MAX_CHARS) throw new Error(`The message is ${line.length} characters; keep it to one line of at most ${MAX_CHARS}`);
  const target = noticeTarget(loadConfig(env), env);
  if ('off' in target) return target.off;
  const server = (env.AMIGO_NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
  let status: number;
  try {
    const res = await fetch(`${server}/${encodeURIComponent(target.topic)}`, { method: 'POST', body: line, headers: { Title: NOTICE_TITLES[kind as NoticeKind] }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.body?.cancel();
    status = res.status;
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    throw new Error(`The notification was not sent: ${e.cause?.code ?? e.name} reaching ${server}`);
  }
  if (status < 200 || status > 299) throw new Error(`The notification was not sent: ${server} answered ${status}`);
  return "Sent to the Boss's phone.";
}
