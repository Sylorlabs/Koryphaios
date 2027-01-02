import { describe, expect, it } from 'vitest';
import {
  acpAgentLabel,
  agentStatusBadge,
  customAgentRequestBody,
  describeProbe,
  draftFromListing,
  emptyCustomAgentDraft,
  formatCommandLine,
  partitionAgentListing,
  splitArgs,
  validateCustomAgentDraft,
  type AgentListing,
} from './agent-registry';

const custom: AgentListing = {
  id: 'my-agent',
  name: 'My Agent',
  source: 'custom',
  status: 'ready',
  providerName: 'acp:my-agent',
  command: '/opt/agents/my-agent',
  args: ['acp'],
};
const detected: AgentListing = {
  id: 'goose',
  name: 'Goose',
  source: 'autodetect',
  status: 'available',
  command: '/usr/local/bin/goose',
  args: ['acp'],
  argsVerified: false,
};
const registry: AgentListing = {
  id: 'agoragentic-acp',
  name: 'Agoragentic',
  source: 'registry',
  status: 'not-added',
  registryId: 'agoragentic-acp',
  install: {
    kind: 'npx',
    command: 'npx',
    args: ['-y', 'agoragentic-mcp@1.3.0', '--acp'],
    instructions: 'Runs via npx',
  },
  command: 'npx',
  args: ['-y', 'agoragentic-mcp@1.3.0', '--acp'],
};

describe('agent registry helpers', () => {
  it('splits the merged listing into the three tabs in order', () => {
    const p = partitionAgentListing([registry, custom, detected]);
    expect(p.custom.map((a) => a.id)).toEqual(['my-agent']);
    expect(p.installed.map((a) => a.id)).toEqual(['goose']);
    expect(p.registry.map((a) => a.id)).toEqual(['agoragentic-acp']);
  });

  it('labels every status the contract defines', () => {
    expect(agentStatusBadge('ready')).toEqual({ label: 'Ready', tone: 'success' });
    expect(agentStatusBadge('needs-probe').tone).toBe('warning');
    expect(agentStatusBadge('probe-failed').tone).toBe('error');
    expect(agentStatusBadge('available').label).toBe('Found on PATH');
    expect(agentStatusBadge('added').label).toBe('Added');
    expect(agentStatusBadge('not-added').label).toBe('Not added');
  });

  it('describes probe verdicts honestly', () => {
    expect(describeProbe(undefined)).toBe('Not probed yet');
    expect(
      describeProbe({ ok: false, checkedAt: 1, durationMs: 1, models: [], error: 'protocol 2' }),
    ).toBe('Failed: protocol 2');
    expect(
      describeProbe({
        ok: true,
        checkedAt: 1,
        durationMs: 1,
        models: ['a', 'b'],
        protocolVersion: 1,
        agentName: 'x',
      }),
    ).toBe('Passed · ACP v1 · x · 2 models');
    expect(describeProbe({ ok: true, checkedAt: 1, durationMs: 1, models: [] })).toContain(
      'agent default model',
    );
  });

  it('quotes command-line parts only when a shell needs it', () => {
    expect(formatCommandLine('npx', ['-y', 'pkg@1.0', '--acp'])).toBe('npx -y pkg@1.0 --acp');
    expect(formatCommandLine('agent', ['two words', "it's"])).toBe(`agent 'two words' 'it'\\''s'`);
    expect(formatCommandLine(undefined)).toBe('');
  });

  it('prefills the form from suggestions without inventing anything', () => {
    const fromRegistry = draftFromListing(registry);
    expect(fromRegistry).toMatchObject({
      label: 'Agoragentic',
      command: 'npx',
      registryId: 'agoragentic-acp',
    });
    expect(fromRegistry.args).toEqual(['-y', 'agoragentic-mcp@1.3.0', '--acp']);
    expect(draftFromListing(detected).registryId).toBeUndefined();
  });

  it('validates drafts the way the backend does', () => {
    const base = { ...emptyCustomAgentDraft(), label: 'A', command: 'agent' };
    expect(validateCustomAgentDraft({ ...base, label: ' ' })).toMatch(/name/);
    expect(validateCustomAgentDraft({ ...base, command: '' })).toMatch(/command/);
    expect(validateCustomAgentDraft({ ...base, command: './bin/agent' })).toMatch(/absolute/);
    expect(validateCustomAgentDraft({ ...base, command: '/opt/agent' })).toBeNull();
    expect(validateCustomAgentDraft({ ...base, env: [{ name: 'lower', value: 'x' }] })).toMatch(
      /UPPER_SNAKE/,
    );
    expect(validateCustomAgentDraft({ ...base, env: [{ name: 'PATH', value: 'x' }] })).toMatch(
      /cannot be set/,
    );
    expect(validateCustomAgentDraft({ ...base, env: [{ name: 'DYLD_X', value: 'x' }] })).toMatch(
      /cannot be set/,
    );
    expect(
      validateCustomAgentDraft({
        ...base,
        env: [
          { name: 'TOKEN', value: 'a' },
          { name: 'TOKEN', value: 'b' },
        ],
      }),
    ).toMatch(/twice/);
    expect(validateCustomAgentDraft({ ...base, env: [{ name: '', value: '' }] })).toBeNull();
  });

  it('builds the POST body and drops empty env values', () => {
    const body = customAgentRequestBody(
      {
        ...emptyCustomAgentDraft(),
        label: ' My Agent ',
        command: ' /opt/a ',
        args: ['acp'],
        env: [
          { name: 'TOKEN', value: 's3cret' },
          { name: 'EMPTY', value: '' },
        ],
        permissionProfile: 'read-only',
        registryId: 'reg',
      },
      true,
    );
    expect(body).toEqual({
      label: 'My Agent',
      command: '/opt/a',
      args: ['acp'],
      env: { TOKEN: 's3cret' },
      permissionProfile: 'read-only',
      cwdPolicy: 'workspace',
      registryId: 'reg',
      probe: true,
    });
    expect(
      customAgentRequestBody({ ...emptyCustomAgentDraft(), label: 'a', command: 'b' }, false),
    ).not.toHaveProperty('env');
  });

  it('splits pasted arguments respecting quotes', () => {
    expect(splitArgs('--flag "two words" \'x y\' z')).toEqual(['--flag', 'two words', 'x y', 'z']);
    expect(splitArgs('   ')).toEqual([]);
  });

  it('names acp providers by their user label', () => {
    expect(acpAgentLabel('acp:my-agent', [custom])).toBe('My Agent');
    expect(acpAgentLabel('acp:other', [custom])).toBe('other (agent)');
  });

  it('assigns light-and-dark-safe brand colors to promoted and monochrome agents', async () => {
    const { agentIconColor } = await import('./agent-registry');
    const keys = [
      'kiro',
      'junie',
      'factory',
      'factory-droid',
      'goose',
      'cortexcode',
      'cortex-code',
      'amp',
      'amp-acp',
      'auggie',
      'cursor',
      'opencode',
      'kimi',
      'grok',
      'qoder',
      'hermes',
      'freebuff',
    ];
    for (const key of keys) {
      const color = agentIconColor({ id: key });
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      // Never near-white (which vanishes on light icon tiles).
      expect(color.toLowerCase()).not.toBe('#e2e8f0');
      expect(color.toLowerCase()).not.toBe('#f8fafc');
    }
    expect(agentIconColor({ id: 'totally-custom-acp-agent' })).toMatch(/^hsl\(\d+ 68% 48%\)$/);
  });
});
