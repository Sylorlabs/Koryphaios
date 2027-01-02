import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accountCatalogModels,
  FreebuffProvider,
  type FreebuffProviderDependencies,
} from '../freebuff-cli';
import { FREEBUFF_CLI_DEFAULT_MODEL_ID } from '../freebuff-bundled-catalog';
import type { FreebuffAccountCatalog } from '../freebuff-model-catalog';

// The account catalog is the ONLY source of real Freebuff picker models. A
// transient read failure used to replace the picker with the bundled
// CLI-default sentinel, which made every saved `freebuff/catalog-*` selection
// "no longer available" and refused every turn until a manual refresh.

const temporary: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const CATALOG_KEY = 'm-096e75164d';

function fixture(
  options: {
    accountCatalog?: () => Promise<FreebuffAccountCatalog>;
    bundledCatalog?: () => Promise<{
      cliVersion: string;
      selectionMode: 'cli-managed';
      models: Array<{ id: string; name: string; multimodal: boolean }>;
    }>;
  } = {},
) {
  const profileDir = mkdtempSync(join(tmpdir(), 'freebuff-refresh-'));
  temporary.push(profileDir);
  writeFileSync(
    join(profileDir, 'credentials.json'),
    JSON.stringify({
      default: {
        authToken: 'synthetic-plaintext-fixture-token',
        fingerprintId: 'synthetic-fixture',
      },
    }),
    { mode: 0o600 },
  );
  const binary = join(profileDir, 'freebuff');
  writeFileSync(binary, 'fixture', { mode: 0o700 });
  const account = {
    id: 'cli:freebuff:fixture',
    label: 'Fixture',
    profileDir,
    authToken: 'synthetic-plaintext-fixture-token',
    fingerprintId: 'synthetic-fixture',
  };
  let accountCalls = 0;
  const dependencies: Partial<FreebuffProviderDependencies> = {
    discoverAccounts: () => [account],
    refreshAccountSnapshot: async () => ({ source: 'freebuff-account', status: 'unavailable' }),
    findBinary: () => binary,
    discoverCatalog: async () =>
      options.bundledCatalog
        ? options.bundledCatalog()
        : {
            cliVersion: '0.2.12',
            selectionMode: 'cli-managed' as const,
            models: [
              {
                id: FREEBUFF_CLI_DEFAULT_MODEL_ID,
                name: 'Freebuff CLI default',
                multimodal: false,
              },
            ],
          },
    discoverAccountCatalog: async () => {
      accountCalls += 1;
      if (options.accountCatalog) return options.accountCatalog();
      return {
        models: [
          {
            id: `freebuff/catalog-${CATALOG_KEY}`,
            name: 'Fixture catalog model',
            handle: 'opaque-fixture-handle',
            multimodal: true,
            reasoningLevels: ['high'],
          },
        ],
        refreshAt: Date.now() + 60_000,
      };
    },
    runtimeStatus: () => ({ available: true, kind: 'docker', version: '0.2.12' }),
    refreshRuntimeStatus: async () => ({
      available: true,
      kind: 'docker' as const,
      version: '0.2.12',
    }),
    scheduleRuntimeUpdate: () => {},
  };
  return { profileDir, deps: dependencies, accountCalls: () => accountCalls };
}

