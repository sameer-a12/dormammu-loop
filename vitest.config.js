import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Our backend code runs in Node.js, not in a browser.
    environment: 'node',
    // Only pick up test files from the tests/ folder.
    include: ['tests/**/*.test.js'],
    // DB tests start an in-memory MongoDB in beforeAll. That is fast once the binary
    // is cached, but the very first run may need to download it, so allow up to 60 s.
    hookTimeout: 60_000,
  },
});
