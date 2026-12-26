import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { runAgentCli } from '../../../../scripts/kory-cli';

interface CapturedRequest {
  method: string;
  path: string;
  body: unknown;
}

const node = {
  id: 'node-1',
  name: 'ROG G713PV',
  host: '192.168.1.50',
  port: 7777,
  is_local: false,
  online: true,
  error: null,
  manifest: {
    protocol: 1,
    node_id: 'node-1',
    name: 'ROG G713PV',
    host_os: 'linux',
    host_os_name: 'CachyOS Linux',
    icon_id: 'cachyos',
    arch: 'x64',
    capacity: {
      total: { cpus: 16, ram_mb: 32768 },
      reserved: { cpus: 2, ram_mb: 2048 },
      allocated: { cpus: 0, ram_mb: 0 },
      available: { cpus: 14, ram_mb: 30720 },
    },
    kvm: { available: true, device_path: '/dev/kvm' },
    targets: [
      {
        id: 'host',
        node_id: 'node-1',
        display_name: 'This Machine',
        kind: 'host_cgroup',
        isolation: 'host-cgroup',
        os_family: 'linux',
        icon_id: 'cachyos',
        base_os: 'CachyOS Linux',
        backend: 'host_cgroup',
        gui_capable: false,
        min_ram_mb: 512,
        default_ram_mb: 2048,
        default_cpus: 2,
        available: true,
        unavailable_reason: null,
        boot_estimate_sec: 0,
        image_path: null,
        source: 'host',
      },
    ],
    health: 'ok',
    tools: {
      osinfo_detect: true,
      virt_inspector: true,
      qemu_img: true,
      qemu_system: true,
      systemd_run: true,
    },
    server_time: 1,
  },
};

const machine = {
  id: 'm-abc123',
  node_id: 'node-1',
  target_id: 'host',
  status: 'running',
  cpus: 4,
  ram_mb: 4096,
  ttl_sec: 900,
  gui: true,
  workspace_mode: 'repo-synced',
  isolation: 'host-cgroup',
  created_at: 1,
  expires_at: 2,
};

const captured: CapturedRequest[] = [];
let server: ReturnType<typeof Bun.serve>;
let baseUrl = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method;
      let body: unknown;
      if (method !== 'GET' && method !== 'DELETE') {
        body = await request.json().catch(() => undefined);
      }
      captured.push({ method, path, body });
      if (path === '/api/health') return Response.json({ ok: true, version: 'test' });
      if (path === '/api/auth/session' && method === 'POST')
        return Response.json({ bearerToken: 'Bearer test-token' });
      if (path === '/api/compute-nodes' && method === 'GET')
        return Response.json({ ok: true, data: { nodes: [node] } });
      if (path === '/api/compute-nodes/discover')
        return Response.json({
          ok: true,
          data: {
            nodes: [
              {
                name: 'ROG G713PV',
                host: '192.168.1.50',
                port: 7777,
                node_id: 'node-1',
                os: 'CachyOS Linux',
              },
            ],
          },
        });
      if (path === '/api/compute-nodes/pair') return Response.json({ ok: true, data: node });
      if (path === '/api/compute-nodes/node-1/inspect')
        return Response.json({
          ok: true,
          data: {
            node,
            manifest: node.manifest,
            capacity: node.manifest.capacity,
            targets: node.manifest.targets,
          },
        });
      if (path === '/api/compute-nodes/setup-prompt')
        return Response.json({
          ok: true,
          data: {
            target_os: 'linux',
            command: 'bun run koryphaios-node start',
            prompt: 'Set up this Linux machine as a Koryphaios compute node.',
          },
        });
      if (path === '/api/compute-nodes/machines' && method === 'GET')
        return Response.json({ ok: true, data: { machines: [machine], errors: [] } });
      if (path === '/api/compute-nodes/machines' && method === 'POST')
        return Response.json({ ok: true, data: { machine, capacity: node.manifest.capacity } });
      if (path === '/api/compute-nodes/machines/node-1/m-abc123/exec')
        return Response.json({
          ok: true,
          data: { exit_code: 0, stdout: 'hi\n', stderr: '', timed_out: false },
        });
      if (path === '/api/compute-nodes/machines/node-1/m-abc123' && method === 'DELETE')
        return Response.json({
          ok: true,
          data: { machine: { ...machine, status: 'stopped' }, capacity: node.manifest.capacity },
        });
      return Response.json({ ok: false, error: `unhandled ${method} ${path}` }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

async function runCli(args: string[]): Promise<{ code: number; stdout: string; error?: string }> {
  let stdout = '';
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await runAgentCli(['--url', baseUrl, ...args]);
    return { code, stdout };
  } catch (error) {
    return { code: 1, stdout, error: error instanceof Error ? error.message : String(error) };
  } finally {
    process.stdout.write = original;
  }
}

