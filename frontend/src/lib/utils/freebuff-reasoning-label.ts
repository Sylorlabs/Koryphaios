import { buildReasoningConfigFromLevels } from '@koryphaios/shared';

interface EffortCatalogRow {
  provider: string;
  model: string;
  accountId?: string;
  reasoningLevels?: readonly string[];
}

/** Presentation requires one exact provider/model row with an identified
 * account. Never resolve a bare API alias or choose between account rows. */
export function exactFreebuffEffortLadder(
  provider: string,
  model: string,
  rows: readonly EffortCatalogRow[],
): readonly string[] | undefined {
  if (provider !== 'freebuff' || !model) return undefined;
  const matches = rows.filter((row) => row.provider === provider && row.model === model);
  if (matches.length !== 1) return undefined;
  const match = matches[0];
  if (!match.accountId?.trim() || !match.reasoningLevels?.length) return undefined;
  return match.reasoningLevels;
}

/** Only an offered rung gets its ladder-specific label. A saved/unverified
 * wire value remains readable, without inventing a label or a capability. */
export function freebuffEffortDisplay(level: string, ladder?: readonly string[]) {
  const option = ladder?.includes(level)
    ? buildReasoningConfigFromLevels([...ladder], 'reasoning.effort', 'freebuff')
        ?.options.find((item) => item.value === level)
    : undefined;
  return option
    ? { label: option.label, description: option.description }
    : {
        label: level,
        description: ladder?.length
          ? 'Wire effort; not in the reported model ladder'
          : 'Wire effort; exact account/model ladder unavailable',
      };
}

interface TeamEffortDisplayRow {
  id: string;
  providerKey?: string;
  freebuffReasoningLevels?: readonly string[];
}

/** Pending prompts have only a model reference, not a separate account ID.
 * Only an account-scoped routing ID identifies an account selection. Resolve
 * against current catalog data, never an assumed historical or unscoped ladder. */
export function pendingFreebuffEffortDisplay(
  modelRef: string,
  level: string,
  rows: readonly TeamEffortDisplayRow[],
) {
  if (!modelRef.startsWith('freebuff:')) return undefined;
  if (!modelRef.startsWith('freebuff:freebuff-account:')) return freebuffEffortDisplay(level);
  const matches = rows.filter((row) => row.id === modelRef && row.providerKey === 'freebuff');
  return freebuffEffortDisplay(
    level,
    matches.length === 1 ? matches[0].freebuffReasoningLevels : undefined,
  );
}
