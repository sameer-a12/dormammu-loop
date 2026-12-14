import { beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRecordService } from '../../server/services/recordService.js';
import { createEmailService } from '../../server/services/emailService.js';
import { createHttpClient } from '../../server/services/httpClient.js';
import { startMockApi } from '../mock/mockApi.js';

export const TEST_EMAIL_FROM = 'demo@example.com';
export const FIXTURE_MOCK_URL = 'http://127.0.0.1:4001';

export function loadFixture(name, { mockUrl } = {}) {
  const text = readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
  return JSON.parse(mockUrl ? text.replaceAll(FIXTURE_MOCK_URL, mockUrl) : text);
}

export function useMockApi() {
  const ctx = {};
  beforeAll(async () => {
    const mock = await startMockApi({ port: 0 });
    ctx.url = mock.url;
    ctx.close = mock.close;
  });
  afterAll(async () => {
    await ctx.close?.();
  });
  return ctx;
}

export function countingEmail() {
  const real = createEmailService({ from: TEST_EMAIL_FROM, transport: { jsonTransport: true } });
  const sends = [];
  return {
    sends,
    async send(args) {
      const result = await real.send(args);
      sends.push({ to: args.to, subject: args.subject, text: args.text, idempotencyKey: args.idempotencyKey });
      return result;
    },
  };
}

export function fakeDb() {
  const rows = new Map();
  const writes = [];
  return {
    rows,
    writes,
    async writeRecord({ runId, nodeId, table, data }) {
      const key = `${runId}:${nodeId}`;
      const created = !rows.has(key);
      rows.set(key, { table, data });
      writes.push(key);
      return { created };
    },
  };
}

export function testServices() {
  return {
    db: createRecordService(),
    http: createHttpClient({ allowLocalHttp: true }),
    email: countingEmail(),
  };
}
