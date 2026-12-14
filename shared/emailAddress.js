export const MAX_EMAIL_LENGTH = 254;
const PART = '[^\\s@<>(),;:"\\\\\\[\\]]+';
const EMAIL_PATTERN = new RegExp(`^${PART}@${PART}\\.${PART}$`);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isEmailAddress(value) {
  return (
    typeof value === 'string' &&
    value.length <= MAX_EMAIL_LENGTH &&
    !CONTROL_CHARS.test(value) &&
    EMAIL_PATTERN.test(value)
  );
}
