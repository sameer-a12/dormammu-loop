import { describe, it, expect } from 'vitest';
import { isEmailAddress, MAX_EMAIL_LENGTH } from '../shared/emailAddress.js';

describe('isEmailAddress', () => {
  it.each(['ops@example.com', 'a.b+tag@mail.example.co.in', 'x_y-z@sub.domain.org', 'user@smtp-brevo.com'])(
    'accepts %s',
    (value) => {
      expect(isEmailAddress(value)).toBe(true);
    },
  );

  it.each([
    ['no @', 'example.com'],
    ['no dot in the domain', 'a@localhost'],
    ['two @', 'a@b@c.com'],
    ['a space', 'a b@c.com'],
    ['a display name', 'Ops <ops@example.com>'],
    ['angle brackets only', '<ops@example.com>'],
    ['a comma list', 'a@b.com,c@d.com'],
    ['a semicolon list', 'a@b.com;c@d.com'],
    ['a quoted local part', '"a"@b.com'],
    ['a backslash', 'a\\b@c.com'],
    ['square brackets', 'a@[127.0.0.1]'],
    ['parentheses (comments)', 'a(x)@b.com'],
    ['a colon (group syntax)', 'team:a@b.com'],
    ['CR LF header injection', 'a@b.com\r\nBcc: evil@x.com'],
    ['a line feed', 'a@b.com\nX: y'],
    ['a NUL character', 'a@b.com\u0000'],
    ['a tab', 'a\t@b.com'],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(isEmailAddress(value)).toBe(false);
  });

  it('rejects values that are not strings', () => {
    for (const value of [undefined, null, 42, ['a@b.com'], { to: 'a@b.com' }]) {
      expect(isEmailAddress(value)).toBe(false);
    }
  });

  it('allows at most 254 characters', () => {
    const domain = '@example.com';
    expect(MAX_EMAIL_LENGTH).toBe(254);
    expect(isEmailAddress('a'.repeat(254 - domain.length) + domain)).toBe(true);
    expect(isEmailAddress('a'.repeat(255 - domain.length) + domain)).toBe(false);
  });
});
