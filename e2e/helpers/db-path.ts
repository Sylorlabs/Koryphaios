import { existsSync } from 'node:fs';
import { join } from 'node:path';

// The runner passes its own isolated directory to each worker. Guessing from
// the newest database can corrupt a different concurrent test run.
export function resolvePlaywrightDataDir(): string {
  const dir = process.env.KORY_E2E_DATA_DIR;
  if (!dir) throw new Error('Playwright did not supply KORY_E2E_DATA_DIR for this run.');
  return dir;
}

export function resolvePlaywrightDbPath(): string {
  return join(resolvePlaywrightDataDir(), 'data', 'koryphaios.db');
}

/**
 * Returns the resolved DB path. The name is historical — the Playwright-
 * launched backend already owns the DB at this path, so this is a resolve
 * plus an existence assertion, not a move. We assert so the test fails fast
 * if Playwright's webServer didn't actually start.
 */
export async function moveAndReadDbPath(): Promise<string> {
  const dbPath = resolvePlaywrightDbPath();
  if (!existsSync(dbPath)) {
    throw new Error(
      `E2E reasoning-reload: expected DB at ${dbPath} but it does not exist. ` +
        `Is the Playwright webServer for this run still running?`,
    );
  }
  return dbPath;
}