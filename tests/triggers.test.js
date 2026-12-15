import { describe, it, expect } from 'vitest';
import { triggers } from '../shared/triggers/index.js';
import { webhook, MIN_SECRET_LENGTH, MAX_SECRET_LENGTH } from '../shared/triggers/webhook.js';
import { cron, CRON_FIELDS } from '../shared/triggers/cron.js';

const GOOD_SECRET = 'a1b2c3d4e5f6a7b8c9d0e1f2';

describe('trigger registry', () => {
  it('has manual, webhook and cron', () => {
    expect(Object.keys(triggers)).toEqual(['manual', 'webhook', 'cron']);
    expect(Object.isFrozen(triggers)).toBe(true);
  });

  it.each(['manual', 'webhook', 'cron'])('%s: start passes the payload through, or {} when there is none', (type) => {
    const payload = { a: 1, nested: { b: [2, 3] } };
    expect(triggers[type].start(payload)).toBe(payload);
    expect(triggers[type].start(undefined)).toEqual({});
    expect(triggers[type].start(null)).toEqual({});
  });
});

describe('webhook: validateConfig', () => {
  it('accepts a secret of printable ASCII without spaces', () => {
    expect(webhook.validateConfig({ secret: GOOD_SECRET })).toEqual([]);
    expect(webhook.validateConfig({ secret: '!#$%&()*+,-./:;<=>?@[]^_`{|}~xyz' })).toEqual([]);
  });

  it(`accepts exactly ${MIN_SECRET_LENGTH} and exactly ${MAX_SECRET_LENGTH} characters`, () => {
    expect(webhook.validateConfig({ secret: 'x'.repeat(MIN_SECRET_LENGTH) })).toEqual([]);
    expect(webhook.validateConfig({ secret: 'x'.repeat(MAX_SECRET_LENGTH) })).toEqual([]);
  });

  it('allows other keys such as retries', () => {
    expect(webhook.validateConfig({ secret: GOOD_SECRET, retries: 2 })).toEqual([]);
  });

  it.each([
    [undefined, 'config must be an object with a "secret"'],
    [null, 'config must be an object with a "secret"'],
    [[], 'config must be an object with a "secret"'],
    ['a-secret-string-here', 'config must be an object with a "secret"'],
    [42, 'config must be an object with a "secret"'],
  ])('config %j: a clear problem, no crash', (config, problem) => {
    expect(webhook.validateConfig(config)).toEqual([problem]);
  });

  it('requires a secret', () => {
    expect(webhook.validateConfig({})).toEqual(['config.secret is required']);
    expect(webhook.validateConfig({ secret: null })).toEqual(['config.secret is required']);
  });

  it.each([1234, true, ['x'.repeat(20)], { s: 'x'.repeat(20) }])(
    'rejects a secret that is not a string (%j)',
    (secret) => {
      expect(webhook.validateConfig({ secret })).toEqual(['config.secret must be a string']);
    },
  );

  it.each([
    ['empty', ''],
    ['too short', 'x'.repeat(MIN_SECRET_LENGTH - 1)],
    ['too long', 'x'.repeat(MAX_SECRET_LENGTH + 1)],
  ])('rejects a secret that is %s', (_, secret) => {
    expect(webhook.validateConfig({ secret })).toEqual([
      `config.secret must be ${MIN_SECRET_LENGTH} to ${MAX_SECRET_LENGTH} characters long`,
    ]);
  });

  it.each([
    ['a space', 'secret with spaces'],
    ['a tab', 'secret\twith-tab-x'],
    ['a newline', 'secret\nwith-newline'],
    ['a NUL', 'secret\u0000with-nul-x'],
    ['DEL', 'secret\u007fwith-del-x'],
    ['a non-ASCII letter', 'sécret-with-accent'],
    ['an emoji', 'secret-with-emoji-🔑'],
  ])('rejects a secret with %s', (_, secret) => {
    expect(webhook.validateConfig({ secret })).toEqual([
      'config.secret must use printable ASCII characters only, with no spaces',
    ]);
  });

  it('lists both problems at once', () => {
    expect(webhook.validateConfig({ secret: 'short pw' })).toEqual([
      `config.secret must be ${MIN_SECRET_LENGTH} to ${MAX_SECRET_LENGTH} characters long`,
      'config.secret must use printable ASCII characters only, with no spaces',
    ]);
  });

  it.each([
    'Sh0rtS3cr3t',
    'has a space but long enough',
    'x'.repeat(MAX_SECRET_LENGTH) + 'TAIL-MARKER',
    'naïve-but-long-enough-secret',
  ])('never shows the secret in an error (%s)', (secret) => {
    const problems = webhook.validateConfig({ secret });
    expect(problems.length).toBeGreaterThan(0);
    for (const problem of problems) {
      expect(problem).not.toContain(secret);
      expect(problem).not.toContain(secret.slice(0, 8));
    }
  });
});