describe('CLI --json contract for node and machine commands', () => {
  it('node list emits a stable JSON payload', async () => {
    const result = await runCli(['node', 'list', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { nodes: Array<{ id: string; name: string }> };
    expect(parsed.nodes[0]).toMatchObject({ id: 'node-1', name: 'ROG G713PV' });
  });

  it('node discover scans the LAN through the backend', async () => {
    captured.length = 0;
    const result = await runCli(['node', 'discover', '--timeout', '400', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      nodes: Array<{ node_id: string; host: string; port: number }>;
    };
    expect(parsed.nodes[0]).toMatchObject({ node_id: 'node-1', host: '192.168.1.50', port: 7777 });
    expect(captured.find((req) => req.path === '/api/compute-nodes/discover')?.body).toEqual({
      timeout_ms: 400,
    });
  });

  it('node pair sends host, node port, and token and prints the paired node', async () => {
    captured.length = 0;
    const result = await runCli([
      'node',
      'pair',
      '--host',
      '192.168.1.50',
      '--node-port',
      '7777',
      '--token',
      'pairing_token_1234567890',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { id: string };
    expect(parsed.id).toBe('node-1');
    expect(captured.find((req) => req.path === '/api/compute-nodes/pair')?.body).toEqual({
      host: '192.168.1.50',
      port: 7777,
      token: 'pairing_token_1234567890',
    });
  });

  it('node pair without a token fails clearly', async () => {
    const result = await runCli(['node', 'pair', '--host', '192.168.1.50', '--json']);
    expect(result.code).toBe(1);
    expect(result.error).toContain('--token');
  });

  it('node inspect returns capacity and detected targets', async () => {
    const result = await runCli(['node', 'inspect', 'node-1', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      id: string;
      manifest: { capacity: { available: { cpus: number; ram_mb: number } }; targets: unknown[] };
    };
    expect(parsed.id).toBe('node-1');
    expect(parsed.manifest.capacity.available).toEqual({ cpus: 14, ram_mb: 30720 });
    expect(parsed.manifest.targets).toHaveLength(1);
  });

  it('node setup-prompt prints a self-contained prompt', async () => {
    const result = await runCli(['node', 'setup-prompt', '--target-os', 'linux', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      target_os: string;
      prompt: string;
      command: string;
    };
    expect(parsed.target_os).toBe('linux');
    expect(parsed.prompt).toContain('compute node');
    expect(parsed.command).toContain('koryphaios-node');
  });

  it('machine spawn forwards allocation flags and prints JSON', async () => {
    captured.length = 0;
    const result = await runCli([
      'machine',
      'spawn',
      '--node',
      'node-1',
      '--target',
      'host',
      '--cpus',
      '4',
      '--ram',
      '4096',
      '--gui',
      '--ttl',
      '900',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { machine: { id: string; status: string } };
    expect(parsed.machine).toMatchObject({ id: 'm-abc123', status: 'running' });
    expect(
      captured.find((req) => req.method === 'POST' && req.path === '/api/compute-nodes/machines')
        ?.body,
    ).toEqual({
      node_id: 'node-1',
      target_id: 'host',
      cpus: 4,
      ram_mb: 4096,
      ttl_sec: 900,
      gui: true,
    });
  });

  it('machine list filters by node and prints JSON', async () => {
    const result = await runCli(['machine', 'list', '--node', 'node-1', '--json']);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as {
      machines: Array<{ id: string }>;
      errors: unknown[];
    };
    expect(parsed.machines[0]?.id).toBe('m-abc123');
    expect(parsed.errors).toEqual([]);
  });

  it('machine exec runs the command after -- and returns its output and exit code', async () => {
    captured.length = 0;
    const result = await runCli([
      'machine',
      'exec',
      'm-abc123',
      '--node',
      'node-1',
      '--json',
      '--',
      'echo',
      'hi',
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { exit_code: number; stdout: string };
    expect(parsed.exit_code).toBe(0);
    expect(parsed.stdout).toBe('hi\n');
    expect(
      captured.find((req) => req.path === '/api/compute-nodes/machines/node-1/m-abc123/exec')?.body,
    ).toEqual({ command: 'echo', args: ['hi'] });
  });

  it('machine stop deletes the machine and releases resources', async () => {
    captured.length = 0;
    const result = await runCli([
      'machine',
      'stop',
      'm-abc123',
      '--node',
      'node-1',
      '--destroy',
      '--json',
    ]);
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { machine: { status: string } };
    expect(parsed.machine.status).toBe('stopped');
    expect(captured.find((req) => req.method === 'DELETE')?.path).toBe(
      '/api/compute-nodes/machines/node-1/m-abc123',
    );
  });
});
