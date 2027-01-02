import { describe, expect, test } from 'bun:test';
import { activitySince, beginActivity, requestLabel } from './activity';

describe('activity breadcrumbs', () => {
  test('open work is reported until it ends', () => {
    const since = Date.now();
    const end = beginActivity('notes.project-sync');
    expect(activitySince(since).map((entry) => entry.label)).toContain('notes.project-sync');
    end();
    expect(activitySince(since).map((entry) => entry.label)).not.toContain('notes.project-sync');
  });

  test('request labels do not carry ids', () => {
    expect(requestLabel('GET', '/api/messages/sKakdNZpMq05')).toBe('GET /api/messages/:id');
    expect(requestLabel('GET', '/api/v1/notes/graph')).toBe('GET /api/v1/notes/graph');
  });
});
