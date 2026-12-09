/** Result shapes as Freebuff 0.2.38 logs them and the Codebuff SDK emits them. */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codebuffToolResult } from '../codebuff-tool-result';
import { translateSdkEvent } from '../freebuff';
import { KORY_TOOL_ERROR_MARKER } from '../freebuff-bridge-timeouts';
import { freebuffToolEvents, readFreebuffLogRows } from '../freebuff-cli';

const temporary: string[] = [];
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const json = (value: unknown) => [{ type: 'json', value }];

describe('Codebuff engine tool results', () => {
  it('unwraps the JSON envelope', () => {
    expect(codebuffToolResult(json('Exit code: 0\nok'))).toEqual({
      output: 'Exit code: 0\nok',
      isError: false,
    });
    expect(codebuffToolResult(json({ message: 'done' }))).toEqual({
      output: '{\n  "message": "done"\n}',
      isError: false,
    });
  });

  it('reads a failure from the value, since the record has no error flag', () => {
    expect(
      codebuffToolResult(json({ errorMessage: 'MCP error -32001: Request timed out' })),
    ).toEqual({ output: 'MCP error -32001: Request timed out', isError: true });
    expect(
      codebuffToolResult(
        json({ command: 'git status', stdout: '', stderr: 'fatal', exitCode: 128 }),
      ),
    ).toEqual({ output: 'Exit code: 128\nfatal', isError: true });
    expect(codebuffToolResult(json(`${KORY_TOOL_ERROR_MARKER}Permission denied`))).toEqual({
      output: 'Permission denied',
      isError: true,
    });
  });

  it('marks the Freebuff tool row as failed', () => {
    const [event] = freebuffToolEvents(
      {
        toolCalls: [{ toolCallId: 'a', toolName: 'read_url', input: { url: 'https://x.test' } }],
        toolResults: [{ role: 'tool', toolCallId: 'a', content: json({ errorMessage: '403' }) }],
      },
      new Map(),
      new Map(),
      new Set(),
    );
    expect(event).toMatchObject({ isError: true, toolOutput: '403' });
  });

  it('shows a Codebuff SDK call once, with its input', () => {
    const calls = new Map<string, { input: string; shownAsFileEdit: boolean }>();
    const started = translateSdkEvent(
      { type: 'tool_call', toolCallId: 'a', toolName: 'code_search', input: { pattern: 'x' } },
      calls,
    );
    expect(started).toBeNull();
    expect(
      translateSdkEvent(
        {
          type: 'tool_result',
          toolCallId: 'a',
          toolName: 'code_search',
          output: [{ type: 'json', value: { message: 'none' } }],
        },
        calls,
      ),
    ).toEqual([
      {
        type: 'tool_executed',
        toolCallId: 'a',
        toolName: 'code_search',
        toolInput: '{"pattern":"x"}',
        toolOutput: '{\n  "message": "none"\n}',
        isError: false,
      },
    ]);
  });
});

describe('oversized Freebuff log rows', () => {
  it('keeps the step and its tool inputs instead of ending the turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'freebuff-big-row-'));
    temporary.push(root);
    const step = {
      msg: 'End agent base3 step 2',
      data: {
        agentId: 'main-agent',
        prompt: 'p'.repeat(700_000),
        fullResponse: 'answer',
        toolCalls: [{ toolCallId: 'a', toolName: 'read_files', input: { paths: ['a.ts'] } }],
        toolResults: [{ toolCallId: 'a', content: json('r'.repeat(900_000)) }],
      },
    };
    const huge = JSON.stringify({ msg: 'huge', data: { other: 'h'.repeat(17 * 1024 * 1024) } });
    writeFileSync(
      join(root, 'log.jsonl'),
      `${JSON.stringify(step)}\n${huge}\n{"msg":"Main prompt finished"}\n`,
    );
    const runtime = {
      bunBinary: process.execPath,
      exec: async (command: string, args: string[]) => {
        const child = Bun.spawn([command, ...args], { env: {}, stdout: 'pipe' });
        const out = await new Response(child.stdout).text();
        expect(await child.exited).toBe(0);
        return out;
      },
    };
    const offsets = new Map<string, number>();
    const rows: Record<string, unknown>[] = [];
    for (let read = 0; read < 4; read++)
      rows.push(...(await readFreebuffLogRows(runtime, root, offsets)));
    expect(rows.map((row) => row.msg)).toEqual(['End agent base3 step 2', 'Main prompt finished']);
    const data = rows[0]!.data as typeof step.data;
    expect(data.prompt).toBeUndefined();
    expect(data.toolCalls).toEqual(step.data.toolCalls);
    expect(JSON.stringify(data.toolResults).length).toBeLessThan(20_000);
  });
});
