'use strict';
/*
 * OTP email delivery for Kotha21.
 *
 * Render's free web services block outbound SMTP ports (25/465/587), so
 * production email goes through an HTTPS email API instead:
 *
 *   EMAIL_PROVIDER=resend
 *   RESEND_API_KEY=re_...
 *   MAIL_FROM=onboarding@resend.dev   (or no-reply@your-domain.com once verified)
 *
 * Brevo's HTTPS API is also supported and is handy before owning a domain:
 * verify one sender email address in Brevo, then OTP mail can go to anyone
 * on the free tier (Resend's test sender only mails the account owner).
 *
 *   EMAIL_PROVIDER=brevo
 *   BREVO_API_KEY=xkeysib-...
 *   MAIL_FROM=your-verified-sender@example.com
 *
 * SMTP is still supported for hosts that allow it:
 *
 *   EMAIL_PROVIDER=smtp   (or leave unset and set SMTP_HOST)
 *   SMTP_HOST=... SMTP_PORT=587 SMTP_USER=... SMTP_PASS=... MAIL_FROM=...
 *
 * With neither configured, local dev mode logs/shows the code (never in
 * production unless ALLOW_DEV_OTP=true is explicitly set).
 */

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function otpMessage(user, code) {
  return {
    subject: 'Kotha21 — Verify your email',
    text: `Hello ${user.first_name},\n\nYour Kotha21 verification code is: ${code}\n\nIt expires in 10 minutes. If you did not sign up for Kotha21, ignore this email.\n\n— Kotha21`,
    html: `<p>Hello ${escapeHtml(user.first_name)},</p><p>Your Kotha21 verification code is:</p><p style="font-size:28px;letter-spacing:6px"><b>${code}</b></p><p>It expires in 10 minutes. If you did not sign up for Kotha21, ignore this email.</p><p>— Kotha21</p>`,
  };
}

/**
 * options: { env, fetchImpl (tests), createTransport (tests) }
 * Returns { provider: 'resend'|'brevo'|'smtp'|'dev', devMode, sendOtpEmail(user, code) }
 */
function createEmailSender(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const provider = (env.EMAIL_PROVIDER || '').trim().toLowerCase() ||
    (env.BREVO_API_KEY ? 'brevo' : env.RESEND_API_KEY ? 'resend' : env.SMTP_HOST ? 'smtp' : 'dev');
  const devMode = provider === 'dev' &&
    (env.NODE_ENV !== 'production' || env.ALLOW_DEV_OTP === 'true');

  if (provider === 'resend' && !env.RESEND_API_KEY) {
    console.warn('[kotha21] EMAIL_PROVIDER=resend but RESEND_API_KEY is empty; OTP emails will fail.');
  }
  if (provider === 'brevo' && !env.BREVO_API_KEY) {
    console.warn('[kotha21] EMAIL_PROVIDER=brevo but BREVO_API_KEY is empty; OTP emails will fail.');
  }
  if (devMode) {
    console.warn('[kotha21] DEV OTP MODE: no email provider configured, so verification codes are logged and shown in the UI. Never use this for a public site.');
  }

  let mailer = null;
  if (provider === 'smtp') {
    const createTransport = options.createTransport || require('nodemailer').createTransport;
    mailer = createTransport({
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 587),
      secure: env.SMTP_SECURE === 'true' || Number(env.SMTP_PORT || 587) === 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined,
    });
  }

  async function sendViaResend(user, code) {
    const { subject, text, html } = otpMessage(user, code);
    const fromAddress = env.MAIL_FROM || 'onboarding@resend.dev';
    const apiUrl = env.RESEND_API_URL || 'https://api.resend.com/emails';
    const res = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY || ''}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `Kotha21 <${fromAddress}>`,
        to: [user.email],
        subject,
        text,
        html,
      }),
    });
    if (!res.ok) {
      const detail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      throw new Error(`Resend API error ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    return { dev: false, provider };
  }

  async function sendViaBrevo(user, code) {
    const { subject, text, html } = otpMessage(user, code);
    const apiUrl = env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email';
    const res = await fetchImpl(apiUrl, {
      method: 'POST',
      headers: {
        'api-key': env.BREVO_API_KEY || '',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { name: 'Kotha21', email: env.MAIL_FROM || '' },
        to: [{ email: user.email }],
        subject,
        textContent: text,
        htmlContent: html,
      }),
    });
    if (!res.ok) {
      const detail = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
      throw new Error(`Brevo API error ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`);
    }
    return { dev: false, provider };
  }

  async function sendViaSmtp(user, code) {
    const { subject, text, html } = otpMessage(user, code);
    const fromAddress = env.MAIL_FROM || env.SMTP_USER;
    await mailer.sendMail({
      from: `"Kotha21" <${fromAddress}>`,
      to: user.email,
      subject,
      text,
      html,
    });
    return { dev: false, provider };
  }

  async function sendOtpEmail(user, code) {
    if (provider === 'resend') return sendViaResend(user, code);
    if (provider === 'brevo') return sendViaBrevo(user, code);
    if (provider === 'smtp') return sendViaSmtp(user, code);
    console.log(`[kotha21][DEV OTP] Code for ${user.email}: ${code}`);
    return { dev: true, provider };
  }

  return { provider, devMode, sendOtpEmail };
}

module.exports = { createEmailSender, otpMessage, escapeHtml };
