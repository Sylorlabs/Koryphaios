import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { evaluateProbe } from './self-watchdog-child';
import {
  getWatchdogStateForTesting,
  probeHostFor,
  resetSelfWatchdogForTesting,
  setWatchdogChildForTesting,
  setWatchdogSpawnForTesting,
  startSelfWatchdog,
  superviseWatchdogTick,
  watchdogChildAlive,
} from './self-watchdog';
import { getLaneReport } from './lanes';

describe('evaluateProbe', () => {
  it('does not count failures before the first healthy probe within the grace window', () => {
    const verdict = evaluateProbe({
      probeOk: false,
      pidMatches: false,
      consecutiveFailures: 0,
      armed: false,
      elapsedSinceSpawnMs: 5_000,
    });
    expect(verdict.countsAsFailure).toBe(false);
    expect(verdict.shouldTerminate).toBe(false);
  });

  it('counts failures once armed', () => {
    const verdict = evaluateProbe({
      probeOk: false,
      pidMatches: false,
      consecutiveFailures: 3,
      armed: true,
      elapsedSinceSpawnMs: 5_000,
    });
    expect(verdict.countsAsFailure).toBe(true);
  });

  it('a pid mismatch is not a healthy probe even when HTTP succeeds', () => {
    const verdict = evaluateProbe({
      probeOk: true,
      pidMatches: false,
      consecutiveFailures: 0,
      armed: true,
      elapsedSinceSpawnMs: 5_000,
    });
    expect(verdict.success).toBe(false);
    expect(verdict.countsAsFailure).toBe(true);
  });

  it('terminates after the configured consecutive-failure budget', () => {
    // MAX_CONSECUTIVE_FAILURES defaults to 12; the verdict must fire exactly
    // when the twelfth consecutive failure lands.
    const eleven = evaluateProbe({
      probeOk: false,
      pidMatches: false,
      consecutiveFailures: 10,
      armed: true,
      elapsedSinceSpawnMs: 999_999,
    });
    expect(eleven.shouldTerminate).toBe(false);
    const twelve = evaluateProbe({
      probeOk: false,
      pidMatches: false,
      consecutiveFailures: 11,
      armed: true,
      elapsedSinceSpawnMs: 999_999,
    });
    expect(twelve.shouldTerminate).toBe(true);
  });

  it('success resets the failure streak', () => {
    const verdict = evaluateProbe({
      probeOk: true,
      pidMatches: true,
      consecutiveFailures: 11,
      armed: true,
      elapsedSinceSpawnMs: 999_999,
    });
    expect(verdict.success).toBe(true);
    expect(verdict.countsAsFailure).toBe(false);
    expect(verdict.shouldTerminate).toBe(false);
  });
});

describe('probeHostFor', () => {
  it('maps the unspecified IPv4 address to IPv4 loopback', () => {
    expect(probeHostFor('0.0.0.0')).toBe('127.0.0.1');
  });

  it('maps the unspecified IPv6 address to bracketed IPv6 loopback', () => {
    expect(probeHostFor('::')).toBe('[::1]');
    expect(probeHostFor('[::]')).toBe('[::1]');
  });

  it('bracket-wraps IPv6 literals so the probe URL parses', () => {
    expect(probeHostFor('::1')).toBe('[::1]');
    expect(probeHostFor('fe80::1')).toBe('[fe80::1]');
    expect(probeHostFor('::ffff:127.0.0.1')).toBe('[::ffff:127.0.0.1]');
    // The normalized forms must be valid in a URL authority.
    expect(() => new URL(`http://${probeHostFor('::1')}:3001/api/health`)).not.toThrow();
    expect(() => new URL(`http://::1:3001/api/health`)).toThrow();
  });

  it('leaves already-bracketed IPv6 literals alone', () => {
    expect(probeHostFor('[::1]')).toBe('[::1]');
    expect(probeHostFor('[fe80::1]')).toBe('[fe80::1]');
  });

  it('leaves IPv4 literals and hostnames unchanged', () => {
    expect(probeHostFor('127.0.0.1')).toBe('127.0.0.1');
    expect(probeHostFor('192.168.1.20')).toBe('192.168.1.20');
    expect(probeHostFor('localhost')).toBe('localhost');
    expect(probeHostFor('backend.internal')).toBe('backend.internal');
  });
});

