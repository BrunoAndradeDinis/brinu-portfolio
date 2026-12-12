import type { Locale } from '../../src/data/localized.ts';
import { DICTIONARIES } from '../../src/i18n/dictionaries.ts';
import { contactChannel, type ContactBrief } from '../../src/utils/contact-brief.ts';
import { formatBrPhone, sanitizeLine } from '../../src/utils/contact-sanitize.ts';

export interface MailPayload {
  readonly from: string;
  readonly to: readonly string[];
  readonly bcc?: readonly string[];
  readonly reply_to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export const CONTACT_ADDRESS = 'contato@brinu.xyz';

const NOTICE_FROM = 'Formulário brinu.xyz <site@brinu.xyz>';
const CONFIRMATION_FROM = `Brinu // Bruno Dinis <${CONTACT_ADDRESS}>`;
const SITE_URL = 'https://brinu.xyz';

const SUBJECT = 'Nova proposta:';
const FLAGGED_SUBJECT = '[Portfolio][Possível spam] Nova proposta:';
const FLAGGED_NOTE = 'Atenção: o campo anti-bot veio preenchido (bot ou preenchimento automático do navegador). Confira antes de responder.';
const VISITOR_LANGUAGE: Readonly<Record<Locale, string>> = {
  'pt-br': 'Português (pt-br)',
  en: 'Inglês (en) — responder em inglês',
};

const CONFIRMATION_COPY = {
  'pt-br': {
    htmlLang: 'pt-BR',
    subject: '[Brinu] Transmissão confirmada: recebi sua proposta',
    preheader: 'Recebi sua proposta. Retorno o quanto antes, com mais informações.',
    title: 'TRANSMISSÃO CONFIRMADA',
    greeting: (name: string) => `Olá, ${name}!`,
    received: 'Sua proposta chegou certinho aqui. Vou analisar os detalhes e retorno o quanto antes, com mais informações.',
    replyEmail: (email: string) => `O retorno vai por e-mail, para ${email}.`,
    replyWhatsapp: (phone: string) => `Como você preferiu, o retorno vai pelo WhatsApp: ${phone}.`,
    copyNote: 'Abaixo está uma cópia dos dados que você enviou. Se algo estiver errado, é só responder este e-mail.',
    channelLabel: 'Preferência de contato',
    summaryTitle: 'RESUMO DA TRANSMISSÃO',
    detailsTitle: 'DETALHES DO PROJETO',
    role: 'Desenvolvedor Frontend & Full Stack',
    footer: 'Você recebeu este e-mail porque enviou o formulário de contato em brinu.xyz.',
  },
  en: {
    htmlLang: 'en',
    subject: '[Brinu] Transmission confirmed: I got your brief',
    preheader: 'I got your brief. I will reply as soon as I can, with more details.',
    title: 'TRANSMISSION CONFIRMED',
    greeting: (name: string) => `Hi, ${name}!`,
    received: 'Your brief came through. I will go over the details and reply as soon as I can, with more information.',
    replyEmail: (email: string) => `The reply goes by email, to ${email}.`,
    replyWhatsapp: (phone: string) => `As you asked, the reply goes on WhatsApp: ${phone}.`,
    copyNote: 'Below is a copy of what you sent. If anything is wrong, just reply to this email.',
    channelLabel: 'Contact preference',
    summaryTitle: 'TRANSMISSION SUMMARY',
    detailsTitle: 'PROJECT DETAILS',
    role: 'Frontend & Full Stack Developer',
    footer: 'You got this email because you sent the contact form at brinu.xyz.',
  },
} as const;

type ConfirmationCopy = (typeof CONFIRMATION_COPY)[Locale];
type Row = readonly [label: string, value: string];

const SIGNATURE = 'Bruno de Andrade Dinis (Brinu)';
const TAG = '// BOUNTY RECEIPT';

const INK = '#080808';
const PAPER = '#fbfaf4';
const RED = '#fe0000';
const SPACE = '#0b0c10';
const PANEL = '#12131a';
const MUTED = '#9a9a9a';
const MONO = "font-family:'Courier New', Courier, monospace";
const DISPLAY = "font-family:Impact, 'Arial Black', 'Helvetica Neue', Arial, sans-serif";

export function buildNotice(brief: ContactBrief, locale: Locale, flagged: boolean, ownerEmail: string): MailPayload {
  const rows = briefRows(brief, 'pt-br', DICTIONARIES['pt-br'].dispatch.mail.channel);
  const languageAt = rows.findIndex(([label]) => label === DICTIONARIES['pt-br'].dispatch.mail.services);
  const lines = rows.toSpliced(languageAt, 0, ['Idioma do visitante', VISITOR_LANGUAGE[locale]]).map(([label, value]) => `${label}: ${value}`);
  return {
    from: NOTICE_FROM,
    to: [CONTACT_ADDRESS],
    bcc: [ownerEmail],
    reply_to: brief.email,
    subject: sanitizeLine(`${flagged ? FLAGGED_SUBJECT : SUBJECT} ${brief.name}${brief.company ? ` // ${brief.company}` : ''}`),
    text: [...lines, '', 'Detalhes do projeto:', brief.message, ...(flagged ? ['', FLAGGED_NOTE] : [])].join('\n'),
  };
}

export function buildConfirmation(brief: ContactBrief, locale: Locale): MailPayload {
  const copy = CONFIRMATION_COPY[locale];
  const rows = briefRows(brief, locale, copy.channelLabel);
  return {
    from: CONFIRMATION_FROM,
    to: [brief.email],
    reply_to: CONTACT_ADDRESS,
    subject: copy.subject,
    text: confirmationText(brief, copy, rows),
    html: confirmationHtml(brief, copy, rows),
  };
}

function briefRows(brief: ContactBrief, locale: Locale, channelLabel: string): Row[] {
  const { mail, channels, services, budgets, deadlines } = DICTIONARIES[locale].dispatch;
  const rows: (readonly [string, string | null])[] = [
    [mail.name, brief.name],
    [mail.company, brief.company],
    [mail.email, brief.email],
    [mail.phone, brief.phone && formatBrPhone(brief.phone)],
    [channelLabel, channels[contactChannel(brief)]],
    [mail.services, brief.services.map((id) => services[id]).join(', ')],
    [mail.budget, brief.budget && budgets[brief.budget]],
    [mail.deadline, brief.deadline && deadlines[brief.deadline]],
  ];
  return rows.filter((row): row is Row => Boolean(row[1]));
}

function replyLine(brief: ContactBrief, copy: ConfirmationCopy): string {
  return brief.preferWhatsapp ? copy.replyWhatsapp(formatBrPhone(brief.phone ?? '')) : copy.replyEmail(brief.email);
}

function confirmationText(brief: ContactBrief, copy: ConfirmationCopy, rows: readonly Row[]): string {
  return [
    copy.title,
    '',
    copy.greeting(brief.name),
    '',
    copy.received,
    replyLine(brief, copy),
    '',
    copy.copyNote,
    '',
    `== ${copy.summaryTitle} ==`,
    ...rows.map(([label, value]) => `${label}: ${value}`),
    '',
    `== ${copy.detailsTitle} ==`,
    brief.message,
    '',
    '-- ',
    SIGNATURE,
    copy.role,
    SITE_URL,
    '',
    copy.footer,
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const SPACER = '<tr><td style="height:20px;line-height:20px;font-size:0;">&nbsp;</td></tr>';

const framed = (background: string, shadow: string, padding: string, content: string) =>
  `<tr><td bgcolor="${background}" style="background-color:${background};border:3px solid ${INK};border-right-width:9px;border-bottom-width:9px;border-right-color:${shadow};border-bottom-color:${shadow};padding:${padding};">${content}</td></tr>`;

const sectionTitle = (title: string) =>
  `<div style="background-color:${INK};padding:10px 12px;${MONO};font-size:12px;letter-spacing:2px;font-weight:bold;color:${PAPER};">&#9632; <span style="color:${RED};">//</span> ${escapeHtml(title)}</div>`;

const rowHtml = ([label, value]: Row, index: number) => {
  const border = index ? `1px dashed ${INK}` : '0';
  return (
    `<tr><td style="padding:10px 12px;border-top:${border};${MONO};font-size:11px;line-height:16px;font-weight:bold;letter-spacing:1px;text-transform:uppercase;color:${INK};width:38%;vertical-align:top;">${escapeHtml(label)}</td>` +
    `<td style="padding:10px 12px;border-top:${border};${MONO};font-size:13px;line-height:18px;color:${INK};vertical-align:top;word-break:break-word;">${escapeHtml(value)}</td></tr>`
  );
};

function confirmationHtml(brief: ContactBrief, copy: ConfirmationCopy, rows: readonly Row[]): string {
  return [
    `<!DOCTYPE html><html lang="${copy.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"><title>${escapeHtml(copy.title)}</title></head>`,
    `<body style="margin:0;padding:0;background-color:${SPACE};">`,
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${SPACE};">${escapeHtml(copy.preheader)}</div>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${SPACE}" style="background-color:${SPACE};"><tr><td align="center" style="padding:32px 12px;">`,
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">',
    `<tr><td style="padding:0 0 12px 0;${MONO};font-size:11px;letter-spacing:3px;color:${RED};font-weight:bold;">${TAG} &#9632; BRINU.XYZ</td></tr>`,
    framed(
      RED,
      PAPER,
      '22px 24px',
      `<div style="${MONO};font-size:11px;letter-spacing:2px;color:${INK};font-weight:bold;">&#9632; STATUS: 100% OK</div>` +
        `<div style="${DISPLAY};font-size:34px;line-height:38px;letter-spacing:1px;color:${INK};text-transform:uppercase;padding-top:6px;">${escapeHtml(copy.title)}</div>`,
    ),
    SPACER,
    framed(
      PAPER,
      RED,
      '24px',
      `<div style="${DISPLAY};font-size:22px;line-height:28px;color:${INK};">${escapeHtml(copy.greeting(brief.name))}</div>` +
        `<p style="margin:12px 0 0 0;${MONO};font-size:14px;line-height:21px;color:${INK};">${escapeHtml(copy.received)}</p>` +
        `<p style="margin:12px 0 0 0;padding:10px 12px;border-left:6px solid ${RED};background-color:${INK};${MONO};font-size:13px;line-height:19px;font-weight:bold;color:${PAPER};">${escapeHtml(replyLine(brief, copy))}</p>` +
        `<p style="margin:12px 0 0 0;${MONO};font-size:12px;line-height:18px;color:${INK};">${escapeHtml(copy.copyNote)}</p>`,
    ),
    SPACER,
    framed(
      PAPER,
      RED,
      '0',
      sectionTitle(copy.summaryTitle) +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.map(rowHtml).join('')}</table>` +
        sectionTitle(copy.detailsTitle) +
        `<div style="padding:14px 12px;${MONO};font-size:13px;line-height:19px;color:${INK};word-break:break-word;">${escapeHtml(brief.message).replaceAll('\n', '<br>')}</div>`,
    ),
    SPACER,
    `<tr><td bgcolor="${PANEL}" style="background-color:${PANEL};border-top:4px solid ${RED};padding:18px 24px;">`,
    `<div style="${DISPLAY};font-size:16px;line-height:22px;color:${PAPER};">${escapeHtml(SIGNATURE)}</div>`,
    `<div style="${MONO};font-size:12px;line-height:18px;color:${PAPER};">${escapeHtml(copy.role)}</div>`,
    `<div style="padding-top:8px;${MONO};font-size:12px;line-height:18px;"><a href="${SITE_URL}" style="color:${RED};font-weight:bold;text-decoration:underline;">brinu.xyz</a></div>`,
    '</td></tr>',
    `<tr><td style="padding:16px 4px 0 4px;${MONO};font-size:11px;line-height:16px;color:${MUTED};">${escapeHtml(copy.footer)}</td></tr>`,
    '</table></td></tr></table></body></html>',
  ].join('');
}
