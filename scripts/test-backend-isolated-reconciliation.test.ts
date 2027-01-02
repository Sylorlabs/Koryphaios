import { expect, test } from 'bun:test';
import { classifyBackendTestExit } from './test-backend-isolated';

test('normal process completion preserves exact status', () => {
  expect(classifyBackendTestExit(0, null, false, false)).toEqual({ status: 0, diagnostic: '' });
  expect(classifyBackendTestExit(2, null, false, false).status).toBe(2);
});

test('timeouts and all forced or unexpected termination remain release failures', () => {
  expect(classifyBackendTestExit(null, 'SIGKILL', true, false).diagnostic).toContain(
    'Hard timeout',
  );
  const summary = classifyBackendTestExit(null, 'SIGKILL', false, true);
  expect(summary.status).toBe(1);
  expect(summary.diagnostic).toContain('Not release-green');
  expect(classifyBackendTestExit(0, null, false, true).status).toBe(1);
  expect(classifyBackendTestExit(null, 'SIGTERM', false, false).status).toBe(1);
  expect(classifyBackendTestExit(null, null, false, false).status).toBe(1);
});
