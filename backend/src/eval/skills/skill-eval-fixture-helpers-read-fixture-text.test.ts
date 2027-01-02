import { afterEach, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFixtureText } from './skill-eval-fixture-helpers';

const LIMIT = 2_000_000;
const roots: string[] = [];
afterEach(() => {
  while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function fixture(content: string | Buffer): { root: string; path: string } {
  const root = fs.mkdtempSync(join(tmpdir(), 'kory-fixture-read-'));
  roots.push(root);
  const path = join(root, 'text.txt');
  fs.writeFileSync(path, content);
  return { root, path };
}

function observeReads(
  options: {
    beforeFirstRead?: () => void;
    maxChunk?: number;
    failWith?: Error;
  } = {},
) {
  const realRead = fs.readSync;
  const calls: Array<{ capacity: number; requested: number; received: number }> = [];
  const descriptors: number[] = [];
  const read = spyOn(fs, 'readSync').mockImplementation(
    (
      fd: number,
      buffer: NodeJS.ArrayBufferView,
      offsetOrOptions?: number | fs.ReadOptions,
      length?: number,
      position?: fs.ReadPosition | null,
    ) => {
      if (typeof offsetOrOptions !== 'number') return realRead(fd, buffer, offsetOrOptions);
      descriptors.push(fd);
      if (descriptors.length === 1) options.beforeFirstRead?.();
      if (options.failWith) throw options.failWith;
      const requested = Math.min(length!, options.maxChunk ?? length!);
      const received = realRead(fd, buffer, offsetOrOptions, requested, position ?? null);
      calls.push({ capacity: buffer.byteLength, requested, received });
      return received;
    },
  );
  return { calls, descriptors, restore: () => read.mockRestore() };
}

test('stable small and empty files use their actual descriptor-size hint and preserve exact text', () => {
  for (const text of ['héllo λ\r\n', '']) {
    const { root } = fixture(text);
    const reads = observeReads({ maxChunk: 2 });
    try {
      expect(readFixtureText(root, 'text.txt')).toBe(text);
      const size = Buffer.byteLength(text);
      expect(reads.calls.length).toBeGreaterThan(0);
      expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([size + 1]));
      expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(size);
      expect(reads.calls.at(-1)?.received).toBe(0);
      if (size > 0) expect(reads.calls.length).toBeGreaterThan(2);
    } finally {
      reads.restore();
    }
  }
});

test('growth after the descriptor stat still reads the actual full text to EOF', () => {
  const { root, path } = fixture('a');
  const reads = observeReads({ beforeFirstRead: () => fs.appendFileSync(path, 'bcdef') });
  try {
    expect(readFixtureText(root, 'text.txt')).toBe('abcdef');
    expect(reads.calls[0]?.capacity).toBe(2);
    expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([2, LIMIT + 1]));
    expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(6);
    expect(reads.calls.at(-1)?.received).toBe(0);
  } finally {
    reads.restore();
  }
});

test('shrink after the descriptor stat still reads only actual observed bytes', () => {
  const { root, path } = fixture('prefix-tail');
  const reads = observeReads({ beforeFirstRead: () => fs.truncateSync(path, 3) });
  try {
    expect(readFixtureText(root, 'text.txt')).toBe('pre');
    expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([12]));
    expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(3);
    expect(reads.calls.at(-1)?.received).toBe(0);
  } finally {
    reads.restore();
  }
});

test('the exact cap remains available, and initially oversized evidence is refused', () => {
  const { root, path } = fixture(Buffer.alloc(LIMIT, 97));
  const reads = observeReads();
  try {
    expect(readFixtureText(root, 'text.txt')).toBe('a'.repeat(LIMIT));
    expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([LIMIT + 1]));
    expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(LIMIT);
    expect(reads.calls.at(-1)?.received).toBe(0);
  } finally {
    reads.restore();
  }
  fs.truncateSync(path, LIMIT + 1);
  const refused = observeReads();
  try {
    expect(() => readFixtureText(root, 'text.txt')).toThrow(
      'Fixture evidence must be a bounded regular file',
    );
    expect(refused.descriptors).toHaveLength(0);
  } finally {
    refused.restore();
  }
});

test('growth beyond the cap is rejected after exactly the original extra-byte sentinel', () => {
  const { root, path } = fixture('a');
  const reads = observeReads({
    beforeFirstRead: () => fs.appendFileSync(path, Buffer.alloc(LIMIT + 16, 98)),
  });
  try {
    expect(() => readFixtureText(root, 'text.txt')).toThrow(
      'Fixture evidence exceeds the byte budget',
    );
    expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([2, LIMIT + 1]));
    expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(LIMIT + 1);
  } finally {
    reads.restore();
  }
});

test('an invalid descriptor size is only a sizing hint and falls back to the original capacity', () => {
  const { root } = fixture('ok');
  const original = fs.fstatSync;
  for (const hint of [NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    let observed = 0;
    const fstat = spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => {
      const stat = original(fd);
      observed++;
      return { ...stat, size: hint, isFile: () => stat.isFile() };
    }) as typeof fs.fstatSync);
    const reads = observeReads();
    try {
      expect(readFixtureText(root, 'text.txt')).toBe('ok');
      expect(observed).toBe(1);
      expect(new Set(reads.calls.map((call) => call.capacity))).toEqual(new Set([LIMIT + 1]));
      expect(reads.calls.reduce((total, call) => total + call.received, 0)).toBe(2);
    } finally {
      reads.restore();
      fstat.mockRestore();
    }
  }
});

test('fatal decoding and actual read failures retain the descriptor-close contract', () => {
  const { root, path } = fixture(Buffer.from([0xff]));
  const realClose = fs.closeSync;
  const closed: number[] = [];
  const close = spyOn(fs, 'closeSync').mockImplementation((fd: number) => {
    closed.push(fd);
    return realClose(fd);
  });
  try {
    const badUtf8 = observeReads();
    try {
      expect(() => readFixtureText(root, 'text.txt')).toThrow(TypeError);
      expect(badUtf8.descriptors.length).toBeGreaterThan(0);
      expect(closed).toEqual([badUtf8.descriptors[0]!]);
    } finally {
      badUtf8.restore();
    }
    fs.writeFileSync(path, 'valid');
    closed.length = 0;
    const failure = new Error('synthetic read failure');
    const brokenRead = observeReads({ failWith: failure });
    try {
      let caught: unknown;
      try {
        readFixtureText(root, 'text.txt');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(failure);
      expect(brokenRead.descriptors).toHaveLength(1);
      expect(closed).toEqual([brokenRead.descriptors[0]!]);
    } finally {
      brokenRead.restore();
    }
  } finally {
    close.mockRestore();
  }
});
