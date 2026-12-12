import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Locale } from '../../src/data/localized.ts';
import { validateContactBrief } from '../../src/utils/contact-brief.ts';
import type { Limiter } from './limits.ts';
import { buildConfirmation, buildNotice } from './mail.ts';
import type { SendMail } from './resend.ts';

const MAX_BODY_BYTES = 32 * 1024;
const NOTICE_TIMEOUT_MS = 8_000;
const CONFIRMATION_TIMEOUT_MS = 5_000;
const OWN_DOMAIN = '@brinu.xyz';

export interface ContactServerOptions {
  readonly send: SendMail;
  readonly limiter: Limiter;
  readonly ownerEmail: string;
  readonly log?: (line: string) => void;
}

interface Outcome {
  readonly status?: number;
  readonly reply: { readonly ok: true } | { readonly ok: false; readonly code: string };
  readonly outcome: string;
  readonly detail?: string;
}

const refuse = (code: string, outcome: string, detail?: string, status?: number): Outcome => ({ status, reply: { ok: false, code }, outcome, detail });
const accept = (outcome: string, detail?: string): Outcome => ({ reply: { ok: true }, outcome, detail });

export function createContactServer({ send, limiter, ownerEmail, log = console.log }: ContactServerOptions): Server {
  return createServer(async (req, res) => {
    let result: Outcome;
    try {
      result = await handle(req);
    } catch (error) {
      result = refuse('server-error', 'unexpected', error instanceof Error ? error.name : undefined);
    }
    log(JSON.stringify({ outcome: result.outcome, detail: result.detail ?? '' }));
    respond(res, result);
  });

  async function handle(req: IncomingMessage): Promise<Outcome> {
    const body = await readBody(req);
    if (req.method !== 'POST') return refuse('method', 'refused', 'method', 405);
    if (mediaType(req) !== 'application/json') return refuse('type', 'refused', 'type', 415);
    if (body === null) return refuse('size', 'refused', 'size', 413);

    const raw = parseObject(body);
    if (!raw) return refuse('invalid', 'invalid', 'body');
    const trapped = raw.website !== undefined && raw.website !== null && raw.website !== '';
    const checked = validateContactBrief(raw);
    if (!checked.ok) {
      const fields = Object.keys(checked.errors).join(',');
      return trapped ? accept('dropped-honeypot', fields) : refuse('invalid', 'invalid', fields);
    }

    const { brief } = checked;
    const locale: Locale = raw.locale === 'en' ? 'en' : 'pt-br';
    const release = limiter.reserve({ email: brief.email, ip: clientIp(req) });
    if (!release) return refuse('rate-limited', 'rate-limited');

    try {
      await send(buildNotice(brief, locale, trapped, ownerEmail), NOTICE_TIMEOUT_MS);
    } catch (error) {
      release();
      return refuse('server-error', 'mail-error', reason(error));
    }
    if (trapped) return accept('sent-flagged');
    if (brief.email.endsWith(OWN_DOMAIN)) return accept('sent', 'own-domain');

    try {
      await send(buildConfirmation(brief, locale), CONFIRMATION_TIMEOUT_MS);
    } catch (error) {
      return accept('sent-unconfirmed', reason(error));
    }
    return accept('sent');
  }
}

// Reads to the end even past the limit: answering early makes Caddy return 502 instead of the 413.
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString('utf8');
}

function mediaType(req: IncomingMessage): string {
  return (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
}

// Caddy overwrites X-Forwarded-For with the address it saw, so the last entry is the visitor.
function clientIp(req: IncomingMessage): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim();
  return forwarded || (req.socket.remoteAddress ?? '');
}

function parseObject(body: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown';
}

function respond(res: ServerResponse, { status = 200, reply }: Outcome): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 405 && { Allow: 'POST' }) });
  res.end(JSON.stringify(reply));
}
