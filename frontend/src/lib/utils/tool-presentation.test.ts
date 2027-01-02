import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NOTE_TOOL_NAMES } from '@koryphaios/shared';
import type { FeedEntryLocal } from '$lib/types';
import { toolPresentation } from './tool-presentation';
import { mcpRegistryIconUrl } from './mcp-registry-icon';
import { activityGlyphs, activityGlyphOrder } from '$lib/components/activity-glyphs';
import { setSessionMcpToolRegistry } from '$lib/stores/mcp-tool-registry.svelte';
import { notifySessionRemoved } from '$lib/stores/session-removal';

function entry(name: string, input: Record<string, unknown> = {}, output?: string): FeedEntryLocal {
  return {
    id: 'tool',
    timestamp: 100,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: '',
    type: output === undefined ? 'tool_call' : 'tool_result',
    metadata: {
      toolCall: { id: 'call', name, input },
      ...(output !== undefined && { toolResult: { callId: 'call', name, output, isError: false } }),
    },
  };
}

describe('tool activity presentation', () => {
  it('never labels Devin dispatching to Kory as an MCP tool', () => {
    const rows = [
      [entry('mcp_call_tool', { command: 'git status' }, 'ok'), 'Ran', 'git status'],
      [entry('mcp_call_tool', { path: 'a/b.ts', old_str: 'x' }, 'ok'), 'Edited', 'b.ts'],
      [
        entry(
          'mcp_call_tool',
          { server_name: 'kory', tool_name: 'kory__bash', arguments: { command: 'ls' } },
          'ok',
        ),
        'Ran',
        'ls',
      ],
      [entry('mcp_list_tools', { server_name: 'kory' }, 'ok'), 'Checked', 'available tools'],
      [
        entry('skill', { skill: 'backend-engineering' }, 'ok'),
        'Used skill',
        '“backend-engineering”',
      ],
    ] as const;
    for (const [row, action, target] of rows) {
      expect(toolPresentation(row)).toMatchObject({ action, target, mcpIdentity: '' });
    }
  });

  it('keeps the third-party server Devin dispatches to', () => {
    const row = entry('mcp_call_tool', { server_name: 'linear', tool_name: 'get_issue' }, 'ok');
    expect(toolPresentation(row).mcpIdentity).toBe('linear MCP · get_issue');
  });

  it('uses chat titles for completed chat sends when the session is not in the local sidebar', () => {
    const row = entry(
      'send_to_chat',
      { sessionId: 'chat-id' },
      'Turn started in "Fix cross chat identity" (chat-id), run run-1.',
    );
    expect(toolPresentation(row)).toMatchObject({
      action: 'Sent message to chat',
      target: 'Fix cross chat identity',
    });
  });

  it('preserves exact identifiers and does not display invented placeholder tool names', () => {
    expect(toolPresentation(entry('custom_lookup', {}, 'done'))).toMatchObject({
      toolName: 'custom_lookup',
      target: 'custom_lookup',
    });
    expect(toolPresentation(entry('generic', {}, 'done'))).toMatchObject({
      toolName: '',
      action: 'Completed',
      target: 'Tool name unavailable',
    });
    const knownCall = entry('kory__read_file', { path: 'README.md' }, 'done');
    (knownCall.metadata!.toolResult as { name: string }).name = 'generic';
    expect(toolPresentation(knownCall)).toMatchObject({
      toolName: 'kory__read_file',
      target: 'README.md',
    });
  });

  it('displays sandbox tool identifiers and recognizes Codex native action inputs', () => {
    expect(
      toolPresentation(entry('freebuff_sandbox__read_file', { path: 'src/a.ts' }, 'done')),
    ).toMatchObject({ toolName: 'read_file', kind: 'file', action: 'Read', target: 'a.ts' });
    expect(
      toolPresentation(entry('command_execution', { command: 'git status' }, 'clean')),
    ).toMatchObject({
      toolName: 'command_execution',
      kind: 'command',
      target: 'git status',
      icon: 'git',
    });
    expect(
      toolPresentation(
        entry('file_change', { changes: [{ path: 'src/a.ts', diff: '+new' }] }, 'done'),
      ),
    ).toMatchObject({ kind: 'file', paths: ['src/a.ts'], target: 'a.ts' });
  });

  it('marks a page fetch with its own icon instead of the web-search globe', () => {
    expect(
      toolPresentation(entry('kory__web_fetch', { url: 'https://example.com/a' })),
    ).toMatchObject({
      action: 'Fetching',
      icon: 'fetch',
      intent: 'read',
      target: 'https://example.com/a',
    });
    expect(
      toolPresentation(entry('read_url', { url: 'https://example.com/a' }, 'body')),
    ).toMatchObject({
      action: 'Fetched',
      icon: 'fetch',
    });
    // Searching the web still belongs to the globe.
    expect(toolPresentation(entry('web_search', { query: 'theme tokens' }, 'hits')).icon).toBe(
      'web',
    );
  });

  it('turns a computer-use result into an inspectable target and action receipt', () => {
    const item = entry(
      'computer_click',
      { appId: 'com.example.Editor', windowId: 'window-7', elementId: 'save-1' },
      JSON.stringify({
        computerUse: {
          version: 1,
          action: 'computer_click',
          status: 'completed',
          target: { appId: 'com.example.Editor', windowId: 'window-7', title: 'Editor', pid: 42 },
          elementId: 'save-1',
          message: 'Clicked Save',
        },
      }),
    );
    expect(toolPresentation(item)).toMatchObject({
      action: 'Clicked',
      icon: 'computer',
      target: 'Editor · com.example.Editor',
      computerUse: { elementId: 'save-1', status: 'completed' },
    });
  });

  it.each(NOTE_TOOL_NAMES)('recognizes %s in both running and completed MCP forms', (name) => {
    const running = toolPresentation(entry(`mcp__kory__kory__${name}`));
    const completed = toolPresentation(entry(`functions.kory__${name}`, {}, '{}'));
    expect(running.workspace).toBe(true);
    expect(completed.workspace).toBe(true);
    expect(running.icon).not.toBe('tool');
    expect(running.action).not.toBe('Using');
    expect(completed.action).not.toBe('Used');
    expect(completed.action).not.toBe(running.action);
    expect(completed.icon).toBe(running.icon);
    expect(completed.intent).toBe(running.intent);
  });

  it.each([
    ['read_note', { title: 'Research' }, 'Reading', 'Read', 'note', 'note Research'],
    ['create_note', { title: 'Research' }, 'Creating', 'Created', 'note', 'note Research'],
    [
      'update_note',
      { id: 'n1', newTitle: 'Findings' },
      'Editing',
      'Edited',
      'note',
      'note Findings',
    ],
    ['delete_note', { title: 'Research' }, 'Trashing', 'Trashed', 'note', 'note Research'],
    ['read_note_base', { baseId: 'b1' }, 'Reading', 'Read', 'base', 'Base b1'],
    ['query_note_base', { baseName: 'Projects' }, 'Querying', 'Queried', 'base', 'Base Projects'],
    ['create_note_base', { name: 'Projects' }, 'Creating', 'Created', 'base', 'Base Projects'],
    [
      'update_note_base',
      { baseId: 'b1', name: 'Projects' },
      'Editing',
      'Edited',
      'base',
      'Base Projects',
    ],
    ['get_note_graph_summary', {}, 'Reading', 'Read', 'network', 'note network'],
    [
      'link_notes',
      { fromTitle: 'Research', toTitle: 'Findings' },
      'Linking',
      'Linked',
      'network',
      'notes · Research → Findings',
    ],
    [
      'create_note_canvas',
      { document: { name: 'Sprint' } },
      'Creating',
      'Created',
      'canvas',
      'canvas Sprint',
    ],
    [
      'patch_note_canvas',
      { noteId: 'n1', name: 'Sprint' },
      'Editing',
      'Edited',
      'canvas',
      'canvas Sprint',
    ],
    [
      'set_note_property',
      { noteId: 'n1', key: 'priority' },
      'Updating',
      'Updated',
      'properties',
      'property priority · n1',
    ],
    [
      'add_note_attachment',
      { noteId: 'n1', filename: 'evidence.md' },
      'Adding',
      'Added',
      'attachment',
      'note attachment · evidence.md',
    ],
  ] as const)(
    'describes %s with its own surface and action',
    (name, input, running, completed, icon, target) => {
      expect(toolPresentation(entry(name, input))).toMatchObject({ action: running, icon, target });
      expect(toolPresentation(entry(name, input, '{}'))).toMatchObject({
        action: completed,
        icon,
        target,
      });
    },
  );

  it('uses returned Base and canvas names when reading by ID', () => {
    expect(
      toolPresentation(entry('read_note_base', { baseId: 'b1' }, '{"name":"Projects"}')).target,
    ).toBe('Base Projects');
    expect(
      toolPresentation(
        entry('read_note_canvas', { noteId: 'n1' }, '{"document":{"name":"Sprint"}}'),
      ).target,
    ).toBe('canvas Sprint');
  });

  it('distinguishes file creation, editing and deletion patches', () => {
    const created = toolPresentation(
      entry(
        'apply_patch',
        { patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+new\n*** End Patch' },
        'done',
      ),
    );
    const edited = toolPresentation(
      entry(
        'apply_patch',
        { patchText: '*** Begin Patch\n*** Update File: src/new.ts\n-old\n+new\n*** End Patch' },
        'done',
      ),
    );
    const deleted = toolPresentation(
      entry(
        'apply_patch',
        { patchText: '*** Begin Patch\n*** Delete File: src/new.ts\n*** End Patch' },
        'done',
      ),
    );
    expect(created).toMatchObject({ action: 'Created', icon: 'file-create', target: 'new.ts' });
    expect(edited).toMatchObject({ action: 'Edited', icon: 'file-edit', target: 'new.ts' });
    expect(deleted).toMatchObject({ action: 'Deleted', icon: 'file-delete', target: 'new.ts' });
  });

  it.each([
    ['kory__grep', { pattern: 'theme' }, 'search', 'theme'],
    ['kory__read_file', { path: 'src/theme.ts' }, 'file-read', 'theme.ts'],
    ['kory__bash', { command: 'bun run check' }, 'command', 'bun run check'],
  ])('resolves a failed MCP dispatcher to %s', (destination, args, icon, target) => {
    const item = entry(
      'call_mcp_tool',
      { tool_name: destination, arguments: args },
      'Access denied',
    );
    (item.metadata!.toolResult as { isError: boolean }).isError = true;
    expect(toolPresentation(item)).toMatchObject({
      toolName: destination,
      input: args,
      failed: true,
      icon,
      target,
    });
  });

  it('recovers a failed destination from the exact validation diagnostic in a legacy transcript', () => {
    const item = entry(
      'call_mcp_tool',
      {},
      "Input validation error: Invalid arguments for tool kory__grep: data must have required property 'pattern'",
    );
    (item.metadata!.toolResult as { isError: boolean }).isError = true;
    expect(toolPresentation(item)).toMatchObject({ name: 'grep', icon: 'search', failed: true });
  });

  it('does not guess a tool from an unrelated path-access error', () => {
    const item = entry(
      'call_mcp_tool',
      {},
      'Error: Access denied. Path is outside allowed directories',
    );
    (item.metadata!.toolResult as { isError: boolean }).isError = true;
    expect(toolPresentation(item).name).toBe('call_mcp_tool');
  });

  it('accepts recorded camelCase dispatch and serialized arguments', () => {
    const item = entry(
      'call_mcp_tool',
      { toolName: 'kory__grep', arguments: '{"pattern":"theme"}' },
      'found',
    );
    expect(toolPresentation(item)).toMatchObject({ name: 'grep', input: { pattern: 'theme' } });
  });

  it('shows the external MCP server for a namespaced or archived call', () => {
    expect(toolPresentation(entry('mcp__github__list_issues', {}, 'done'))).toMatchObject({
      name: 'list_issues',
      mcpServer: 'github',
      mcpIdentity: 'github MCP · list_issues',
    });
  });

  it.each(['mcp__kory__kory__read_file', 'kory__read_file'])(
    'presents the internal bridge %s as a native file action',
    (name) => {
      expect(toolPresentation(entry(name, { path: 'README.md' }, 'Readme'))).toMatchObject({
        name: 'read_file',
        mcpServer: 'kory',
        mcpIdentity: '',
        internalBridge: true,
        nativeActivity: true,
        action: 'Read',
        target: 'README.md',
        icon: 'file-read',
      });
    },
  );

  it('shows the actual server and destination for a successful dispatcher call', () => {
    expect(
      toolPresentation(
        entry(
          'call_mcp_tool',
          {
            server_name: 'github',
            tool_name: 'list_issues',
            arguments: { repo: 'app' },
          },
          'issues',
        ),
      ),
    ).toMatchObject({
      name: 'list_issues',
      mcpServer: 'github',
      action: 'Used GitHub integration',
      icon: 'mcp',
      target: 'list_issues',
      input: { repo: 'app' },
    });
  });

  it.each([
    ['read_file', { path: 'src/main.ts' }, 'Reading', 'Read', 'main.ts', 'file-read'],
    [
      'edit_file',
      { path: 'src/main.ts', old_str: 'old', new_str: 'new' },
      'Editing',
      'Edited',
      'main.ts',
      'file-edit',
    ],
    ['bash', { command: 'bun test' }, 'Running', 'Ran', 'bun test', 'command'],
    ['grep', { pattern: 'theme' }, 'Searching', 'Searched', 'theme', 'search'],
    ['ls', { path: 'src' }, 'Listing', 'Listed', 'src', 'folder'],
  ] as const)(
    'presents Antigravity %s as an operation without changing its recorded identity',
    (name, args, running, completed, target, icon) => {
      const input = { ServerName: 'kory', ToolName: `kory__${name}`, Arguments: args };
      const pending = entry('call_mcp_tool', input);
      const original = structuredClone(pending);
      expect(toolPresentation(pending)).toMatchObject({
        name,
        toolName: `kory__${name}`,
        mcpServer: 'kory',
        mcpIdentity: '',
        nativeActivity: true,
        action: running,
        target,
        icon,
        input: args,
      });
      expect(pending).toEqual(original);
      expect(toolPresentation(entry('call_mcp_tool', input, 'done'))).toMatchObject({
        action: completed,
        target,
        icon,
        mcpIdentity: '',
      });
    },
  );

  it('names an Antigravity native read_file target recorded with PascalCase Path', () => {
    const item = entry('read_file', {
      Path: '/Users/micah/.gemini/antigravity-cli/brain/run/steps/17/output.txt',
      StartLine: 1,
      EndLine: 350,
    });
    expect(toolPresentation(item)).toMatchObject({
      name: 'read_file',
      action: 'Reading',
      kind: 'file',
      icon: 'file-read',
      target: 'output.txt',
      paths: ['/Users/micah/.gemini/antigravity-cli/brain/run/steps/17/output.txt'],
    });
    expect(
      toolPresentation(entry('read_file', { Path: '/abs/kory__web_fetch.json' }, 'done')),
    ).toMatchObject({ action: 'Read', target: 'kory__web_fetch.json' });
  });

  it.each([
    ['View read file', { args: { FilePath: 'src/main.ts' } }],
    ['view_code_item', { AbsolutePath: 'src/main.ts' }],
    ['read_file', { locations: [{ path: 'src/main.ts' }] }],
  ] as const)('presents %s with a native read label and file path', (name, args) => {
    const running = entry(name, args);
    const completed = entry(name, args, 'done');
    const failed = entry(name, args, 'Access denied');
    (failed.metadata!.toolResult as { isError: boolean }).isError = true;
    for (const row of [running, completed, failed]) {
      const original = structuredClone(row);
      expect(toolPresentation(row)).toMatchObject({
        name: 'read_file',
        toolName: name,
        action: row.type === 'tool_call' ? 'Reading' : 'Read',
        failureLabel: 'Read file failed',
        target: 'main.ts',
        paths: ['src/main.ts'],
        mcpIdentity: '',
      });
      expect(row).toEqual(original);
    }
  });

  it('keeps unknown internal operations readable and unresolved dispatchers generic', () => {
    expect(toolPresentation(entry('kory__inspect_runtime'))).toMatchObject({
      target: 'inspect runtime',
      mcpIdentity: '',
      nativeActivity: true,
    });
    const unresolved = entry('call_mcp_tool', { ServerName: 'kory' });
    expect(toolPresentation(unresolved)).toMatchObject({
      name: 'call_mcp_tool',
      action: 'Running',
      target: 'tool',
      fields: [],
      mcpIdentity: '',
    });
  });

  it('makes a missing server/tool identity explicit without inventing a destination', () => {
    expect(toolPresentation(entry('call_mcp_tool', {}, 'output saved'))).toMatchObject({
      mcpServer: '',
      action: 'Used MCP tool',
      icon: 'mcp',
      target: 'MCP tool · identity unavailable',
    });
  });

  it('does not repeat the generic chats target for list_sessions activity', () => {
    const listed = toolPresentation(entry('list_sessions', {}, 'Found 4 chats'));
    expect(listed.action).toBe('Listed chats');
    expect(listed.target).toBe('');
  });

  it('resolves Antigravity native MCP argument casing to the named tool', () => {
    const item = entry(
      'call_mcp_tool',
      {
        ServerName: 'kory',
        ToolName: 'kory__rename_session',
        Arguments: { title: 'Rename support' },
      },
      'Session renamed to: Rename support',
    );
    expect(toolPresentation(item)).toMatchObject({
      name: 'rename_session',
      mcpServer: 'kory',
      mcpIdentity: '',
      input: { title: 'Rename support' },
      target: 'Rename support',
    });
  });

  it.each([
    'mcp_Research_team_lookup_topic',
    'mcp__Research_team__lookup_topic',
    'mcp__kory__kory__mcp_Research_team_lookup_topic',
  ])('resolves %s against the chat registration, including nested bridge calls', (name) => {
    const item = entry(name, {}, 'found');
    item.metadata!.sessionId = 'registry-chat';
    setSessionMcpToolRegistry('registry-chat', [
      { name: 'Research_team', tools: ['lookup_topic'] },
    ]);
    expect(toolPresentation(item)).toMatchObject({
      name: 'lookup_topic',
      mcpServer: 'Research_team',
      action: 'Used Research Team integration',
      icon: 'mcp',
      target: 'lookup_topic',
    });
    notifySessionRemoved('registry-chat');
  });

  it('uses disconnected registrations without borrowing another chat registry', () => {
    const item = entry('mcp_research_team_lookup_topic', {}, 'found');
    item.metadata!.sessionId = 'registry-a';
    setSessionMcpToolRegistry('registry-a', [{ name: 'research_team' }]);
    setSessionMcpToolRegistry('registry-b', [{ name: 'research', tools: ['team_lookup_topic'] }]);
    expect(toolPresentation(item).mcpIdentity).toBe('research_team MCP · lookup_topic');
    item.metadata!.sessionId = 'registry-b';
    expect(toolPresentation(item).mcpIdentity).toBe('research MCP · team_lookup_topic');
    notifySessionRemoved('registry-b');
    expect(toolPresentation(item).mcpServer).toBe('');
    notifySessionRemoved('registry-a');
  });

  it('presents MCP registration management as a native action', () => {
    expect(
      toolPresentation(
        entry('kory__manage_mcp_server', { action: 'add', name: 'research_team' }, 'added'),
      ),
    ).toMatchObject({
      nativeActivity: true,
      action: 'Added MCP server',
      target: 'research_team',
      mcpIdentity: '',
    });
  });

  it('presents manager delegation as an inspectable agent action', () => {
    expect(
      toolPresentation(
        entry('delegate_to_worker', {
          agentId: 'worker-1',
          agentName: 'Backend agent',
          domain: 'backend',
          task: 'Build the API',
        }),
      ),
    ).toMatchObject({ action: 'Delegating', icon: 'agent', target: 'Backend agent' });
    expect(
      toolPresentation(
        entry(
          'delegate_to_worker',
          {
            agentId: 'worker-1',
            agentName: 'Backend agent',
            domain: 'backend',
            task: 'Build the API',
          },
          'done',
        ),
      ),
    ).toMatchObject({ action: 'Delegated', icon: 'agent', target: 'Backend agent' });
  });

  it('assigns dedicated icons to context retrieval and Git commands while running and completed', () => {
    expect(
      toolPresentation(entry('fetch_context', { query: 'activity icon behavior' })),
    ).toMatchObject({ icon: 'context', complete: false });
    expect(
      toolPresentation(entry('fetch_context', { query: 'activity icon behavior' }, 'context')),
    ).toMatchObject({ icon: 'context', complete: true });
    expect(toolPresentation(entry('command_execution', { command: 'git status' }))).toMatchObject({
      icon: 'git',
      complete: false,
    });
    expect(
      toolPresentation(entry('command_execution', { command: 'git status' }, 'clean')),
    ).toMatchObject({ icon: 'git', complete: true });
  });

  it('keeps all 40 activity glyphs on smooth cubic-bezier curves with refined icon geometry', () => {
    expect(activityGlyphOrder).toHaveLength(40);
    const css = readFileSync(resolve(__dirname, '../components/activity-glyphs.css'), 'utf8');
    expect(css).not.toContain('steps(');
    expect(activityGlyphs['file-edit'].svg.match(/class="agi-ink"/g)).toHaveLength(1);
    expect(activityGlyphs['file-move'].svg).toContain('agi-move-right');
    expect(activityGlyphs['file-move'].svg).toContain('agi-move-left');
    expect(activityGlyphs.folder.svg).not.toContain('agi-dim');
    expect(activityGlyphs.web.svg).not.toContain('agi-land');
    expect(activityGlyphs.fetch.svg).toContain('agi-incoming');
    expect(activityGlyphs.fetch.svg).not.toContain('agi-fetch-stream');
    expect(activityGlyphs.attachment.svg).toContain('agi-attach-photo');
    expect(activityGlyphs.attachment.svg).toContain('agi-clip');
    expect(activityGlyphs.git.svg).toContain('agi-git-flow');
    expect(activityGlyphs.computer.svg).toContain('agi-cursor');
    expect(activityGlyphs.device.svg).toContain('agi-dev-left');
    expect(activityGlyphs.video.svg).toContain('agi-runner');
    expect(activityGlyphs.archive.svg).toContain('agi-archive-card');
    expect(activityGlyphs.monitor.svg).toContain('agi-monitor-hand');
    expect(activityGlyphs.goal.svg).toContain('agi-goal-arrow');
    expect(activityGlyphs.mcp.svg).toContain('agi-mcp-plug');
  });

  it('does not leave a Kory bridge tool on the generic gear icon', () => {
    const koryTools = [
      'add_checklist_item',
      'analyze-error',
      'archive_chat',
      'ask_manager',
      'ask_user',
      'bash',
      'batch_edit',
      'check_checklist_item',
      'commit_and_create_pr',
      'connect_custom_provider',
      'control_linked_device',
      'create_chat',
      'create_checklist',
      'create_goal',
      'create_note',
      'create_workflow_draft',
      'delegate_to_worker',
      'delete_checklist',
      'delete_file',
      'delete_note',
      'detect-errors',
      'diff',
      'edit_file',
      'edit_goal_checklist',
      'fetch_context',
      'forget',
      'fork_chat',
      'generate_image',
      'generate_video',
      'get_model_pricing',
      'get_note_backlinks',
      'get_note_graph_summary',
      'get_note_properties',
      'get_resource_budget',
      'get_usage_summary',
      'ghost_commit',
      'git_inspect',
      'git_switch',
      'glob',
      'grep',
      'interrupt_chat',
      'invoke_mcp_tool',
      'isolate_chat',
      'link_notes',
      'list_agent_messages',
      'list_checklists',
      'list_linked_devices',
      'list_mcp_tools',
      'list_media_models',
      'list_notes',
      'list_sessions',
      'list_workflows',
      'load_skill_detail',
      'ls',
      'manage_agents',
      'manage_context',
      'manage_desktop_ui',
      'manage_mcp_server',
      'manage_memory',
      'manage_settings',
      'manage_review_agents',
      'manage_skill_feeding',
      'merge_chat_back',
      'move_file',
      'patch',
      'propose_note_relationship',
      'prune_context',
      'query_note_base',
      'read_checklist',
      'read_file',
      'read_note',
      'read_session',
      'read_session_events',
      'read_terminal',
      'recall',
      'recall_notes',
      'record_work_note',
      'remember',
      'rename_session',
      'render_note',
      'request_critic_review',
      'request_manager_relay',
      'retrieve_note_context',
      'review_note_relationship',
      'schedule_monitor',
      'search_chats',
      'search_notes',
      'send_agent_message',
      'send_to_chat',
      'set_chat_mode',
      'set_note_property',
      'shell_manage',
      'start_workflow',
      'suggest-fixes',
      'suggest_next_step',
      'transfer_session',
      'unlink_notes',
      'update_checklist',
      'update_goal',
      'update_note',
      'update_workflow',
      'view_image',
      'wait_for_agents',
      'wait_for_chat',
      'web_fetch',
      'web_search',
      'write_file',
    ];
    for (const name of koryTools) {
      expect(toolPresentation(entry(name, {})).icon, name).not.toBe('tool');
      expect(toolPresentation(entry(name, {}, 'ok')).icon, name).not.toBe('tool');
    }
  });

  it('gives a skill its own mark instead of a file, note or generic tool icon', () => {
    const skill = activityGlyphs.skill;
    expect(skill.svg).toContain('agi-tassel');
    const pending = toolPresentation(
      entry('kory__load_skill_detail', { name: 'frontend-engineering' }),
    );
    const done = toolPresentation(
      entry('load_skill_detail', { name: 'frontend-engineering' }, 'guidance'),
    );
    expect(pending).toMatchObject({
      icon: 'skill',
      action: 'Using skill',
      target: '“frontend-engineering”',
    });
    expect(done).toMatchObject({
      icon: 'skill',
      action: 'Used skill',
      target: '“frontend-engineering”',
    });
  });

  it('never marks a tool with a wrench', () => {
    // Both the retired amber wrench and the retired slate terminal-box
    // (`tool-command`) status icon must stay gone: callers render the actual
    // ToolActivityIcon for live tools, and AnimatedStatusIcon falls back to
    // the turning cog (`tool-cog`) when no tool call has arrived yet.
    const glyphs = readFileSync(resolve(__dirname, '../components/activity-glyphs.ts'), 'utf8');
    expect(glyphs).not.toMatch(/agi-wrench|agi-wall|agi-impact/);
    expect(glyphs).not.toMatch(/\bwrench\b/i);

    expect(activityGlyphs.tool.svg).toContain('agi-cog-group');
    expect(activityGlyphOrder).toContain('tool');

    const status = readFileSync(
      resolve(__dirname, '../components/AnimatedStatusIcon.svelte'),
      'utf8',
    );
    // The explanatory comment names the retired icon, so strip comments first.
    const markup = status.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(markup).not.toMatch(/lucide-svelte\/icons\/wrench/);
    expect(markup).not.toMatch(/wrench-icon|wrench-tap|tool-tapping/);
    expect(markup).not.toMatch(/tool-command|cmd-caret|cmd-chevron/);
    expect(markup).toContain('tool-cog');

    // The stylesheet is a third place the mark lived: the strike, flex and tap
    // keyframes animated the retired glyph, so dropping only the markup leaves
    // dead rules that reintroduce the motion the moment a class name returns.
    const stylesheet = readFileSync(
      resolve(__dirname, '../components/activity-glyphs.css'),
      'utf8',
    );
    expect(stylesheet).not.toMatch(/agi-wrench|agi-wall|agi-impact/);
    expect(stylesheet).not.toMatch(/\bwrench\b/i);
    expect(stylesheet).toContain('agi-cog-turn');
  });

  it('computes accurate line diff stats for writes, edits, patches, and batch edits', () => {
    const fiveHundredLines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n');
    const wrote = toolPresentation(
      entry('write_file', { path: 'src/big.ts', content: fiveHundredLines }, 'Wrote 500 lines'),
    );
    expect(wrote.diffStats).toEqual({ added: 500, deleted: 0 });
    expect(wrote.changes.split('\n')).toHaveLength(500);
    expect(wrote.changes.startsWith('+ line 1')).toBe(true);

    // Unchanged context lines must not be counted as additions or deletions.
    const addedOnly = toolPresentation(
      entry(
        'edit_file',
        {
          path: 'src/app.ts',
          old_str: 'const a = 1;\nconst b = 2;',
          new_str: 'const a = 1;\nconst extra = 99;\nconst b = 2;',
        },
        'Edited',
      ),
    );
    expect(addedOnly.diffStats).toEqual({ added: 1, deleted: 0 });
    expect(addedOnly.changes).toContain('+ const extra = 99;');
    expect(addedOnly.changes).not.toContain('- const a = 1;');

    const deletedOnly = toolPresentation(
      entry(
        'edit_file',
        {
          path: 'src/app.ts',
          old_str: 'keep\nremove1\nremove2\nend',
          new_str: 'keep\nend',
        },
        'Edited',
      ),
    );
    expect(deletedOnly.diffStats).toEqual({ added: 0, deleted: 2 });

    const batch = toolPresentation(
      entry(
        'batch_edit',
        {
          files: [
            { path: 'a.ts', edits: [{ old_str: 'oldA', new_str: 'newA1\nnewA2' }] },
            { path: 'b.ts', edits: [{ old_str: 'x\ny', new_str: 'x' }] },
          ],
        },
        'Edited 2 files',
      ),
    );
    expect(batch.diffStats).toEqual({ added: 2, deleted: 2 });
    expect(batch.changes).toContain('--- a.ts');
    expect(batch.changes).toContain('--- b.ts');
  });
});

describe('a registry that lists the Kory bridge itself', () => {
  it.each(['mcp__kory__kory__read_file', 'kory__read_file'])(
    'still shows %s as the native tool',
    (name) => {
      setSessionMcpToolRegistry('bridge-listed', [{ name: 'kory', tools: ['kory__read_file'] }]);
      const call = entry(name, { path: 'src/theme.ts' }, 'done');
      call.metadata = { ...call.metadata, sessionId: 'bridge-listed' };
      expect(toolPresentation(call)).toMatchObject({
        name: 'read_file',
        displayName: 'read file',
        mcpIdentity: '',
        action: 'Read',
        target: 'theme.ts',
      });
    },
  );
});

describe("Freebuff's own tool inputs", () => {
  // Input shapes as Freebuff 0.2.38 logs them.
  const entry = (name: string, input: Record<string, unknown>) =>
    ({
      id: name,
      timestamp: 0,
      type: 'tool_result',
      agentId: 'kory-manager',
      agentName: 'Kory',
      glowClass: '',
      text: '',
      metadata: {
        toolCall: { id: name, name: `freebuff_sandbox__${name}`, input },
        toolResult: { name: `freebuff_sandbox__${name}`, output: 'ok', isError: false },
      },
    }) as Parameters<typeof toolPresentation>[0];

  it('names the files read_files and read_subtree were given', () => {
    const many = toolPresentation(entry('read_files', { paths: ['src/a.ts', 'src/b.ts'] }));
    expect(many).toMatchObject({ action: 'Read', target: '2 files' });
    expect(many.paths).toEqual(['src/a.ts', 'src/b.ts']);
    expect(toolPresentation(entry('read_subtree', { paths: ['src/a.ts'] })).target).toBe('a.ts');
  });

  it('shows every str_replace replacement as a change', () => {
    const edit = toolPresentation(
      entry('str_replace', {
        path: 'src/a.ts',
        replacements: [
          { oldString: 'one', newString: 'two', allowMultiple: false },
          { oldString: 'three', newString: 'four', allowMultiple: false },
        ],
      }),
    );
    expect(edit.target).toBe('a.ts');
    expect(edit.changes).toBe('- one\n+ two\n- three\n+ four');
  });
});

describe('OpenCode code-mode destination names', () => {
  it('reads a Kory bridge call as the native tool', () => {
    expect(
      toolPresentation(entry('kory.kory__write_file', { path: 'src/a.ts', content: 'x' }, 'ok')),
    ).toMatchObject({ action: 'Wrote', target: 'a.ts', mcpIdentity: '' });
    expect(toolPresentation(entry('kory.kory__bash', { command: 'ls' }, 'ok'))).toMatchObject({
      action: 'Ran',
      target: 'ls',
      mcpIdentity: '',
    });
  });

  it('keeps a third-party tool under its own name', () => {
    expect(
      toolPresentation(entry('playwright.browser_navigate', { url: 'x' }, 'ok')),
    ).toMatchObject({
      action: 'Used',
      target: 'playwright.browser_navigate',
      internalBridge: false,
    });
  });
});

describe('actual connector marks and native action glyphs', () => {
  it('uses the robot for creating chats and workers, distinct usage and budget, and the existing edit pencil', () => {
    for (const output of [undefined, 'ok']) {
      expect(toolPresentation(entry('create_chat', {}, output)).icon).toBe('agent');
      expect(toolPresentation(entry('delegate_to_worker', {}, output)).icon).toBe('agent');
      expect(toolPresentation(entry('get_usage_summary', {}, output)).icon).toBe('usage');
      expect(toolPresentation(entry('get_resource_budget', {}, output)).icon).toBe('budget');
      expect(toolPresentation(entry('write_file', {path:'work.ts'}, output)).icon).toBe('file-edit');
      expect(toolPresentation(entry('edit_file', {path:'work.ts'}, output)).icon).toBe('file-edit');
    }
  });
  it('only uses exact tool catalog provenance in its own session', () => {
    const registryId = 'io.github.github/github-mcp-server';
    setSessionMcpToolRegistry('brand-chat',[{name:'renamed_github',registryId,tools:['list_issues']}]);
    setSessionMcpToolRegistry('lookalike-chat',[{name:'renamed_github',tools:['list_issues']}]);
    const item = entry('mcp_renamed_github_list_issues',{});
    const withOwner=(sessionId:string)=>({...item,metadata:{...item.metadata,sessionId}});
    expect(toolPresentation(withOwner('brand-chat')).mcpRegistryId).toBe(registryId);
    expect(toolPresentation(withOwner('lookalike-chat')).mcpRegistryId).toBeUndefined();
    expect(toolPresentation(withOwner('missing-chat')).mcpRegistryId).toBeUndefined();
    const unknown=entry('mcp_renamed_github_other_operation',{});
    expect(toolPresentation({...unknown,metadata:{...unknown.metadata,sessionId:'brand-chat'}}).mcpRegistryId).toBeUndefined();
  });
});

it('does not substitute a GitHub publisher avatar or arbitrary URL for connector identity',()=>{
  expect(mcpRegistryIconUrl({id:'io.github.github/github-mcp-server',websiteUrl:null,repositoryUrl:null})).toBe('/provider-icons/lobehub/github.svg');
  expect(mcpRegistryIconUrl({id:'third-party/github-lookalike',websiteUrl:'https://example.invalid',repositoryUrl:'https://github.com/example/third-party'})).toBe('');
  expect(mcpRegistryIconUrl({id:'__proto__',websiteUrl:null,repositoryUrl:null})).toBe('');
});
