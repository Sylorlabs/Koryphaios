import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import FreebuffBalance from './FreebuffBalance.svelte';

afterEach(cleanup);
it('shows the account meter in the provider Freebucks units', () => {
  render(FreebuffBalance, {
    account: {
      source: 'freebuff-account',
      status: 'fresh',
      updatedAt: 1_790_000_000_000,
      planType: 'Starter',
      hours: {
        balance: 175,
        daily: {
          remaining: 150,
          limit: 200,
          resetsAt: 1_791_000_000_000,
          spent: 50,
          streakBonus: 15,
        },
        wallet: { balance: 25 },
        claimableGrantHours: 10,
        prices: { 'm-free': 5, 'm-premium': 50 },
      },
    },
  });
  expect(screen.getByText('Live account balance')).toBeTruthy();
  expect(screen.getByText('Available Freebucks')).toBeTruthy();
  expect(screen.getByText('Daily Freebucks remaining')).toBeTruthy();
  expect(screen.getByText('175')).toBeTruthy();
  expect(screen.getByText('150 / 200')).toBeTruthy();
  expect(screen.getByText('25')).toBeTruthy();
  expect(screen.getByText('10')).toBeTruthy();
  expect(screen.getByText('spent 50 · streak +15')).toBeTruthy();
  expect(screen.getByRole('meter').getAttribute('aria-valuenow')).toBe('150');
  expect(screen.getByText('Daily reset')).toBeTruthy();
  expect(screen.queryByText(/hours/)).toBeNull();
});
it('shows stale values explicitly and preserves a real zero balance', () => {
  render(FreebuffBalance, {
    account: {
      source: 'freebuff-account',
      status: 'stale',
      note: 'Refresh failed',
      hours: {
        balance: 0,
        daily: { remaining: 0, limit: 150, resetsAt: null },
        wallet: { balance: 0 },
        prices: { 'm-free': 5 },
      },
    },
  });
  expect(screen.getByText('Last reported balance · stale')).toBeTruthy();
  expect(screen.getByText('Refresh failed')).toBeTruthy();
  expect(screen.getByText('0 / 150')).toBeTruthy();
});
it('keeps the provider Freebucks even when a rate table is present', () => {
  render(FreebuffBalance, {
    account: {
      source: 'freebuff-account',
      status: 'fresh',
      planId: 'free',
      hours: {
        balance: 60,
        daily: { remaining: 0, limit: 150, resetsAt: null },
        wallet: { balance: 60 },
        prices: { 'm-free': 5 },
      },
    },
  });
  expect(screen.getByText('Available Freebucks')).toBeTruthy();
  expect(screen.getByText('Daily Freebucks remaining')).toBeTruthy();
  expect(screen.getByText('0 / 150')).toBeTruthy();
  expect(screen.queryByText(/Available hours/)).toBeNull();
  expect(screen.getByText('free')).toBeTruthy();
});
it('renders provider-reported per-model limits without inventing labels', () => {
  render(FreebuffBalance, {
    account: {
      source: 'freebuff-account',
      status: 'fresh',
      hours: {
        balance: 60,
        daily: { remaining: 60, limit: 150, resetsAt: null },
        wallet: { balance: 0 },
        rateLimits: {
          'm-fixture': { values: { limit: 40, remaining: 12 }, resetsAt: null },
        },
      },
    },
  });
  expect(screen.getByText('Per-model limits')).toBeTruthy();
  expect(screen.getByText('m-fixture')).toBeTruthy();
  expect(screen.getByText(/limit: 40/)).toBeTruthy();
  expect(screen.getByText(/remaining: 12/)).toBeTruthy();
});
it('does not display an invented zero when the account probe fails', () => {
  render(FreebuffBalance, {
    account: { source: 'freebuff-account', status: 'unavailable', note: 'CLI login required' },
  });
  expect(screen.getByText('Balance unavailable')).toBeTruthy();
  expect(screen.getByText('CLI login required')).toBeTruthy();
  expect(screen.queryByRole('meter')).toBeNull();
  expect(screen.queryByText('0')).toBeNull();
});
