import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Project root = one folder up from tests/
const root = fileURLToPath(new URL('..', import.meta.url));

describe('Milestone 0: project setup', () => {
  it('runs the test runner', () => {
    expect(1 + 1).toBe(2);
  });

  it.each(['shared', 'server', 'worker', 'tests/fixtures'])(
    'has the %s folder',
    (folder) => {
      const fullPath = path.join(root, folder);
      expect(existsSync(fullPath)).toBe(true);
      expect(statSync(fullPath).isDirectory()).toBe(true);
    },
  );

  it('has a .env.example file', () => {
    expect(existsSync(path.join(root, '.env.example'))).toBe(true);
  });

  it('keeps .env out of Git but allows .env.example', () => {
    const lines = readFileSync(path.join(root, '.gitignore'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim());
    expect(lines).toContain('.env');
    expect(lines).toContain('!.env.example');
  });
});
