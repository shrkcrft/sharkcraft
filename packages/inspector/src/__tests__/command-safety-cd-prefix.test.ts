import { expect, test } from 'bun:test';
import { commandSafetyLevel } from '../command-safety-level.ts';

test('the builder\'s `cd <dir> &&` prefix does not hide what the command does', () => {
  expect(commandSafetyLevel('cd /repo && npm install')).toBe('runs-shell');
  expect(commandSafetyLevel("cd '/my repo' && npm run test -- a.spec.ts")).toBe('runs-shell');
  expect(commandSafetyLevel("cd '/it'\\''s' && shrk gen x")).toBe('writes-source');
  expect(commandSafetyLevel('cd /repo && shrk doctor')).toBe('read-only');
});
