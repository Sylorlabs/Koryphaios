import { cpus as osCpus, hostname, totalmem } from 'node:os';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import {
  COMPUTE_NODE_DEFAULT_PORT,
  COMPUTE_NODE_DEFAULT_RESERVE_CPUS,
  COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB,
  COMPUTE_NODE_PROTOCOL_VERSION,
  parseTargetSidecar,
  type MachineStreamClientMessage,
  type MachineStreamServerMessage,
  type NodeManifest,
  type NodePairResponse,
  type TargetSidecar,
} from '@koryphaios/shared';
import { ResourceLedger } from './ledger';
import { PairingStore } from './pairing';
import { probeHostOs, type HostOsInfo } from './os-probe';
import { detectKvm, detectTools, TargetCatalog } from './image-targets';
import { MachineError, MachineManager } from './machines';
import { startMdnsAdvertiser, type MdnsAdvertiser } from './mdns';
import { createDefaultRunner, type CommandRunner } from './runner';

export interface NodeServerOptions {
  name?: string;
  port?: number;
  host?: string;
  stateDir?: string;
  imageDirs?: string[];
  nodeId?: string;
  hostOs?: HostOsInfo;
  hostname?: string;
  totalCpus?: number;
  totalRamMb?: number;
  reservedCpus?: number;
  reservedRamMb?: number;
  kvmDevice?: string;
  kvm?: { available: boolean; device_path: string; reason?: string | null };
  tools?: ReturnType<typeof detectTools>;
  runner?: CommandRunner;
  clock?: () => number;
  timers?: boolean;
  enableMdns?: boolean;
  imageExtensions?: string[];
}

export interface RunningNodeServer {
  server: Server<WebSocketData>;
  port: number;
  url: string;
  pairing: PairingStore;
  ledger: ResourceLedger;
  catalog: TargetCatalog;
  machines: MachineManager;
  issuePairingToken(ttlMs?: number): { token: string; expires_at: number };
  manifest(): NodeManifest;
  stop(): Promise<void>;
}

interface WebSocketData {
  machineId: string;
}

