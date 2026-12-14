import { describe, it, expect } from 'vitest';
import net from 'node:net';
import {
  createEmailService,
  smtpTransportOptions,
  isPermanentSmtpError,
  hideSecrets,
  SMTP_TIMEOUTS,
} from '../server/services/emailService.js';
import { PermanentNodeError, NodeTimeoutError } from '../shared/nodeErrors.js';
import { NODE_TIMEOUT_MS } from '../worker/nodeWorker.js';

const FROM = 'me@example.com';
const MAIL = {
  to: 'ops@example.com',
  subject: 'Heat alert',
  text: JSON.stringify({ city: 'Delhi', temperature: 40 }, null, 2),
  idempotencyKey: 'run1:notify',
};

function capturingTransport() {
  const calls = [];
  const sent = [];
  const transport = {
    name: 'capture',
    version: '1',
    send(mail, callback) {
      calls.push(mail);
      mail.message.build((err, raw) => {
        if (err) return callback(err);
        sent.push({ envelope: mail.message.getEnvelope(), raw: raw.toString('utf8').replace(/\r\n/g, '\n') });
        return callback(null, { messageId: mail.message.messageId() });
      });
    },
  };
  return { calls, sent, transport };
}

function failingTransport(error, auth) {
  return {
    name: 'failing',
    version: '1',
    auth,
    send(_mail, callback) {
      setImmediate(() => callback(error));
    },
  };
}

function smtpError(message, responseCode, code = 'EENVELOPE') {
  return Object.assign(new Error(message), { code, responseCode });
}

async function errorOf(promise) {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err) => err,
  );
}

async function startFakeSmtp({ greet = true, rcptReply = '250 OK' } = {}) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (!greet) return;
    socket.write('220 fake.test ESMTP\r\n');
    let buffer = '';
    let inData = false;
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 fake.test\r\n');
        else if (verb === 'RCPT') socket.write(`${rcptReply}\r\n`);
        else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    transport: {
      host: '127.0.0.1',
      port: server.address().port,
      secure: false,
      ignoreTLS: true,
      connectionTimeout: 500,
      greetingTimeout: 500,
      socketTimeout: 500,
      logger: false,
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  };
}

describe('emailService: SMTP transport options', () => {
  it('the timeouts are 10 s, 10 s and 20 s, all below the 60 s node timeout', () => {
    expect(SMTP_TIMEOUTS).toEqual({ connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 });
    expect(Object.isFrozen(SMTP_TIMEOUTS)).toBe(true);
    expect(SMTP_TIMEOUTS.connectionTimeout + SMTP_TIMEOUTS.socketTimeout).toBeLessThan(NODE_TIMEOUT_MS);
  });

  it('port 587 requires STARTTLS, with the timeouts and logging off', () => {
    expect(smtpTransportOptions({ host: 'smtp-relay.brevo.com', port: 587, user: 'u', pass: 'p' })).toEqual({
      host: 'smtp-relay.brevo.com',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'u', pass: 'p' },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      logger: false,
      debug: false,
    });
  });

  it('port 465 uses TLS from the first byte', () => {
    const options = smtpTransportOptions({ host: 'smtp.example.com', port: 465, user: 'u', pass: 'p' });
    expect(options.secure).toBe(true);
    expect(options.requireTLS).toBe(false);
  });

  it('createEmailService needs one plain from address and a transport', () => {
    expect(() => createEmailService({ transport: { jsonTransport: true } })).toThrow(TypeError);
    expect(() => createEmailService({ from: 'Me <me@example.com>', transport: { jsonTransport: true } })).toThrow(
      'createEmailService: "from" must be one plain email address',
    );
    expect(() => createEmailService({ from: FROM })).toThrow('createEmailService: "transport" is required');
  });
});

