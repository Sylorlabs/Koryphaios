<script lang="ts">
  import type { FreebuffAccountSnapshot } from '@koryphaios/shared';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  let {
    account,
    variant = 'full',
  }: { account?: FreebuffAccountSnapshot; variant?: 'full' | 'compact' } = $props();
  const format = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  let balance = $derived(account?.hours);
  // Freebucks are the provider's own unit. Do not convert the account meter to
  // hours at the cheapest model: a repricing moves that divisor too, so a real
  // allowance change looked like no change at all. Model prices are shown per
  // session hour in the picker instead.
  let remainingPercent = $derived(
    balance && balance.daily.limit > 0
      ? Math.min(100, Math.max(0, (balance.daily.remaining / balance.daily.limit) * 100))
      : 0,
  );
</script>

{#if variant === 'compact' && balance}
  <div
    class="flex items-center gap-2 text-[11px]"
    role="meter"
    aria-label="Daily Freebucks remaining"
    aria-valuemin={0}
    aria-valuemax={balance.daily.limit}
    aria-valuenow={balance.daily.remaining}
    title={`${format(balance.daily.remaining)} of ${format(
      balance.daily.limit,
    )} daily Freebucks remaining${account?.status === 'stale' ? ' (stale)' : ''}`}
  >
    <span class="shrink-0 whitespace-nowrap font-mono text-[var(--color-text-secondary)]">
      {format(balance.daily.remaining)}/{format(balance.daily.limit)}
      Freebucks left
    </span>
    {#if balance.daily.limit > 0}
      <div class="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-[var(--color-surface-3)]">
        <div
          class="h-full rounded-full bg-[var(--color-accent)] transition-[width] duration-300"
          style:width={`${remainingPercent}%`}
        ></div>
      </div>
    {/if}
    {#if account?.status === 'stale'}
      <span class="shrink-0 text-[10px] text-[var(--color-text-muted)]">stale</span>
    {/if}
  </div>
{:else if variant === 'compact'}
  {#if account?.note || account}
    <p class="text-[11px] text-[var(--color-text-muted)]">
      {account?.note ?? 'Freebucks unavailable'}
    </p>
  {/if}
{:else}
<section
  aria-label="Freebuff Freebucks"
  class="space-y-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-3 text-[11px]"
>
  <div class="flex items-center justify-between gap-3">
    <span class="font-semibold text-[var(--color-text-secondary)]">Freebucks</span>
    <span class="text-[11px] text-[var(--color-text-muted)]">
      {account?.status === 'fresh'
        ? 'Live account balance'
        : account?.status === 'stale'
          ? 'Last reported balance · stale'
          : 'Balance unavailable'}
    </span>
  </div>
  {#if balance}
    {#if account?.planType ?? account?.planId}
      <div class="flex items-center justify-between">
        <span class="text-[var(--color-text-secondary)]">Plan</span>
        <span class="font-medium text-[var(--color-text-primary)]"
          >{account.planType ?? account.planId}</span
        >
      </div>
    {/if}
    <div class="flex items-center justify-between">
      <span class="text-[var(--color-text-secondary)]">Available Freebucks</span>
      <strong class="font-mono text-[var(--color-accent)]">{format(balance.balance)}</strong>
    </div>
    {#if balance.daily.resetsAt}
      <div class="flex items-center justify-between">
        <span class="text-[var(--color-text-secondary)]">Daily reset</span>
        <span class="font-mono text-[var(--color-text-primary)]"
          >{new Date(balance.daily.resetsAt).toLocaleString()}</span
        >
      </div>
    {/if}
    <div class="flex items-center justify-between">
      <span class="text-[var(--color-text-secondary)]">Daily Freebucks remaining</span>
      <span class="font-mono text-[var(--color-text-primary)]"
        >{format(balance.daily.remaining)} / {format(balance.daily.limit)}</span
      >
    </div>
    {#if balance.daily.limit > 0}
      <div
        role="meter"
        aria-label="Daily Freebucks remaining"
        aria-valuemin={0}
        aria-valuemax={balance.daily.limit}
        aria-valuenow={balance.daily.remaining}
        class="h-2 overflow-hidden rounded-full bg-[var(--color-surface-3)]"
      >
        <div
          class="h-full rounded-full bg-[var(--color-accent)]"
          style:width={`${remainingPercent}%`}
        ></div>
      </div>
    {/if}
    {#if balance.daily.spent !== undefined || balance.daily.streakBonus !== undefined}
      <div class="flex items-center justify-between">
        <span class="text-[var(--color-text-secondary)]">Today’s daily pool</span>
        <span class="font-mono text-[var(--color-text-primary)]">
          {#if balance.daily.spent !== undefined}spent {format(balance.daily.spent)}{/if}{#if balance
            .daily.spent !== undefined &&
          balance.daily.streakBonus !== undefined}
            {' · '}{/if}{#if balance.daily.streakBonus !== undefined}streak +{format(
              balance.daily.streakBonus,
            )}{/if}
        </span>
      </div>
    {/if}
    <div class="flex items-center justify-between">
      <span class="text-[var(--color-text-secondary)]">Wallet Freebucks included</span>
      <span class="font-mono text-[var(--color-text-primary)]">{format(balance.wallet.balance)}</span>
    </div>
    {#if balance.rateLimits && Object.keys(balance.rateLimits).length > 0}
      <details class="rounded-lg border border-[var(--color-border)] p-2">
        <summary class="cursor-pointer text-[var(--color-text-secondary)]">Per-model limits</summary>
        <div class="mt-1.5 space-y-1.5">
          {#each Object.entries(balance.rateLimits) as [modelId, limit] (modelId)}
            {@const displayModel = formatModelDisplayName(modelId, { provider: 'freebuff' })}
            <div class="text-[10px] leading-tight">
              <div class="truncate font-mono text-[var(--color-text-primary)]" title={displayModel}>
                {displayModel}
              </div>
              <div class="text-[var(--color-text-muted)]">
                {#each Object.entries(limit.values).slice(0, 8) as [field, value] (field)}
                  {field}: {format(value)}{' '}
                {/each}
                {#each Object.entries(limit.labels ?? {}) as [field, value] (field)}
                  {field}: {value}{' '}
                {/each}
                {#if limit.resetsAt}
                  · resets {new Date(limit.resetsAt).toLocaleString()}
                {/if}
              </div>
            </div>
          {/each}
        </div>
      </details>
    {/if}
    {#if balance.claimableGrantHours !== undefined}
      <div class="flex items-center justify-between">
        <span class="text-[var(--color-text-secondary)]">Claimable earned Freebucks</span>
        <span class="font-mono text-[var(--color-text-primary)]"
          >{format(balance.claimableGrantHours)}</span
        >
      </div>
    {/if}
    {#if balance.quotaExempt}
      <p class="text-[11px] text-[var(--color-text-muted)]">
        This account is exempt from Freebucks quota enforcement.
      </p>
    {/if}
    {#if account?.updatedAt}
      <p class="text-[11px] text-[var(--color-text-muted)]">
        Reported {new Date(account.updatedAt).toLocaleString()}. Provider-reported Freebucks; the
        daily pool and wallet are shown as the account sends them.
      </p>
    {/if}
  {/if}
  {#if account?.note || !account}
    <p class="text-[11px] text-[var(--color-text-muted)]">
      {account?.note ?? 'Refresh billing to retrieve this CLI account’s Freebucks balance.'}
    </p>
  {/if}
</section>
{/if}