function defaultImageDirs(): string[] {
  const configured = process.env.KORY_NODE_IMAGE_DIRS?.trim();
  if (configured) {
    return configured
      .split(process.platform === 'win32' ? ';' : ':')
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  return ['/var/lib/koryphaios/images', join(homedir(), '.koryphaios', 'images')];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function resolveNodePort(): number {
  const parsed = Number(process.env.KORY_NODE_PORT ?? COMPUTE_NODE_DEFAULT_PORT);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535
    ? parsed
    : COMPUTE_NODE_DEFAULT_PORT;
}

export async function startNodeServer(options: NodeServerOptions = {}): Promise<RunningNodeServer> {
  const stateDir = options.stateDir ?? join(homedir(), '.koryphaios-node');
  const runner = options.runner ?? createDefaultRunner();
  const clock = options.clock ?? (() => Date.now());
  const hostOs = options.hostOs ?? probeHostOs();
  const pairing = new PairingStore({ stateDir, clock });
  const tools = options.tools ?? detectTools(runner, hostOs.family === 'linux');
  const kvm =
    options.kvm ??
    detectKvm(runner, options.kvmDevice ?? process.env.KORY_NODE_KVM_DEVICE ?? '/dev/kvm');
  const ledger = new ResourceLedger({
    totalCpus: options.totalCpus ?? osCpus().length,
    totalRamMb: options.totalRamMb ?? Math.floor(totalmem() / (1024 * 1024)),
    reservedCpus: options.reservedCpus ?? COMPUTE_NODE_DEFAULT_RESERVE_CPUS,
    reservedRamMb: options.reservedRamMb ?? COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB,
  });
  const catalog = new TargetCatalog({
    nodeId: options.nodeId ?? pairing.nodeId,
    hostOs,
    stateDir,
    imageDirs: (options.imageDirs ?? defaultImageDirs()).map((dir) => resolve(dir)),
    tools,
    kvm,
    runner,
    hasDisplay: Boolean(
      process.env.DISPLAY ||
      process.env.WAYLAND_DISPLAY ||
      hostOs.family === 'macos' ||
      hostOs.family === 'windows',
    ),
  });
  const nodeName =
    options.name?.trim() ||
    process.env.KORY_NODE_NAME?.trim() ||
    hostname().slice(0, 60) ||
    'koryphaios-node';
  const nodeId = options.nodeId ?? pairing.nodeId;

  const socketClients = new Map<string, Set<ServerWebSocket<WebSocketData>>>();
  const broadcast = (machineId: string, message: MachineStreamServerMessage): void => {
    const clients = socketClients.get(machineId);
    if (!clients) return;
    const payload = JSON.stringify(message);
    for (const socket of clients) {
      try {
        socket.send(payload);
      } catch {
        /* client disconnected */
      }
    }
  };

  const machines = new MachineManager({
    nodeId,
    ledger,
    catalog,
    runner,
    stateDir,
    kvm,
    tools,
    clock,
    timers: options.timers,
    onEvent: broadcast,
  });

  const manifest = (): NodeManifest => {
    const capacity = ledger.capacity();
    return {
      protocol: COMPUTE_NODE_PROTOCOL_VERSION,
      node_id: nodeId,
      name: nodeName,
      host_os: hostOs.family,
      host_os_name: hostOs.name,
      icon_id: hostOs.icon_id,
      arch: hostOs.arch,
      capacity,
      kvm,
      targets: catalog.list(),
      health: 'ok',
      tools,
      server_time: clock(),
    };
  };

  let mdns: MdnsAdvertiser | null = null;

  const server = Bun.serve<WebSocketData, never>({
    port: options.port ?? resolveNodePort(),
    hostname: options.host ?? process.env.KORY_NODE_BIND ?? '0.0.0.0',
    idleTimeout: 120,
    async fetch(request, srv) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      try {
        // Public: discovery manifest and one-time pairing exchange.
        if (path === '/node/manifest' && method === 'GET') {
          return json({ ok: true, data: manifest() });
        }
        if (path === '/pair' && method === 'POST') {
          const body = await readJsonBody(request);
          const exchanged = pairing.exchangePairingToken(
            typeof body.token === 'string' ? body.token : '',
            typeof body.client_name === 'string' ? body.client_name : undefined,
          );
          if (!exchanged.ok) return json({ ok: false, error: exchanged.error }, 401);
          const response: NodePairResponse = {
            client_id: exchanged.client_id,
            bearer: exchanged.bearer,
            node_id: nodeId,
            node_name: nodeName,
            protocol: COMPUTE_NODE_PROTOCOL_VERSION,
          };
          return json({ ok: true, data: response });
        }

        if (!pairing.verifyBearer(request.headers.get('authorization'))) {
          return json({ ok: false, error: 'Unauthorized' }, 401);
        }

        if (path === '/node/health' && method === 'GET') {
          return json({ ok: true, data: { status: 'ok', node_id: nodeId, node_name: nodeName } });
        }
        if (path === '/node/capacity' && method === 'GET') {
          return json({ ok: true, data: ledger.capacity() });
        }
        if (path === '/machines' && method === 'GET') {
          return json({
            ok: true,
            data: { machines: machines.list(), capacity: ledger.capacity() },
          });
        }
        if (path === '/machines' && method === 'POST') {
          const body = await readJsonBody(request);
          try {
            const machine = machines.create(body);
            return json({ ok: true, data: { machine, capacity: ledger.capacity() } }, 201);
          } catch (error) {
            if (error instanceof MachineError) return json(error.body, error.status);
            throw error;
          }
        }

        const machineMatch = /^\/machines\/([^/]+)(?:\/(exec|stream))?$/.exec(path);
        if (machineMatch) {
          const machineId = decodeURIComponent(machineMatch[1]!);
          const action = machineMatch[2];

          if (action === 'stream' && method === 'GET') {
            const upgraded = srv.upgrade(request, { data: { machineId } });
            if (upgraded) return undefined;
            return json({ ok: false, error: 'WebSocket upgrade failed' }, 400);
          }
          if (!action && method === 'DELETE') {
            try {
              const machine = machines.destroy(machineId);
              return json({ ok: true, data: { machine, capacity: ledger.capacity() } });
            } catch (error) {
              if (error instanceof MachineError) return json(error.body, error.status);
              throw error;
            }
          }
          if (action === 'exec' && method === 'POST') {
            const body = await readJsonBody(request);
            try {
              const result = await machines.exec(machineId, {
                command: typeof body.command === 'string' ? body.command : '',
                args: Array.isArray(body.args)
                  ? body.args.filter((arg): arg is string => typeof arg === 'string')
                  : undefined,
                cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
                timeout_ms: typeof body.timeout_ms === 'number' ? body.timeout_ms : undefined,
              });
              return json({ ok: true, data: result });
            } catch (error) {
              if (error instanceof MachineError) return json(error.body, error.status);
              throw error;
            }
          }
        }

        const overrideMatch = /^\/node\/targets\/([^/]+)\/override$/.exec(path);
        if (overrideMatch && method === 'POST') {
          const targetId = decodeURIComponent(overrideMatch[1]!);
          const body = await readJsonBody(request);
          const sidecar: TargetSidecar = parseTargetSidecar(body) ?? {};
          const updated = await catalog.override(targetId, sidecar);
          if (!updated) return json({ ok: false, error: `Unknown target: ${targetId}` }, 404);
          return json({ ok: true, data: updated });
        }

        if (path === '/node/images/register' && method === 'POST') {
          const body = await readJsonBody(request);
          const filePath = typeof body.path === 'string' ? body.path.trim() : '';
          if (!filePath) return json({ ok: false, error: 'path is required' }, 400);
          try {
            const registered = await catalog.registerImage(
              filePath,
              parseTargetSidecar(body) ?? {},
            );
            if (!registered)
              return json({ ok: false, error: 'Image could not be registered' }, 400);
            return json({ ok: true, data: registered }, 201);
          } catch (error) {
            return json(
              {
                ok: false,
                error: error instanceof Error ? error.message : 'Image registration failed',
              },
              400,
            );
          }
        }

        return json({ ok: false, error: 'Not Found' }, 404);
      } catch (error) {
        return json(
          { ok: false, error: error instanceof Error ? error.message : 'Internal error' },
          500,
        );
      }
    },
    websocket: {
      open(ws) {
        const { machineId } = ws.data;
        let clients = socketClients.get(machineId);
        if (!clients) {
          clients = new Set();
          socketClients.set(machineId, clients);
        }
        clients.add(ws);
        const machine = machines.get(machineId);
        if (!machine) {
          ws.send(JSON.stringify({ type: 'error', error: `Machine not found: ${machineId}` }));
          return;
        }
        ws.send(JSON.stringify({ type: 'status', machine }));
      },
      async message(ws, raw) {
        const { machineId } = ws.data;
        let message: MachineStreamClientMessage;
        try {
          message = JSON.parse(String(raw)) as MachineStreamClientMessage;
        } catch {
          ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON message' }));
          return;
        }
        try {
          if (message.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }));
            return;
          }
          if (message.type === 'status') {
            const machine = machines.get(machineId);
            if (!machine) {
              ws.send(JSON.stringify({ type: 'error', error: `Machine not found: ${machineId}` }));
              return;
            }
            ws.send(JSON.stringify({ type: 'status', machine }));
            return;
          }
          if (message.type === 'exec') {
            const execId = typeof message.id === 'string' ? message.id : '';
            if (!execId) {
              ws.send(JSON.stringify({ type: 'error', error: 'exec requires an id' }));
              return;
            }
            try {
              const result = await machines.exec(
                machineId,
                {
                  command: message.command,
                  args: message.args,
                  cwd: message.cwd,
                },
                {
                  onStdout: (data) =>
                    ws.send(JSON.stringify({ type: 'exec.stdout', id: execId, data })),
                  onStderr: (data) =>
                    ws.send(JSON.stringify({ type: 'exec.stderr', id: execId, data })),
                },
              );
              ws.send(JSON.stringify({ type: 'exec.exit', id: execId, code: result.exit_code }));
            } catch (error) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  error: error instanceof Error ? error.message : 'exec failed',
                }),
              );
            }
          }
        } catch (error) {
          try {
            ws.send(
              JSON.stringify({
                type: 'error',
                error: error instanceof Error ? error.message : 'stream error',
              }),
            );
          } catch {
            /* socket already closed */
          }
        }
      },
      close(ws) {
        const clients = socketClients.get(ws.data.machineId);
        clients?.delete(ws);
        if (clients && clients.size === 0) socketClients.delete(ws.data.machineId);
      },
    },
  });

  const port = server.port ?? options.port ?? resolveNodePort();
  if (options.enableMdns !== false) {
    mdns = startMdnsAdvertiser({
      instanceLabel: nodeName,
      port,
      nodeId,
      nodeName,
      hostOsName: hostOs.name,
      hostName: options.hostname,
    });
  }

  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    pairing,
    ledger,
    catalog,
    machines,
    issuePairingToken: (ttlMs?: number) => pairing.issuePairingToken(ttlMs),
    manifest,
    async stop() {
      mdns?.close();
      mdns = null;
      machines.shutdown();
      server.stop(true);
    },
  };
}
