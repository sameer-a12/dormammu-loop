import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Our backend code runs in Node.js, not in a browser.
    environment: 'node',
    // Only pick up test files from the tests/ folder.
    include: ['tests/**/*.test.js'],
  },
});
