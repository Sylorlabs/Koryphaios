import { describe, expect, mock, test } from 'bun:test';
import type { FreebuffAccountSnapshot } from '@koryphaios/shared';
import type { DevinAccountSnapshot, DevinQuotaWindow } from './devin-account';
import {
  accountResetHintsForProvider,
  devinAccountResetHints,
  freebuffAccountResetHints,
  type UsageLimitAccountDeps,
} from './usage-limit-account';

const window = (over: Partial<DevinQuotaWindow>): DevinQuotaWindow => ({
  remainingPercent: 100,
  resetAtMs: null,
  hidden: false,
  ...over,
});

const devin = (daily?: DevinQuotaWindow, weekly?: DevinQuotaWindow) =>
  ({ dailyQuota: daily, weeklyQuota: weekly }) as DevinAccountSnapshot;

describe('Devin plan quota reset', () => {
  test('the limit clears when the latest exhausted window resets', () => {
    const hints = devinAccountResetHints(
      devin(
        window({ remainingPercent: 0, resetAtMs: 1_800_000_000_000 }),
        window({ remainingPercent: 0, resetAtMs: 1_800_500_000_000 }),
      ),
    );
    expect(hints).toEqual({ accountResetAtUnix: 1_800_500_000 });
  });

  test('a window with quota left, or a hidden window, does not hold the limit', () => {
    expect(
      devinAccountResetHints(
        devin(
          window({ remainingPercent: 40, resetAtMs: 1_800_000_000_000 }),
          window({ remainingPercent: 0, resetAtMs: 1_800_500_000_000, hidden: true }),
        ),
      ),
    ).toEqual({});
  });

  test('an exhausted window with no reset time gives no hint', () => {
    expect(devinAccountResetHints(devin(window({ remainingPercent: 0 })))).toEqual({});
  });
});

describe('Freebuff daily allowance reset', () => {
  const snapshot = (remaining: number, resetsAt: number | null) =>
    ({
      hours: {
        balance: 0,
        daily: { remaining, limit: 100, resetsAt },
        wallet: { balance: 0 },
      },
    }) as unknown as Pick<FreebuffAccountSnapshot, 'hours'>;

  test('a spent daily allowance resets at its stated time', () => {
    expect(freebuffAccountResetHints(snapshot(0, 1_800_000_000_000))).toEqual({
      accountResetAtUnix: 1_800_000_000,
    });
  });

  test('an allowance with hours left gives no hint, and so does an unknown reset', () => {
    expect(freebuffAccountResetHints(snapshot(5, 1_800_000_000_000))).toEqual({});
    expect(freebuffAccountResetHints(snapshot(0, null))).toEqual({});
  });
});

describe('accountResetHintsForProvider', () => {
  test('reads Devin only for the devin provider', async () => {
    const devinSnapshot = devin(
      window({ remainingPercent: 0, resetAtMs: 1_800_000_000_000 }),
    ) as DevinAccountSnapshot;
    const deps: UsageLimitAccountDeps = {
      devin: mock(async () => devinSnapshot),
      freebuffProfileDirs: mock(() => []),
      freebuff: mock(async () => ({}) as FreebuffAccountSnapshot),
    };
    expect(await accountResetHintsForProvider('devin', deps)).toEqual({
      accountResetAtUnix: 1_800_000_000,
    });
    expect(await accountResetHintsForProvider('claude', deps)).toEqual({});
    expect(deps.devin).toHaveBeenCalledTimes(1);
  });

  test('reads Freebuff when exactly one account is discovered', async () => {
    const deps: UsageLimitAccountDeps = {
      devin: mock(async () => devin()) as UsageLimitAccountDeps['devin'],
      freebuffProfileDirs: () => ['/profiles/one'],
      freebuff: mock(
        async () =>
          ({
            hours: {
              balance: 0,
              daily: { remaining: 0, limit: 1, resetsAt: 1_800_000_000_000 },
              wallet: { balance: 0 },
            },
          }) as unknown as FreebuffAccountSnapshot,
      ),
    };
    expect(await accountResetHintsForProvider('freebuff', deps)).toEqual({
      accountResetAtUnix: 1_800_000_000,
    });
    expect(deps.freebuff).toHaveBeenCalledWith('/profiles/one');
  });

  test('several Freebuff accounts are ambiguous, so no hint is taken', async () => {
    const deps: UsageLimitAccountDeps = {
      devin: mock(async () => devin()) as UsageLimitAccountDeps['devin'],
      freebuffProfileDirs: () => ['/a', '/b'],
      freebuff: mock(async () => ({}) as FreebuffAccountSnapshot),
    };
    expect(await accountResetHintsForProvider('freebuff', deps)).toEqual({});
    expect(deps.freebuff).not.toHaveBeenCalled();
  });

  test('a failed account lookup is advisory and yields no hint', async () => {
    const deps: UsageLimitAccountDeps = {
      devin: mock(async () => {
        throw new Error('network down');
      }),
      freebuffProfileDirs: () => [],
      freebuff: mock(async () => ({}) as FreebuffAccountSnapshot),
    };
    expect(await accountResetHintsForProvider('devin', deps)).toEqual({});
  });
});
