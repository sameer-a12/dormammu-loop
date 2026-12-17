export const GROUPS = Object.freeze(['Triggers', 'Logic', 'Integrations', 'Testing']);

export const DRAG_MIME = 'application/x-dormammu-node';

const HTTP_NOTE = 'Calls the local mock API: run "npm run mock" and set ALLOW_LOCAL_HTTP=true in .env.';
const EMAIL_NOTE = 'example.com mail is accepted but never delivered; it still counts against the Brevo daily limit when SMTP is set up.';
const CRON_NOTE = 'Saving creates a real schedule (the default runs once a year, 1 January 09:00).';

function randomSecret(getRandomValues) {
  const bytes = getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const NODE_TYPES = Object.freeze([
  { type: 'manual', label: 'Manual Trigger', group: 'Triggers', isTrigger: true, config: () => ({}) },
  {
    type: 'webhook',
    label: 'Webhook Trigger',
    group: 'Triggers',
    isTrigger: true,
    config: ({ getRandomValues }) => ({ secret: randomSecret(getRandomValues) }),
  },
  { type: 'cron', label: 'Cron Trigger', group: 'Triggers', isTrigger: true, note: CRON_NOTE, config: () => ({ pattern: '0 9 1 1 *' }) },
  { type: 'transform', label: 'Transform', group: 'Logic', config: () => ({ set: { ok: true } }) },
  {
    type: 'conditional',
    label: 'Conditional',
    group: 'Logic',
    branches: Object.freeze(['true', 'false']),
    config: () => ({ path: 'ok', operator: 'eq', value: true }),
  },
  { type: 'merge', label: 'Merge', group: 'Logic', config: () => ({}) },
  { type: 'delay', label: 'Delay', group: 'Logic', config: () => ({ ms: 1000 }) },
  {
    type: 'httpRequest',
    label: 'HTTP Request',
    group: 'Integrations',
    note: HTTP_NOTE,
    config: () => ({ method: 'GET', url: 'http://127.0.0.1:4001/weather?city=Delhi' }),
  },
  {
    type: 'sendEmail',
    label: 'Send Email',
    group: 'Integrations',
    note: EMAIL_NOTE,
    config: () => ({ to: 'ops@example.com', subject: 'Workflow alert' }),
  },
  { type: 'databaseWrite', label: 'Database Write', group: 'Integrations', config: () => ({ table: 'demo' }) },
  { type: 'flaky', label: 'Flaky', group: 'Testing', config: () => ({ failTimes: 1 }) },
].map((entry) => Object.freeze(entry)));

const BY_TYPE = new Map(NODE_TYPES.map((entry) => [entry.type, entry]));

export const TRIGGER_TYPES = Object.freeze(NODE_TYPES.filter((entry) => entry.isTrigger).map((entry) => entry.type));

export const BRANCH_HANDLES = Object.freeze(
  Object.fromEntries(NODE_TYPES.filter((entry) => entry.branches).map((entry) => [entry.type, entry.branches])),
);

export function catalogEntry(type) {
  return BY_TYPE.get(type) ?? null;
}

export function isTriggerType(type) {
  return catalogEntry(type)?.isTrigger === true;
}

export function branchHandlesOf(type) {
  return catalogEntry(type)?.branches ?? null;
}

export function labelOf(type) {
  return catalogEntry(type)?.label ?? type;
}

export function defaultConfig(type, { getRandomValues = (array) => globalThis.crypto.getRandomValues(array) } = {}) {
  const entry = catalogEntry(type);
  if (!entry) throw new TypeError(`unknown node type "${type}"`);
  return entry.config({ getRandomValues });
}
