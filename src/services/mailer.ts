import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../config';
import { env } from '../config/env';
import { AppError } from '../http/errors';
import { logger } from '../lib/logger';

/*
 * E-mail through SMTP (SMTP_*; AWS SES works through its SMTP interface). Without SMTP_HOST, development writes e-mails to
 * the log and tests keep them in `testOutbox` (no real e-mail is ever sent from tests); staging and production refuse.
 */
export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export const testOutbox: Mail[] = [];

const TIMEOUTS = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };
let transport: Transporter | null = null;
const smtp = () =>
  (transport ??= nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    ...TIMEOUTS,
  }));

export const mailConfigured = () => !!config.smtp.host || env.isLocal;

export async function sendMail(mail: Mail): Promise<void> {
  if (env.isTest) {
    testOutbox.push(mail);
    return;
  }
  if (!config.smtp.host) {
    if (env.NODE_ENV === 'development') {
      logger.warn({ to: mail.to, subject: mail.subject, text: mail.text }, 'E-mail NOT sent (no SMTP_HOST): logged instead');
      return;
    }
    throw AppError.unavailable('E-mail could not be sent right now. Please try again later.', 'EMAIL_UNAVAILABLE');
  }
  await smtp().sendMail({
    from: { name: config.smtp.fromName, address: config.smtp.from ?? 'no-reply@localhost' },
    to: mail.to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  });
}

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/* The frame of every e-mail: tables and inline styles only (mail clients drop <style>). */
export function layout(title: string, bodyHtml: string, brand: { name: string; color?: string | null }): string {
  const color = brand.color && /^#[0-9a-f]{6}$/i.test(brand.color) ? brand.color : '#4f46e5';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:24px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #e4e7ec;border-radius:12px;font-family:Montserrat,'Segoe UI',Arial,sans-serif;color:#1f2937">
<tr><td style="padding:18px 24px;border-bottom:3px solid ${color};font-size:17px;font-weight:600;color:${color}">${escapeHtml(brand.name)}</td></tr>
<tr><td style="padding:22px 24px;font-size:15px;line-height:1.55">${bodyHtml}</td></tr>
<tr><td style="padding:14px 24px;background:#f9fafb;border-top:1px solid #e4e7ec;border-radius:0 0 12px 12px;font-size:12px;color:#6b7280">This is an automated message. Please do not reply.</td></tr>
</table></td></tr></table></body></html>`;
}

const button = (url: string, label: string, color = '#4f46e5') =>
  `<p style="margin:20px 0"><a href="${escapeHtml(url)}" style="background:${color};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;display:inline-block;font-weight:600">${escapeHtml(label)}</a></p>`;

/* System e-mails: fixed wording and links built by the server (never from an editable URL template). */
export const systemMail = {
  invitation(to: string, name: string, projectName: string, url: string): Mail {
    const html = `<p>Hello ${escapeHtml(name)},</p><p>You have been invited to manage <b>${escapeHtml(projectName)}</b>. Set your password to get started. The link is valid for ${config.invitationHours} hours and can be used once.</p>${button(url, 'Accept invitation')}<p style="font-size:13px;color:#6b7280">If the button does not work, open this address: ${escapeHtml(url)}</p>`;
    return {
      to,
      subject: `Invitation to ${projectName}`,
      html: layout('Invitation', html, { name: projectName }),
      text: `Hello ${name},\n\nYou have been invited to manage ${projectName}. Set your password here (valid ${config.invitationHours} hours, once):\n${url}\n`,
    };
  },
  addedToProject(to: string, name: string, projectName: string, url: string): Mail {
    const html = `<p>Hello ${escapeHtml(name)},</p><p>You now have access to <b>${escapeHtml(projectName)}</b>. Sign in with your existing account.</p>${button(url, 'Sign in')}`;
    return {
      to,
      subject: `You have access to ${projectName}`,
      html: layout('Access granted', html, { name: projectName }),
      text: `Hello ${name},\n\nYou now have access to ${projectName}. Sign in: ${url}\n`,
    };
  },
  passwordReset(to: string, name: string, url: string): Mail {
    const html = `<p>Hello ${escapeHtml(name)},</p><p>Use the button below to choose a new password. The link is valid for ${config.resetMinutes} minutes and can be used once. If you did not ask for this, ignore this e-mail.</p>${button(url, 'Choose a new password')}`;
    return {
      to,
      subject: 'Reset your password',
      html: layout('Password reset', html, { name: config.smtp.fromName }),
      text: `Hello ${name},\n\nChoose a new password (valid ${config.resetMinutes} minutes, once):\n${url}\n`,
    };
  },
  otp(to: string, code: string, projectName: string): Mail {
    const minutes = Math.max(1, Math.round(config.otp.ttlSeconds / 60));
    const html = `<p>Your verification code is</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p><p>It is valid for ${minutes} minutes. Do not share it with anyone.</p>`;
    return {
      to,
      subject: `${projectName}: your verification code`,
      html: layout('Verification code', html, { name: projectName }),
      text: `Your verification code is ${code}. It is valid for ${minutes} minutes.`,
    };
  },
  /* To a project's administrators: its subscription ends in `daysLeft` days (0: it has ended). */
  subscriptionExpiry(
    to: string,
    name: string,
    s: { projectName: string; planName: string; endsOn: string; daysLeft: number; url: string; platformName: string; supportEmail?: string | null; supportPhone?: string | null },
  ): Mail {
    const ended = s.daysLeft <= 0;
    const when = ended ? `expired on ${s.endsOn}` : `expires on ${s.endsOn} (in ${s.daysLeft} ${s.daysLeft === 1 ? 'day' : 'days'})`;
    const contact = [s.supportEmail, s.supportPhone].filter(Boolean).join(' · ');
    const contactHtml = contact ? `<p>Contact the platform administrator: <b>${escapeHtml(contact)}</b>.</p>` : '<p>Contact the platform administrator to renew it.</p>';
    const after = ended
      ? 'The workspace and the public forms of the project are closed until the subscription is renewed.'
      : 'When it expires, the workspace and the public forms of the project close until the subscription is renewed.';
    const html = `<p>Hello ${escapeHtml(name)},</p><p>The <b>${escapeHtml(s.planName)}</b> subscription of <b>${escapeHtml(s.projectName)}</b> ${escapeHtml(when)}.</p><p>${after}</p>${contactHtml}${ended ? '' : button(s.url, 'Open the subscription')}`;
    return {
      to,
      subject: ended ? `${s.projectName}: your subscription has expired` : `${s.projectName}: your subscription expires in ${s.daysLeft} ${s.daysLeft === 1 ? 'day' : 'days'}`,
      html: layout(ended ? 'Subscription expired' : 'Subscription expiring', html, { name: s.platformName }),
      text: [
        `Hello ${name},`,
        '',
        `The ${s.planName} subscription of ${s.projectName} ${when}.`,
        after,
        contact ? `Contact the platform administrator: ${contact}.` : 'Contact the platform administrator to renew it.',
        ...(ended ? [] : ['', s.url]),
      ].join('\n'),
    };
  },
  resumeLink(to: string, projectName: string, formName: string, url: string): Mail {
    const html = `<p>Continue your application for <b>${escapeHtml(formName)}</b> with the button below. Keep this link private: anyone who has it can open your draft.</p>${button(url, 'Continue my application')}`;
    return {
      to,
      subject: `${formName}: continue your application`,
      html: layout('Continue your application', html, { name: projectName }),
      text: `Continue your application for ${formName}: ${url}\nKeep this link private.`,
    };
  },
};
