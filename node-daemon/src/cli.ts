#!/usr/bin/env bun
/**
 * koryphaios-node — companion daemon for secondary compute nodes.
 *
 *   koryphaios-node start [--port 7777] [--name NAME] [--image-dir DIR]
 *                         [--state-dir DIR] [--connect URL --invite TOKEN]
 *                         [--json] [--no-mdns]
 *   koryphaios-node token [--json]
 *   koryphaios-node setup-prompt [--target-os linux|macos|windows] [--json]
 *
 * `start` advertises on mDNS, prints a short-lived one-time pairing token, and
 * serves the node API. With `--connect` + `--invite` it enrolls itself with a
 * Koryphaios primary and installs the bearer that the primary can use.
 */

import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  buildNodeSetupCommand,
  buildNodeSetupPrompt,
  COMPUTE_NODE_DEFAULT_PORT,
  isSetupTargetOs,
  type NodeEnrollRequest,
  type SetupTargetOs,
} from '@koryphaios/shared';
import { PairingStore, generateBearerToken } from './pairing';
import { lanIpv4Address, hostOS } from './platform';
import { startNodeServer } from './server';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  trailing: string[];
}

const BOOLEAN = new Set(['json', 'no-mdns', 'help']);

export function parseNodeArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const trailing: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      trailing.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
        continue;
      }
      if (BOOLEAN.has(body)) {
        flags[body] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[body] = next;
        i += 1;
      } else {
        flags[body] = true;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { command: positionals.shift() ?? 'start', flags, trailing };
}

