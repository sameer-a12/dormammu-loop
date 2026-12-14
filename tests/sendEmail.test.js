import { describe, it, expect, vi } from 'vitest';
import { sendEmail, MAX_SUBJECT_LENGTH, MAX_BODY_BYTES } from '../shared/executors/sendEmail.js';
import { executors } from '../shared/executors/index.js';
import { PermanentNodeError } from '../shared/nodeErrors.js';

const TO = 'ops@example.com';

function fakeEmail(answer = { messageId: '<m1@example.com>' }) {
  return {
    send: vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  };
}

function contextWith(email, extra = {}) {
  return {
    email,
    runId: 'run1',
    nodeId: 'notify',
    idempotencyKey: 'run1:notify',
    signal: new AbortController().signal,
    ...extra,
  };
}

async function errorOf(promise) {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err) => err,
  );
}

const SUBJECT_TEXT = `"subject" must be a string of 1-200 characters, not only spaces`;
const SUBJECT_CONTROL = '"subject" must not contain line breaks or other control characters';

describe('sendEmail: registry', () => {
  it('is registered as the node type sendEmail', () => {
    expect(executors.sendEmail).toBe(sendEmail);
  });

  it('the subject limit is 200 characters and the body limit 256 KB', () => {
    expect(MAX_SUBJECT_LENGTH).toBe(200);
    expect(MAX_BODY_BYTES).toBe(262144);
  });
});

describe('sendEmail: validateConfig', () => {
  it('accepts a fixed to or a toPath, with other keys such as retries', () => {
    expect(sendEmail.validateConfig({ to: TO, subject: 'Heat alert' })).toEqual([]);
    expect(sendEmail.validateConfig({ toPath: 'customer.email', subject: 'Order received', retries: 2 })).toEqual([]);
    expect(sendEmail.validateConfig({ to: TO, subject: 'x'.repeat(200) })).toEqual([]);
  });

  it('rejects a config that is not an object', () => {
    expect(sendEmail.validateConfig(null)).toEqual(['config must be an object']);
    expect(sendEmail.validateConfig([TO])).toEqual(['config must be an object']);
  });

  it('needs exactly one of to and toPath', () => {
    expect(sendEmail.validateConfig({ subject: 'Hi' })).toEqual(['config needs "to" or "toPath"']);
    expect(sendEmail.validateConfig({ to: TO, toPath: 'email', subject: 'Hi' })).toEqual([
      '"to" and "toPath" can\'t both be set',
    ]);
  });

  it.each([
    ['a display name', 'Ops <ops@example.com>'],
    ['a list', 'a@b.com,c@d.com'],
    ['a header injection', 'a@b.com\nBcc: evil@x.com'],
    ['not a string', 42],
    ['an empty string', ''],
  ])('rejects to with %s', (_label, to) => {
    expect(sendEmail.validateConfig({ to, subject: 'Hi' })).toEqual(['"to" must be one plain email address']);
  });

  it('toPath must be a non-empty dot path', () => {
    for (const toPath of ['', 'a..b', 3, null]) {
      expect(sendEmail.validateConfig({ toPath, subject: 'Hi' })).toEqual(['"toPath" must be a non-empty dot path']);
    }
  });

  it('subject must be a string of 1-200 characters that is not only spaces', () => {
    for (const subject of [undefined, 42, '', '   ', 'x'.repeat(201)]) {
      expect(sendEmail.validateConfig({ to: TO, subject })).toEqual([SUBJECT_TEXT]);
    }
  });

  it.each([
    ['CR LF header injection', 'Hi\r\nBcc: evil@x.com'],
    ['a line feed', 'Hi\nthere'],
    ['a tab', 'Hi\tthere'],
    ['a NUL character', 'Hi\u0000'],
    ['DEL', 'Hi\u007f'],
  ])('rejects a subject with %s', (_label, subject) => {
    expect(sendEmail.validateConfig({ to: TO, subject })).toEqual([SUBJECT_CONTROL]);
  });

  it('lists every problem at once', () => {
    expect(sendEmail.validateConfig({ to: 'nope', toPath: '', subject: '\n' })).toEqual([
      '"to" and "toPath" can\'t both be set',
      '"to" must be one plain email address',
      '"toPath" must be a non-empty dot path',
      SUBJECT_TEXT,
      SUBJECT_CONTROL,
    ]);
  });
});

