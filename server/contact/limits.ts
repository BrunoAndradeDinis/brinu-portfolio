const HOUR_MS = 3_600_000;

export const LIMITS = { perEmail: 3, perIp: 5, perDay: 20 } as const;

interface Entry {
  readonly at: number;
  readonly email: string;
  readonly ip: string;
}

export interface Limiter {
  reserve(sender: { readonly email: string; readonly ip: string }): (() => void) | null;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function createLimiter(now: () => number = Date.now): Limiter {
  let entries: Entry[] = [];

  return {
    reserve({ email, ip }) {
      const at = now();
      const inWindow = (entry: Entry) => entry.at > at - HOUR_MS;
      const today = (entry: Entry) => utcDay(entry.at) === utcDay(at);
      entries = entries.filter((entry) => inWindow(entry) || today(entry));

      const count = (match: (entry: Entry) => boolean) => entries.filter(match).length;
      if (
        count((entry) => inWindow(entry) && entry.email === email) >= LIMITS.perEmail ||
        count((entry) => inWindow(entry) && entry.ip === ip) >= LIMITS.perIp ||
        count(today) >= LIMITS.perDay
      ) {
        return null;
      }

      const entry: Entry = { at, email, ip };
      entries.push(entry);
      return () => {
        entries = entries.filter((other) => other !== entry);
      };
    },
  };
}
