import { createContactServer } from './handler.ts';
import { createLimiter } from './limits.ts';
import { createResend } from './resend.ts';

function required(name: string): string {
  const value = process.env[name];
  if (value) return value;
  console.error(`Missing environment variable: ${name}`);
  process.exit(1);
}

const apiKey = required('RESEND_API_KEY');
const ownerEmail = required('OWNER_EMAIL');

createContactServer({ send: createResend(apiKey), limiter: createLimiter(), ownerEmail }).listen(Number(process.env.PORT ?? 8787), '127.0.0.1');