function text(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numeric(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = text(flags, name);
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const HELP = `koryphaios-node — run a secondary machine as a Koryphaios compute node

Usage: koryphaios-node [start] [options]

  start                         Start the node daemon (default command)
    --port PORT                 LAN HTTP/WebSocket port (default ${COMPUTE_NODE_DEFAULT_PORT})
    --host ADDRESS              Bind address (default 0.0.0.0)
    --name NAME                 Node display name (default hostname)
    --state-dir DIR             State directory (default ~/.koryphaios-node)
    --image-dir DIR             Extra image directory (comma-separated; default
                                /var/lib/koryphaios/images and ~/.koryphaios/images)
    --reserve-ram-mb MB         Host reserve floor in RAM (default 2048)
    --reserve-cpus N            Host reserve floor in CPUs (default 2)
    --connect URL --invite TOKEN
                                Enroll with a Koryphaios primary automatically
    --no-mdns                   Do not advertise on the LAN
    --json                      Print machine-readable status lines
  token                         Print a fresh one-time pairing token
  setup-prompt [--target-os linux|macos|windows]
                                Print a self-contained setup prompt for another box
  help                          This text

Environment:
  KORY_NODE_PORT, KORY_NODE_NAME, KORY_NODE_BIND, KORY_NODE_STATE_DIR,
  KORY_NODE_IMAGE_DIRS, KORY_NODE_KVM_DEVICE
`;

function pairingCommand(token: string, port: number, host = lanIpv4Address()): string {
  return `koryphaios node pair --host ${host} --node-port ${port} --token ${token}`;
}

export async function runNodeCli(argv: string[]): Promise<number> {
  const { command, flags } = parseNodeArgs(argv);
  if (flags.help || command === 'help' || command === '--help') {
    process.stdout.write(HELP);
    return 0;
  }
  const stateDir = text(flags, 'state-dir') ?? process.env.KORY_NODE_STATE_DIR ?? undefined;
  const port =
    numeric(flags, 'port') ?? Number(process.env.KORY_NODE_PORT ?? COMPUTE_NODE_DEFAULT_PORT);

  if (command === 'token') {
    const store = new PairingStore({
      stateDir: stateDir ?? resolve(homedir(), '.koryphaios-node'),
    });
    const issued = store.issuePairingToken();
    const payload = {
      token: issued.token,
      expires_at: new Date(issued.expires_at).toISOString(),
      port,
      pair_command: pairingCommand(issued.token, port),
    };
    if (flags.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else {
      process.stdout.write(`Pairing token (expires in 10 minutes): ${payload.token}\n`);
      process.stdout.write(`Pair from Koryphaios: ${payload.pair_command}\n`);
    }
    return 0;
  }

  if (command === 'setup-prompt') {
    const requested = text(flags, 'target-os') ?? 'linux';
    if (!isSetupTargetOs(requested)) {
      process.stderr.write('--target-os must be linux, macos, or windows\n');
      return 2;
    }
    const connectUrl = text(flags, 'connect');
    const inviteToken = text(flags, 'invite');
    const targetOs: SetupTargetOs = requested;
    const prompt = buildNodeSetupPrompt(targetOs, { connectUrl, inviteToken });
    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            target_os: targetOs,
            command: buildNodeSetupCommand(targetOs, { connectUrl, inviteToken }),
            prompt,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(`${prompt}\n`);
    }
    return 0;
  }

  if (command !== 'start') {
    process.stderr.write(`unknown command: ${command}\n\n${HELP}`);
    return 64;
  }

  const imageDirsFlag = text(flags, 'image-dir');
  const imageDirs = imageDirsFlag
    ? imageDirsFlag
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => resolve(entry))
    : undefined;

  const running = await startNodeServer({
    port,
    host: text(flags, 'host'),
    name: text(flags, 'name'),
    stateDir,
    imageDirs,
    reservedRamMb: numeric(flags, 'reserve-ram-mb'),
    reservedCpus: numeric(flags, 'reserve-cpus'),
    enableMdns: flags['no-mdns'] ? false : true,
  });

  const connect = text(flags, 'connect');
  const invite = text(flags, 'invite');

  try {
    if (connect && invite) {
      const bearer = generateBearerToken();
      running.pairing.registerClient(bearer, 'Koryphaios primary');
      const body: NodeEnrollRequest = {
        invite,
        name: running.manifest().name,
        bearer,
        port: running.port,
        manifest: running.manifest(),
      };
      const response = await fetch(`${connect.replace(/\/$/, '')}/api/compute-nodes/enroll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
      };
      if (!response.ok || payload.ok === false) {
        throw new Error(`Enrollment failed: ${payload.error ?? response.status}`);
      }
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify({
            ready: true,
            node_id: running.manifest().node_id,
            name: running.manifest().name,
            port: running.port,
            enrolled_with: connect,
          })}\n`,
        );
      } else {
        process.stdout.write(
          `koryphaios-node ready: enrolled with ${connect} as "${running.manifest().name}" (port ${running.port})\n`,
        );
      }
    } else {
      const issued = running.issuePairingToken();
      const host = lanIpv4Address();
      if (flags.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ready: true,
              node_id: running.manifest().node_id,
              name: running.manifest().name,
              host,
              port: running.port,
              pairing_token: issued.token,
              pairing_expires_at: new Date(issued.expires_at).toISOString(),
              pair_command: pairingCommand(issued.token, running.port, host),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(
          [
            `koryphaios-node ready on ${host}:${running.port}`,
            `  node: ${running.manifest().name} (${running.manifest().host_os_name})`,
            `  pairing token (one-time, expires in 10 minutes): ${issued.token}`,
            `  pair from Koryphaios: ${pairingCommand(issued.token, running.port, host)}`,
            '',
          ].join('\n'),
        );
      }
    }
  } catch (error) {
    await running.stop();
    throw error;
  }

  await new Promise<void>((resolveWait) => {
    const shutdown = (): void => {
      void running.stop().finally(() => resolveWait());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}

const exitCode = import.meta.main
  ? await runNodeCli(process.argv.slice(2)).catch((error: unknown) => {
      process.stderr.write(
        `koryphaios-node: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    })
  : 0;

if (import.meta.main) {
  if (hostOS() === 'win32') {
    // Keep the process alive on Windows until a signal arrives.
    process.stdin.resume();
  }
  process.exit(exitCode);
}
