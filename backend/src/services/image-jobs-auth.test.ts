import { expect, spyOn, test } from 'bun:test';
import { basename, dirname, resolve } from 'node:path';

test('the shared Studio wrapper rejects unauthenticated requests before registering or executing a job', async () => {
  // The normal isolated backend runner preloads the DB and runtime path.
  // Reuse that disposable file-specific root, never a caller's real profile.
  const home = process.env.HOME;
  const dataDir = process.env.KORYPHAIOS_DATA_DIR;
  const suiteRoot = home && dirname(dirname(home));
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.KORY_LIVE_PROVIDER_TESTS !== '0' ||
    process.env.KORY_DISABLE_CLI_AUTODETECT !== '1' ||
    !home ||
    !dataDir ||
    !suiteRoot ||
    basename(dirname(home)) !== 'home' ||
    !/^\d+$/.test(basename(home)) ||
    !basename(suiteRoot).startsWith('kory-test-') ||
    resolve(dataDir) !== resolve(home, '.koryphaios')
  ) {
    throw new Error('Run this test through the closed-transport isolated backend test runner');
  }
  const cleanupSpies: Array<() => void> = [];
  function track<T extends { mockRestore(): void }>(spy: T): T {
    cleanupSpies.push(() => spy.mockRestore());
    return spy;
  }
  const forbidden = (name: string) => () => {
    throw new Error('Unexpected ' + name + ' access from an unauthenticated Studio job');
  };
  try {
    // Verify preloaded storage identity before importing the actual auth/job service.
    const { PROJECT_ROOT } = await import('../runtime/paths');
    expect(PROJECT_ROOT).toBe(dataDir);
    const context = await import('../context');
    const spend = await import('../security/spend-caps-enforced');
    const ledger = await import('../billing/api-usage-ledger');
    const history = await import('../images/image-history');
    const { AuthenticationError } = await import('../errors/types');
    const { runStudioImageJob, getStudioImageJobStatus } = await import('./image-jobs');
    const provider = track(
      spyOn(context, 'getContext').mockImplementation(forbidden('provider context')),
    );
    const reserve = track(
      spyOn(spend, 'reserveSpendCapacity').mockImplementation(forbidden('spend')),
    );
    const record = track(
      spyOn(ledger, 'recordApiUsageRequired').mockImplementation(forbidden('usage')),
    );
    const save = track(spyOn(history, 'saveImageHistory').mockImplementation(forbidden('history')));
    const noNetwork: typeof globalThis.fetch = Object.assign(forbidden('network'), {
      preconnect: forbidden('network preconnect'),
    });
    const network = track(spyOn(globalThis, 'fetch').mockImplementation(noNetwork));

    for (const [index, authorization] of [undefined, 'not-an-auth-header'].entries()) {
      const id = 'unauthenticated-studio-fixture-' + index;
      const request = new Request('http://localhost/api/images/generate', {
        method: 'POST',
        headers: authorization === undefined ? undefined : { Authorization: authorization },
      });
      expect(getStudioImageJobStatus(id)).toEqual({ status: 'unknown' });
      // Capture the registry synchronously, before an awaited rejection can
      // clean up an erroneously started job in its finally block.
      const attempt = runStudioImageJob(
        id,
        { prompt: 'Synthetic sample', provider: 'openai', model: 'gpt-image-1' },
        request,
      );
      const atReturn = getStudioImageJobStatus(id);
      const error = await attempt.then(
        () => {
          throw new Error('Unauthenticated job unexpectedly resolved');
        },
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(AuthenticationError);
      expect(error).toMatchObject({
        code: 'AUTH_REQUIRED',
        statusCode: 401,
        message: 'Unauthorized',
      });
      expect(atReturn).toEqual({ status: 'unknown' });
      expect(getStudioImageJobStatus(id)).toEqual({ status: 'unknown' });
    }
    for (const spy of [provider, reserve, record, save, network])
      expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const restore of cleanupSpies.reverse()) restore();
  }
});