describe('emailService: send', () => {
  it('builds one message with from, to, subject, the text body and the X-Idempotency-Key header', async () => {
    const { sent, transport } = capturingTransport();
    const email = createEmailService({ from: FROM, transport });

    const result = await email.send(MAIL);

    expect(result).toEqual({ messageId: expect.stringMatching(/^<.+@.+>$/) });
    expect(sent).toHaveLength(1);
    expect(sent[0].envelope).toEqual({ from: FROM, to: ['ops@example.com'] });
    const [head, body] = sent[0].raw.split('\n\n');
    expect(head).toMatch(/^From: me@example\.com$/m);
    expect(head).toMatch(/^To: ops@example\.com$/m);
    expect(head).toMatch(/^Subject: Heat alert$/m);
    expect(head).toMatch(/^X-Idempotency-Key: run1:notify$/m);
    expect(head).toMatch(new RegExp(`^Message-ID: ${result.messageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    expect(body.trimEnd()).toBe(MAIL.text);
  });

  it('works with the JSON transport used by the tests', async () => {
    const email = createEmailService({ from: FROM, transport: { jsonTransport: true } });
    expect(await email.send(MAIL)).toEqual({ messageId: expect.stringMatching(/^<.+>$/) });
  });

  it('an already-aborted signal fails before anything is sent, with the signal reason', async () => {
    const { calls, sent, transport } = capturingTransport();
    const email = createEmailService({ from: FROM, transport });
    const controller = new AbortController();
    const reason = new NodeTimeoutError(60000);
    controller.abort(reason);

    const err = await errorOf(email.send({ ...MAIL, signal: controller.signal }));

    expect(err).toBe(reason);
    expect(calls).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});

describe('emailService: permanent vs retryable errors', () => {
  it.each([
    [535, true],
    [550, true],
    [554, true],
    [500, true],
    [599, true],
    [503, false],
    [421, false],
    [450, false],
    [451, false],
    [250, false],
  ])('reply code %s is permanent: %s', (responseCode, expected) => {
    expect(isPermanentSmtpError({ responseCode })).toBe(expected);
  });

  it('an error without a reply code (connection, DNS, TLS, timeout) is not permanent', () => {
    expect(isPermanentSmtpError(Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }))).toBe(false);
    expect(isPermanentSmtpError({ responseCode: '550' })).toBe(false);
    expect(isPermanentSmtpError(undefined)).toBe(false);
  });

  it('a 5xx reply becomes a PermanentNodeError with a "Send Email:" message', async () => {
    const failure = smtpError('Invalid login: 535 5.7.8 Authentication failed', 535, 'EAUTH');
    const email = createEmailService({ from: FROM, transport: failingTransport(failure) });

    const err = await errorOf(email.send(MAIL));

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('Send Email: Invalid login: 535 5.7.8 Authentication failed');
  });

  it('503 (bad sequence of commands) is retried, like 4xx replies and errors without a reply', async () => {
    const failures = [
      smtpError('Mail command failed: 503 5.5.1 Bad sequence of commands', 503),
      smtpError('Server closed the connection: 421 4.7.0 Try again later', 421, 'ECONNECTION'),
      Object.assign(new Error('Greeting never received'), { code: 'ETIMEDOUT' }),
    ];
    for (const failure of failures) {
      const email = createEmailService({ from: FROM, transport: failingTransport(failure) });
      const err = await errorOf(email.send(MAIL));
      expect(err).not.toBeInstanceOf(PermanentNodeError);
      expect(err.name).toBe('Error');
      expect(err.retryable).toBeUndefined();
      expect(err.message).toBe(`Send Email: ${failure.message}`);
    }
  });

  it('hides the password, its base64 form and the AUTH PLAIN payload in error messages', async () => {
    const auth = { user: 'login@smtp-brevo.com', pass: 'xsmtpsib-Secret123' };
    const plain = Buffer.from(`\u0000${auth.user}\u0000${auth.pass}`).toString('base64');
    const base64 = Buffer.from(auth.pass).toString('base64');
    const failure = smtpError(`echo ${auth.pass} / ${base64} / ${plain}`, 535, 'EAUTH');
    const email = createEmailService({ from: FROM, transport: failingTransport(failure, auth) });

    const err = await errorOf(email.send(MAIL));

    expect(err.message).toBe('Send Email: echo *** / *** / ***');
  });

  it('hideSecrets replaces every occurrence', () => {
    expect(hideSecrets('a-x-a', ['a'])).toBe('***-x-***');
    expect(hideSecrets('nothing here', [])).toBe('nothing here');
  });
});

describe('emailService: real nodemailer against a fake SMTP server', () => {
  it('550 on RCPT TO is permanent', async () => {
    const smtp = await startFakeSmtp({ rcptReply: '550 5.1.1 no such user' });
    try {
      const email = createEmailService({ from: FROM, transport: smtp.transport });
      const err = await errorOf(email.send(MAIL));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe("Send Email: Can't send mail - all recipients were rejected: 550 5.1.1 no such user");
    } finally {
      await smtp.close();
    }
  });

  it('451 on RCPT TO is retried', async () => {
    const smtp = await startFakeSmtp({ rcptReply: '451 4.3.0 try again later' });
    try {
      const email = createEmailService({ from: FROM, transport: smtp.transport });
      const err = await errorOf(email.send(MAIL));
      expect(err).not.toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe("Send Email: Can't send mail - all recipients were rejected: 451 4.3.0 try again later");
    } finally {
      await smtp.close();
    }
  });

  it('a server that never greets times out and is retried', async () => {
    const smtp = await startFakeSmtp({ greet: false });
    try {
      const email = createEmailService({ from: FROM, transport: smtp.transport });
      const err = await errorOf(email.send(MAIL));
      expect(err).not.toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe('Send Email: Greeting never received');
    } finally {
      await smtp.close();
    }
  });
});