describe('cron: validateConfig', () => {
  it.each([
    '*/5 * * * *',
    '0 9 * * 1-5',
    '0 9 * * mon-fri',
    '0 9 * * THU',
    '0 9 1 jan,jul *',
    '0 0 L * *',
    '0 0 * * 1#2',
    '0 9 * * ?',
    '  */5   *  * * *  ',
  ])('accepts %j', (pattern) => {
    expect(cron.validateConfig({ pattern })).toEqual([]);
  });

  it('allows other keys such as retries', () => {
    expect(cron.validateConfig({ pattern: '* * * * *', retries: 0 })).toEqual([]);
  });

  it.each([
    [undefined, 'config must be an object with a "pattern"'],
    [null, 'config must be an object with a "pattern"'],
    [[], 'config must be an object with a "pattern"'],
    ['* * * * *', 'config must be an object with a "pattern"'],
    [7, 'config must be an object with a "pattern"'],
  ])('config %j: a clear problem, no crash', (config, problem) => {
    expect(cron.validateConfig(config)).toEqual([problem]);
  });

  it('requires a pattern', () => {
    expect(cron.validateConfig({})).toEqual(['config.pattern is required']);
    expect(cron.validateConfig({ pattern: null })).toEqual(['config.pattern is required']);
  });

  it.each([5, true, ['* * * * *']])('rejects a pattern that is not a string (%j)', (pattern) => {
    expect(cron.validateConfig({ pattern })).toEqual(['config.pattern must be a string']);
  });

  it.each([
    ['', 0],
    ['   ', 0],
    ['*', 1],
    ['@daily', 1],
    ['@secondly', 1],
    ['0 9 * *', 4],
    ['* * * * * *', 6],
    ['1 2 3 4 5 6 7', 7],
  ])('rejects %j: it has %i fields, not 5 (the parser would fill in the rest)', (pattern, count) => {
    expect(cron.validateConfig({ pattern })).toEqual([
      `config.pattern must have exactly ${CRON_FIELDS} fields (minute hour day-of-month month day-of-week), got ${count}`,
    ]);
  });

  it.each(['H * * * *', 'H/5 * * * *', 'H(0-29) * * * *', 'h * * * *', '0 H * * *', '0 0 * * THUH', '0 0 * * H'])(
    'rejects the hashed pattern %j',
    (pattern) => {
      expect(cron.validateConfig({ pattern })).toEqual([
        'config.pattern must not use hashed values ("H"), because they change on every tick',
      ]);
    },
  );

  it.each([
    ['61 * * * *', /Constraint error, got value 61 expected range 0-59/],
    ['0 0 30 2 *', /Invalid explicit day of month definition/],
    ['a b c d e', /Invalid characters/],
    ['5-1 * * * *', /Invalid range/],
    ['*/0 * * * *', /cannot repeat at every 0 time/],
  ])('rejects %j with the parser message', (pattern, message) => {
    const problems = cron.validateConfig({ pattern });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^config\.pattern is not a valid cron pattern: /);
    expect(problems[0]).toMatch(message);
  });

  it('accepts a plain object payload', () => {
    expect(cron.validateConfig({ pattern: '* * * * *', payload: { report: 'daily', n: [1, 2] } })).toEqual([]);
    expect(cron.validateConfig({ pattern: '* * * * *', payload: {} })).toEqual([]);
  });

  it.each([null, [], 'text', 3, true])('rejects a payload that is not an object (%j)', (payload) => {
    expect(cron.validateConfig({ pattern: '* * * * *', payload })).toEqual(['config.payload must be an object']);
  });

  it('runs the JSON data check on the payload', () => {
    expect(cron.validateConfig({ pattern: '* * * * *', payload: { $where: 1, 'a.b': 2 } })).toEqual([
      'config.payload: key "$where" must not start with "$"',
      'config.payload: key "a.b" must not contain "."',
    ]);
  });

  it('lists pattern and payload problems together', () => {
    expect(cron.validateConfig({ pattern: '*', payload: [] })).toEqual([
      `config.pattern must have exactly ${CRON_FIELDS} fields (minute hour day-of-month month day-of-week), got 1`,
      'config.payload must be an object',
    ]);
  });
});