describe('watchdogChildAlive', () => {
  const fakeChild = (fields: Record<string, unknown>): ChildProcess =>
    Object.assign(new EventEmitter(), fields) as unknown as ChildProcess;

  it('reports null and exited handles as dead without touching process.kill', () => {
    expect(watchdogChildAlive(null)).toBe(false);
    expect(watchdogChildAlive(fakeChild({ exitCode: 1, killed: false }))).toBe(false);
    expect(watchdogChildAlive(fakeChild({ exitCode: null, killed: true }))).toBe(false);
    expect(watchdogChildAlive(fakeChild({ exitCode: null, killed: false }))).toBe(false);
  });

  it('reports a handle whose pid is gone as dead', () => {
    // A pid beyond the platform max cannot name a live process.
    expect(watchdogChildAlive(fakeChild({ exitCode: null, killed: false, pid: 2 ** 30 - 1 }))).toBe(
      false,
    );
  });

  it('reports a handle whose pid is alive as alive', () => {
    expect(watchdogChildAlive(fakeChild({ exitCode: null, killed: false, pid: process.pid }))).toBe(
      true,
    );
  });
});

// Supervisor logic is exercised through the spawn seam — no real watchdog
// children are started and no processes are signalled beyond kill(pid, 0).
describe('watchdog supervision', () => {
  interface SpawnCall {
    command: string;
    args: string[];
  }
  let spawnCalls: SpawnCall[];
  let fakeChildren: ChildProcess[];
  let savedDisabled: string | undefined;
  let savedSuperviseMs: string | undefined;

  const fakeSpawn = ((command: string, args: string[]): ChildProcess => {
    spawnCalls.push({ command, args });
    // pid = this process keeps watchdogChildAlive() true until the test
    // marks the handle dead, without spawning anything real.
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      exitCode: null as number | null,
      killed: false,
    }) as unknown as ChildProcess;
    fakeChildren.push(child);
    return child;
  }) as unknown as typeof spawn;

  beforeEach(() => {
    savedDisabled = process.env.KORY_WATCHDOG_DISABLED;
    savedSuperviseMs = process.env.KORY_WATCHDOG_SUPERVISE_MS;
    delete process.env.KORY_WATCHDOG_DISABLED;
    delete process.env.KORY_WATCHDOG_SUPERVISE_MS;
    spawnCalls = [];
    fakeChildren = [];
    setWatchdogSpawnForTesting(fakeSpawn);
  });

  afterEach(() => {
    if (savedDisabled === undefined) delete process.env.KORY_WATCHDOG_DISABLED;
    else process.env.KORY_WATCHDOG_DISABLED = savedDisabled;
    if (savedSuperviseMs === undefined) delete process.env.KORY_WATCHDOG_SUPERVISE_MS;
    else process.env.KORY_WATCHDOG_SUPERVISE_MS = savedSuperviseMs;
    resetSelfWatchdogForTesting();
  });

  it('spawns the child with the normalized probe host', () => {
    startSelfWatchdog('::1', 3001);
    expect(spawnCalls).toHaveLength(1);
    const args = spawnCalls[0].args;
    expect(args.at(-3)).toBe(String(process.pid));
    expect(args.at(-2)).toBe('[::1]');
    expect(args.at(-1)).toBe('3001');
    expect(getWatchdogStateForTesting().args).toEqual({ host: '::1', port: 3001 });
  });

  it('is idempotent while the child is alive and keeps one supervisor', () => {
    startSelfWatchdog('127.0.0.1', 3001);
    startSelfWatchdog('127.0.0.1', 3001);
    expect(spawnCalls).toHaveLength(1);
    expect(getWatchdogStateForTesting().supervising).toBe(true);
  });

  it('the supervisor lane itself respawns a dead child on its cadence', async () => {
    // Compress the lane cadence so the real laneInterval drives the respawn.
    process.env.KORY_WATCHDOG_SUPERVISE_MS = '10';
    startSelfWatchdog('127.0.0.1', 3001);
    startSelfWatchdog('127.0.0.1', 3001); // second call must not stack a lane
    expect(spawnCalls).toHaveLength(1);

    fakeChildren[0].emit('exit', 1);
    const deadline = Date.now() + 5_000;
    while (spawnCalls.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(spawnCalls).toHaveLength(2);
    // Exactly one lane record exists under the static duty name — ticks of the
    // supervised lane created it, and a second startSelfWatchdog added none.
    const lanes = getLaneReport().filter((lane) => lane.name === 'self-watchdog.supervise');
    expect(lanes).toHaveLength(1);
    expect(lanes[0].successes).toBeGreaterThan(0);
  }, 10_000);

  it('does nothing when KORY_WATCHDOG_DISABLED=1', () => {
    process.env.KORY_WATCHDOG_DISABLED = '1';
    startSelfWatchdog('127.0.0.1', 3001);
    expect(spawnCalls).toHaveLength(0);
    expect(getWatchdogStateForTesting().args).toBeNull();
    expect(getWatchdogStateForTesting().supervising).toBe(false);
  });

  it('respawns a dead child with the original host and port', () => {
    startSelfWatchdog('fe80::1', 4444);
    expect(spawnCalls).toHaveLength(1);

    // Simulate the child dying: the real 'exit' handler clears the module
    // handle; a stale handle the event missed is caught by the alive check.
    const dead = fakeChildren[0];
    (dead as unknown as { exitCode: number | null }).exitCode = 1;
    dead.emit('exit', 1);
    expect(getWatchdogStateForTesting().child).toBeNull();

    superviseWatchdogTick();
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1].args.at(-2)).toBe('[fe80::1]');
    expect(spawnCalls[1].args.at(-1)).toBe('4444');
  });

  it('leaves a live child alone on a supervisor tick', () => {
    startSelfWatchdog('127.0.0.1', 3001);
    superviseWatchdogTick();
    superviseWatchdogTick();
    expect(spawnCalls).toHaveLength(1);
  });

  it('treats a stale handle whose process vanished as dead', () => {
    startSelfWatchdog('127.0.0.1', 3001);
    // The 'exit' event never fired but the process is gone: exitCode set
    // directly is enough for the alive check to fail and trigger a respawn.
    const dead = fakeChildren[0];
    (dead as unknown as { exitCode: number | null }).exitCode = 1;
    superviseWatchdogTick();
    expect(spawnCalls).toHaveLength(2);
  });

  it('does not respawn before the watchdog was ever started', () => {
    superviseWatchdogTick();
    expect(spawnCalls).toHaveLength(0);
  });

  it('clears the stale handle before respawning so state stays consistent', () => {
    startSelfWatchdog('127.0.0.1', 3001);
    setWatchdogChildForTesting(
      Object.assign(new EventEmitter(), {
        pid: 2 ** 30 - 1, // definitely dead pid, exit event never observed
        exitCode: null,
        killed: false,
      }) as unknown as ChildProcess,
    );
    superviseWatchdogTick();
    expect(spawnCalls).toHaveLength(2);
    expect(getWatchdogStateForTesting().child).toBe(fakeChildren[1]);
  });
});

