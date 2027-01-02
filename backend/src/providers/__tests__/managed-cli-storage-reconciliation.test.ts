import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeManagedCliFile } from '../managed-cli-storage';

test('accepts call-time disposable HOME and data roots without weakening explicit-root containment', () => {
  const root = mkdtempSync(join(tmpdir(), 'kory-managed-root-reconcile-'));
  const oldHome = process.env.HOME;
  const oldUser = process.env.USERPROFILE;
  const oldData = process.env.KORYPHAIOS_DATA_DIR;
  try {
    process.env.HOME = join(root, 'live-home');
    process.env.USERPROFILE = process.env.HOME;
    const homeFile = join(process.env.HOME, '.koryphaios', 'probe.txt');
    writeManagedCliFile(homeFile, 'synthetic-home');
    expect(readFileSync(homeFile, 'utf8')).toBe('synthetic-home');

    for (const dataRoot of [join(root, 'data-parent'), join(root, 'data-self', '.koryphaios')]) {
      process.env.KORYPHAIOS_DATA_DIR = dataRoot;
      const managedRoot = dataRoot.endsWith('.koryphaios')
        ? dataRoot
        : join(dataRoot, '.koryphaios');
      const dataFile = join(managedRoot, 'probe.txt');
      writeManagedCliFile(dataFile, 'synthetic-data');
      expect(readFileSync(dataFile, 'utf8')).toBe('synthetic-data');
      expect(() => writeManagedCliFile(homeFile, 'forbidden', {}, { root: managedRoot })).toThrow(
        'escaped its explicit Koryphaios root',
      );
      expect(readFileSync(homeFile, 'utf8')).toBe('synthetic-home');
    }
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldUser === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = oldUser;
    if (oldData === undefined) delete process.env.KORYPHAIOS_DATA_DIR;
    else process.env.KORYPHAIOS_DATA_DIR = oldData;
    rmSync(root, { recursive: true, force: true });
  }
});
