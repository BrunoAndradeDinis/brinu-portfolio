import type { MailPayload } from './mail.ts';

const RESEND_URL = 'https://api.resend.com/emails';

export type SendMail = (payload: MailPayload, timeoutMs: number) => Promise<void>;

export function createResend(apiKey: string, fetchImpl: typeof fetch = fetch): SendMail {
  return async (payload, timeoutMs) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(RESEND_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch {
      throw new Error(signal.aborted ? 'timeout' : 'network');
    }
    await response.body?.cancel();
    if (!response.ok) throw new Error(`http ${response.status}`);
  };
}