// Live chaos proof: a backend that binds the port and then wedges its event
// loop forever must be killed by the watchdog child, while its pid was alive
// the whole time (no exit-triggered supervisor could ever fire). This is the
// exact failure mode that used to be unrecoverable without manual intervention.
describe('watchdog chaos', () => {
  it('kills a wedged backend that can never answer health again', async () => {
    const wedgedScript = `
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch() { return new Response(JSON.stringify({ data: { pid: process.pid } })); },
      });
      console.log('PORT=' + server.port);
      // Answer a few probes so the watchdog arms, then wedge the loop forever.
      setTimeout(() => { while (true) {} }, 1500);
    `;
    const backend = spawn(process.execPath, ['-e', wedgedScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('wedged backend did not bind')), 10_000);
        backend.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString();
          const match = buf.match(/PORT=(\d+)/);
          if (match) {
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        });
      });

      const watchdogScript = join(import.meta.dir, 'self-watchdog-child.ts');
      const watchdog = spawn(
        process.execPath,
        [watchdogScript, String(backend.pid), '127.0.0.1', String(port)],
        {
          env: {
            ...process.env,
            // Compressed timings for the test: probe every 100ms, terminate
            // after 5 consecutive failures (~500ms of sustained wedge).
            KORY_WATCHDOG_PROBE_MS: '100',
            KORY_WATCHDOG_PROBE_TIMEOUT_MS: '80',
            KORY_WATCHDOG_MAX_FAILURES: '5',
            KORY_WATCHDOG_GRACE_MS: '100',
            KORY_WATCHDOG_TERM_GRACE_MS: '500',
          },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );

      const backendDied = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 15_000);
        backend.on('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      expect(backendDied).toBe(true);
      watchdog.kill('SIGKILL');
    } finally {
      try {
        backend.kill('SIGKILL');
      } catch {
        // already dead — the expected path
      }
    }
  }, 25_000);
});
