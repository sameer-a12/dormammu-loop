import nodemailer from 'nodemailer';
import { isEmailAddress } from '../../shared/emailAddress.js';
import { PermanentNodeError } from '../../shared/nodeErrors.js';

export const SMTP_TIMEOUTS = Object.freeze({
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
});
const IMPLICIT_TLS_PORT = 465;
const HIDDEN = '***';

export function smtpTransportOptions({ host, port, user, pass }) {
  const secure = port === IMPLICIT_TLS_PORT;
  return {
    host,
    port,
    secure,
    requireTLS: !secure,
    auth: { user, pass },
    ...SMTP_TIMEOUTS,
    logger: false,
    debug: false,
  };
}

export function isPermanentSmtpError(err) {
  const code = err?.responseCode;
  if (!Number.isInteger(code)) return false;
  // 503 = bad sequence of commands: the session was in the wrong state, so a new connection can succeed.
  return code >= 500 && code <= 599 && code !== 503;
}

function secretsOf(auth) {
  const user = typeof auth?.user === 'string' ? auth.user : '';
  const pass = typeof auth?.pass === 'string' ? auth.pass : '';
  if (pass === '') return [];
  const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');
  return [base64(`\u0000${user}\u0000${pass}`), base64(pass), pass];
}

export function hideSecrets(text, secrets) {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join(HIDDEN);
  return out;
}

function toNodeError(err, secrets) {
  const message = `Send Email: ${hideSecrets(err?.message ?? String(err), secrets)}`;
  return isPermanentSmtpError(err) ? new PermanentNodeError(message) : new Error(message);
}

export function createEmailService({ from, transport } = {}) {
  if (!isEmailAddress(from)) throw new TypeError('createEmailService: "from" must be one plain email address');
  if (typeof transport !== 'object' || transport === null) {
    throw new TypeError('createEmailService: "transport" is required');
  }
  const secrets = secretsOf(transport.auth);
  const transporter = nodemailer.createTransport(transport);

  async function send({ to, subject, text, idempotencyKey, signal }) {
    const headers = typeof idempotencyKey === 'string' ? { 'X-Idempotency-Key': idempotencyKey } : {};
    try {
      const info = await transporter.sendMail({ from, to, subject, text, headers, signal });
      return { messageId: info.messageId };
    } catch (err) {
      if (signal?.aborted) throw signal.reason ?? err;
      throw toNodeError(err, secrets);
    }
  }

  return Object.freeze({ send });
}
