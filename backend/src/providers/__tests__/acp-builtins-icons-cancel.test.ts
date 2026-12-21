import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectBuiltinAgentTools } from '../acp/builtins';
import { loadAcpIcons, resetAcpIconCacheForTesting } from '../acp/icons';
import {
  AcpProbeCancelledError,
  addCustomAcpAgent,
  listAcpAgents,
  type AcpAgentHost,
} from '../acp/agent-service';
import { loadAcpAgentDefinitions } from '../acp/agent-store';

const HOST = 'https://cdn.agentclientprotocol.com/registry/v1/latest';
const svg = (body = '<svg/>', type = 'image/svg+xml') =>
  new Response(body, { headers: { 'content-type': type } });

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kory-acp-builtins-'));
  resetAcpIconCacheForTesting();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('built-in agent tools', () => {
  it('links registry entries to the built-in provider and reports what is on PATH', async () => {
    const listing = await listAcpAgents({
      root,
      iconLoad: async () =>
        new Map([[`${HOST}/antigravity-acp.svg`, 'data:image/svg+xml;base64,eA==']]),
      detectBuiltins: () =>
        detectBuiltinAgentTools((bin) => (bin === 'agy' ? '/opt/bin/agy' : null)),
      registryFetch: async () => ({
        ok: true,
        url: `${HOST}/registry.json`,
        fetchedAt: 1,
        source: 'network',
        entries: [
          {
            id: 'antigravity-acp',
            name: 'Google Antigravity',
            icon: `${HOST}/antigravity-acp.svg`,
            install: { kind: 'binary', instructions: 'x' },
          },
          { id: 'amp-acp', name: 'Amp', install: { kind: 'binary', instructions: 'x' } },
          { id: 'crow-cli', name: 'crow-cli', install: { kind: 'binary', instructions: 'x' } },
          {
            id: 'unregistered-third-party-agent',
            name: 'Third-Party ACP',
            install: { kind: 'binary', instructions: 'x' },
          },
        ],
      }),
    });
    const antigravity = listing.agents.find((a) => a.id === 'antigravity-acp');
    expect(antigravity?.builtinProvider).toBe('antigravity');
    expect(antigravity?.iconData).toStartWith('data:image/svg+xml;base64,');
    expect(listing.agents.find((a) => a.id === 'amp-acp')?.builtinProvider).toBe('amp');
    expect(listing.agents.find((a) => a.id === 'crow-cli')?.builtinProvider).toBe('crow-cli');
    expect(
      listing.agents.find((a) => a.id === 'unregistered-third-party-agent')?.builtinProvider,
    ).toBeUndefined();
    expect(listing.builtins.find((t) => t.provider === 'antigravity')).toMatchObject({
      installed: true,
      binaryPath: '/opt/bin/agy',
    });
    expect(listing.builtins.find((t) => t.provider === 'devin')?.installed).toBe(false);
  });

  it('maps existing API-key providers to their ACP registry entries', () => {
    const tools = detectBuiltinAgentTools(() => null);
    const mapped = [
      ['bob', 'bob'],
      ['cline', 'cline'],
      ['aistudio', 'gemini'],
      ['copilot', 'github-copilot-cli'],
      ['gitlab', 'gitlab-duo'],
      ['kilocode', 'kilo'],
      ['minimax', 'minimax-code'],
      ['mistral', 'mistral-vibe'],
      ['qwen', 'qwen-code'],
      ['zai', 'glm-acp-agent'],
    ] as const;
    for (const [provider, registryId] of mapped) {
      const tool = tools.find((item) => item.provider === provider);
      expect(tool?.registryIds).toContain(registryId);
      expect(tool?.apiProvider).toBe(true);
    }
  });
});

describe('registry icons', () => {
  it('fetches only the registry host, accepts only small SVGs, and caches', async () => {
    const requested: string[] = [];
    const fetchImpl = (async (url: string) => {
      requested.push(url);
      if (url.endsWith('big.svg')) return svg('x'.repeat(40_000));
      if (url.endsWith('html.svg')) return svg('<html/>', 'text/html');
      return svg();
    }) as unknown as typeof fetch;
    const urls = [
      `${HOST}/ok.svg`,
      `${HOST}/big.svg`,
      `${HOST}/html.svg`,
      'https://evil.example/ok.svg',
      'http://cdn.agentclientprotocol.com/plain.svg',
    ];
    const first = await loadAcpIcons(urls, fetchImpl);
    expect([...first.keys()]).toEqual([`${HOST}/ok.svg`]);
    expect(requested).toHaveLength(3);
    await loadAcpIcons(urls, fetchImpl);
    expect(requested).toHaveLength(3);
  });
});

describe('cancelling an add', () => {
  it('ends the probe at once and saves nothing', async () => {
    const registered: string[] = [];
    const host: AcpAgentHost = {
      registerAcpAgentProvider: (def) => registered.push(def.id),
      removeAcpAgentProvider: () => {},
    };
    const abort = new AbortController();
    const children: ReturnType<typeof spawn>[] = [];
    // A real child that never answers the handshake.
    const spawnChild = ((_command: string, _args: string[], options: object) => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
      children.push(child);
      setTimeout(() => abort.abort(), 50);
      return child;
    }) as unknown as typeof spawn;
    const started = Date.now();
    await expect(
      addCustomAcpAgent(
        host,
        { label: 'Slow', command: '/opt/slow', env: { SLOW_TOKEN: 'x' } },
        { root, spawnChild, signal: abort.signal },
      ),
    ).rejects.toBeInstanceOf(AcpProbeCancelledError);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(loadAcpAgentDefinitions(root)).toEqual([]);
    expect(registered).toEqual([]);
    expect(children).toHaveLength(1);
    if (children[0]!.exitCode === null && children[0]!.signalCode === null) {
      await new Promise((resolve) => children[0]!.once('exit', resolve));
    }
    expect(children[0]!.exitCode !== null || children[0]!.signalCode !== null).toBe(true);
  });
});