describe('Freebuff account catalog resilience', () => {
  it('keeps the last successful account models when a refresh fails', async () => {
    let fail = false;
    const { deps } = fixture({
      accountCatalog: async () => {
        if (fail) throw new Error('synthetic account catalog failure');
        return {
          models: [
            {
              id: `freebuff/catalog-${CATALOG_KEY}`,
              name: 'Fixture catalog model',
              handle: 'opaque-fixture-handle',
              multimodal: true,
            },
          ],
          refreshAt: Date.now() + 60_000,
        };
      },
    });
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    const first = await provider.refreshModels(true);
    expect(first.map((model) => model.apiModelId)).toContain(`freebuff/catalog-${CATALOG_KEY}`);

    fail = true;
    const second = await provider.refreshModels(true);
    // The real model survives; the picker never collapses to the CLI default.
    expect(second.map((model) => model.apiModelId)).toContain(`freebuff/catalog-${CATALOG_KEY}`);
    expect(second.map((model) => model.apiModelId)).toContain(FREEBUFF_CLI_DEFAULT_MODEL_ID);
    expect(provider.getModelDiscoveryError()).toContain('last successful account catalog');
  });

  it('does not blank the model list when only the credentials file changes', async () => {
    const { deps, profileDir } = fixture();
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    await provider.refreshModels(true);
    expect(provider.listModels().length).toBeGreaterThan(1);

    // The CLI rotates its token in place: same binary, new credentials mtime.
    const credentials = join(profileDir, 'credentials.json');
    const future = new Date(Date.now() + 5_000);
    utimesSync(credentials, future, future);

    // The reload runs in the background; the already-proven menu stays visible
    // so a status read mid-reload cannot report the saved model as gone.
    expect(provider.listModels().map((model) => model.apiModelId)).toContain(
      `freebuff/catalog-${CATALOG_KEY}`,
    );
    expect(provider.isModelDiscoveryInFlight()).toBe(true);
  });

  it('retries a degraded read on a short cooldown instead of the success window', async () => {
    let fail = true;
    const { deps, accountCalls } = fixture({
      accountCatalog: async () => {
        if (fail) throw new Error('synthetic account catalog failure');
        return {
          models: [
            {
              id: `freebuff/catalog-${CATALOG_KEY}`,
              name: 'Fixture catalog model',
              handle: 'opaque-fixture-handle',
              multimodal: true,
            },
          ],
          refreshAt: Date.now() + 60_000,
        };
      },
    });
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    const started = new Date();
    setSystemTime(started);
    await provider.refreshModels(true);
    const afterFailure = accountCalls();
    // Inside the cooldown the provider serves the last catalog without probing.
    setSystemTime(new Date(started.getTime() + 5_000));
    await provider.refreshModels();
    expect(accountCalls()).toBe(afterFailure);
    // The account recovers; the next allowed read repairs the catalog.
    fail = false;
    setSystemTime(new Date(started.getTime() + 31_000));
    const repaired = await provider.refreshModels();
    expect(accountCalls()).toBeGreaterThan(afterFailure);
    expect(repaired.map((model) => model.apiModelId)).toContain(`freebuff/catalog-${CATALOG_KEY}`);
  });

  it('honors the account refresh deadline even when the CLI binary has not changed', async () => {
    const started = Date.now();
    setSystemTime(new Date(started));
    const { deps, accountCalls } = fixture();
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    await provider.refreshModels(true);
    const before = accountCalls();
    setSystemTime(new Date(started + 59_000));
    await provider.refreshModels();
    expect(accountCalls()).toBe(before);
    setSystemTime(new Date(started + 61_000));
    provider.listModels();
    await provider.refreshModels();
    expect(accountCalls()).toBe(before + 1);
  });

  it('never hands the previous login’s last successful models to a new profile in the same folder', async () => {
    const { deps } = fixture();
    const [profile] = deps.discoverAccounts!();
    const read = deps.discoverAccountCatalog!;
    deps.discoverAccountCatalog = (...args) =>
      profile!.fingerprintId === 'other-profile'
        ? Promise.reject(new Error('new login unavailable'))
        : read(...args);
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    await provider.refreshModels(true);
    expect(provider.listModels().length).toBeGreaterThan(1);
    profile!.fingerprintId = 'other-profile';
    expect(provider.listModels()).toEqual([]);
    const next = await provider.refreshModels(true);
    expect(next.map((model) => model.apiModelId)).toEqual([FREEBUFF_CLI_DEFAULT_MODEL_ID]);
    expect(provider.getModelDiscoveryError()).not.toContain('last successful');
  });

  it('labels a model with the provider absolute session price, not a ratio', () => {
    const models = accountCatalogModels(
      {
        id: 'cli:freebuff:fixture',
        label: 'Fixture',
        profileDir: '/tmp/freebuff-fixture',
      } as never,
      {
        cliVersion: '0.2.36',
        selectionMode: 'cli-managed',
        models: [
          {
            id: `freebuff/catalog-${CATALOG_KEY}`,
            name: 'Fixture catalog model',
            multimodal: false,
          },
        ],
      },
      false,
      { [CATALOG_KEY]: 7, 'm-hidden': 35 },
    );
    expect(models[0]).toMatchObject({ freebuckCost: 7, creditsLabel: '7 FB/h' });
  });

  it('keeps the last successful models when the installed CLI cannot be read', async () => {
    let fail = false;
    const { deps } = fixture({
      bundledCatalog: async () => {
        if (fail) throw new Error('synthetic binary read failure');
        return {
          cliVersion: '0.2.12',
          selectionMode: 'cli-managed' as const,
          models: [
            {
              id: FREEBUFF_CLI_DEFAULT_MODEL_ID,
              name: 'Freebuff CLI default',
              multimodal: false,
            },
          ],
        };
      },
    });
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    const first = await provider.refreshModels(true);
    expect(first.map((model) => model.apiModelId)).toContain(`freebuff/catalog-${CATALOG_KEY}`);

    // A CLI self-update replaced the binary while it was being read. The model
    // did not disappear; blanking the menu refused the next turn's selection.
    fail = true;
    const second = await provider.refreshModels(true);
    expect(second.map((model) => model.apiModelId)).toContain(`freebuff/catalog-${CATALOG_KEY}`);
    expect(provider.getModelDiscoveryError()).toContain('last successful catalog');
  });

  it('runs a forced read after an in-flight catalog refresh instead of reusing it', async () => {
    const { deps, accountCalls } = fixture();
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    const background = provider.refreshModels();
    const forced = provider.refreshModels(true);
    await Promise.all([background, forced]);
    expect(accountCalls()).toBe(2);
  });

  it('coalesces simultaneous forced refreshes while preserving explicit billing refresh', async () => {
    const { deps, accountCalls } = fixture();
    const forced: boolean[] = [];
    deps.refreshAccountSnapshot = async (_profile, force) => {
      forced.push(force === true);
      return { source: 'freebuff-account', status: 'unavailable' };
    };
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    await Promise.all([provider.refreshModels(true), provider.refreshModels(true)]);
    expect(accountCalls()).toBe(1);
    expect(forced).toEqual([true]);
    await provider.refreshModels(true);
    expect(forced).toEqual([true, true]);
  });

  it('reports a discovery failure rather than a vanished model when nothing was ever loaded', async () => {
    const { deps } = fixture({
      accountCatalog: async () => {
        throw new Error('synthetic account catalog failure');
      },
    });
    const provider = new FreebuffProvider({ name: 'freebuff' }, deps);
    const models = await provider.refreshModels(true);
    expect(models.map((model) => model.apiModelId)).toEqual([FREEBUFF_CLI_DEFAULT_MODEL_ID]);
    expect(provider.getModelDiscoveryError()).toContain('Account models could not be refreshed');
  });
});