describe('sendEmail: execute', () => {
  it('a bad config at run time is a PermanentNodeError and nothing is sent', async () => {
    const email = fakeEmail();
    const err = await errorOf(sendEmail.execute({}, { to: TO, subject: 'Hi\r\nBcc: x@y.com' }, contextWith(email)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe(`Send Email: invalid config: ${SUBJECT_CONTROL}`);
    expect(email.send).not.toHaveBeenCalled();
  });

  it('no email service in the context is a PermanentNodeError', async () => {
    for (const email of [undefined, {}, { send: 'no' }]) {
      const err = await errorOf(sendEmail.execute({}, { to: TO, subject: 'Hi' }, contextWith(email)));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe('Send Email: no email service configured');
    }
  });

  it('sends the input as readable JSON with the idempotency key and the node signal', async () => {
    const email = fakeEmail();
    const context = contextWith(email);
    const input = { city: 'Delhi', temperature: 40 };

    const output = await sendEmail.execute(input, { to: TO, subject: 'Heat alert' }, context);

    expect(output).toEqual({ to: TO, subject: 'Heat alert', messageId: '<m1@example.com>' });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0]).toEqual({
      to: TO,
      subject: 'Heat alert',
      text: '{\n  "city": "Delhi",\n  "temperature": 40\n}',
      idempotencyKey: 'run1:notify',
      signal: context.signal,
    });
  });

  it('a null input becomes the body "null"', async () => {
    const email = fakeEmail();
    await sendEmail.execute(null, { to: TO, subject: 'Hi' }, contextWith(email));
    expect(email.send.mock.calls[0][0].text).toBe('null');
  });

  it('toPath reads the address from the input', async () => {
    const email = fakeEmail();
    const input = { orderId: 'A1', customer: { email: 'me@example.com' } };

    const output = await sendEmail.execute(input, { toPath: 'customer.email', subject: 'Order received' }, contextWith(email));

    expect(email.send.mock.calls[0][0].to).toBe('me@example.com');
    expect(output.to).toBe('me@example.com');
  });

  it('a missing toPath value is a PermanentNodeError and nothing is sent', async () => {
    const email = fakeEmail();
    const err = await errorOf(
      sendEmail.execute({ customer: {} }, { toPath: 'customer.email', subject: 'Hi' }, contextWith(email)),
    );
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Send Email: no value at "customer.email" in input');
    expect(email.send).not.toHaveBeenCalled();
  });

  it('a toPath value that is not one plain address is a PermanentNodeError that does not show the value', async () => {
    for (const value of ['secret-person@example', 'a@b.com\r\nBcc: evil@x.com', 'a@b.com,c@d.com', 42, null]) {
      const email = fakeEmail();
      const err = await errorOf(sendEmail.execute({ email: value }, { toPath: 'email', subject: 'Hi' }, contextWith(email)));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe('Send Email: value at "email" is not one plain email address');
      expect(email.send).not.toHaveBeenCalled();
    }
  });

  it('the body cap counts bytes, not characters: non-ASCII text just under and just over 256 KB', async () => {
    const overhead = Buffer.byteLength(JSON.stringify({ t: '' }, null, 2));
    const count = Math.floor((MAX_BODY_BYTES - overhead) / 2);
    const under = { t: 'ë'.repeat(count) };
    const over = { t: 'ë'.repeat(count + 1) };
    expect(Buffer.byteLength(JSON.stringify(under, null, 2))).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(Buffer.byteLength(JSON.stringify(over, null, 2))).toBeGreaterThan(MAX_BODY_BYTES);
    expect(JSON.stringify(over, null, 2).length).toBeLessThan(MAX_BODY_BYTES);

    const email = fakeEmail();
    await sendEmail.execute(under, { to: TO, subject: 'Hi' }, contextWith(email));
    expect(email.send).toHaveBeenCalledTimes(1);

    const err = await errorOf(sendEmail.execute(over, { to: TO, subject: 'Hi' }, contextWith(email)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Send Email: body too large (max 262144 bytes)');
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('errors from the email service are passed on unchanged, keeping retryable', async () => {
    for (const failure of [new PermanentNodeError('Send Email: Invalid login: 535'), new Error('Send Email: Greeting never received')]) {
      const err = await errorOf(sendEmail.execute({}, { to: TO, subject: 'Hi' }, contextWith(fakeEmail(failure))));
      expect(err).toBe(failure);
    }
  });
});
