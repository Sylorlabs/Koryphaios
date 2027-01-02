import { describe, expect, it } from 'vitest';
import {
  formatInterval,
  parseScheduleRow,
  scheduleCadenceLabel,
  scheduleKindLabel,
  scheduleTargetLabel,
} from './schedule-format';

describe('schedule labels', () => {
  it('names every kind the backend stores, including weekdays', () => {
    expect(scheduleKindLabel({ kind: 'interval', intervalMs: 60_000 })).toBe('Interval');
    expect(scheduleKindLabel({ kind: 'daily', time: '09:00' })).toBe('Daily');
    expect(scheduleKindLabel({ kind: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] })).toBe(
      'Weekdays',
    );
    expect(scheduleKindLabel({ kind: 'daily', time: '09:00', weekdays: [0, 6] })).toBe('Weekly');
    expect(scheduleKindLabel({ kind: 'cron', expression: '0 9 * * 1' })).toBe('Cron');
    expect(scheduleKindLabel({ kind: 'once', at: 0 })).toBe('Once');
  });

  it('describes the cadence', () => {
    expect(scheduleCadenceLabel({ kind: 'interval', intervalMs: 900_000 })).toBe(
      'Every 15 minutes',
    );
    expect(scheduleCadenceLabel({ kind: 'interval', intervalMs: 3_600_000 })).toBe('Every hour');
    expect(
      scheduleCadenceLabel({ kind: 'daily', time: '09:30', weekdays: [1, 2, 3, 4, 5] }),
    ).toMatch(/^Weekdays at /);
    expect(scheduleCadenceLabel({ kind: 'daily', time: '09:30', weekdays: [0, 6] })).toMatch(
      /^Sun, Sat at /,
    );
    expect(scheduleCadenceLabel({ kind: 'cron', expression: '*/5 * * * *' })).toBe(
      'Cron */5 * * * *',
    );
    expect(formatInterval(90_000)).toBe('90 seconds');
  });

  it('labels targets', () => {
    expect(scheduleTargetLabel('same_chat')).toBe('This chat');
    expect(scheduleTargetLabel('new_chat')).toBe('New chat each run');
  });

  it('parses the route row and drops malformed ones', () => {
    expect(
      parseScheduleRow({
        id: 's1',
        sessionId: 'a',
        target: 'new_chat',
        schedule: { kind: 'once', at: 5 },
        prompt: 'Ping',
        status: 'completed',
        nextRunAt: 5,
        lastRunAt: 5,
        lastChatId: 'c',
        runCount: 1,
        createdAt: 1,
      }),
    ).toMatchObject({ id: 's1', target: 'new_chat', status: 'completed', lastChatId: 'c' });
    expect(parseScheduleRow({ id: 's1', sessionId: 'a', schedule: { kind: 'weird' } })).toBeNull();
    expect(parseScheduleRow(null)).toBeNull();
  });
});
