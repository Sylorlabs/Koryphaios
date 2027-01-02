import { join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { isUnix } from '../../src/runtime/platform';
import type { Provider, ProviderEvent } from '../../src/providers/types';
import { check, roles, observe, eventName, type Route } from './report';
import { appServer, runCodex } from './codex';
import { withBridge } from './bridge';
import { request, finished, priorityQueue, managedTextExchange } from './scenarios';

const commands: Record<string, [string, string]> = {
  antigravity: ['agy', 'fixture-model'],
  omnirush: ['omnirush', 'gpt-6-astra'],
  'deepai-code': ['deepai', 'deepai/flint-v1.1'],
  codex: ['codex', 'gpt-5-codex'],
  claude: ['claude', 'sonnet'],
  cursor: ['cursor-agent', 'gpt-5'],
  qoder: ['qodercli', 'qoder-model'],
  hermes: ['hermes', 'hermes-model'],
  grok: ['grok', 'grok-build'],
  codebuddy: ['codebuddy', 'codebuddy-model'],
};

function response(name: string) {
  const parts = ['fixture-', 'ok'];
  const usage = { input_tokens: 10, output_tokens: 5 };
  switch (name) {
    case 'antigravity':
      return [
        ...parts.map((text_delta) => ({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta },
        })),
        { event: 'result', result: { status: 'SUCCESS', usage } },
      ];
    case 'deepai-code':
      return [
        ...parts.map((text) => ({ type: 'message_delta', text })),
        {
          type: 'result',
          status: 'completed',
          exitCode: 0,
          result: parts.join(''),
          usage: { inputTokens: 10, outputTokens: 5 },
        },
      ];
    case 'codex':
      return [
        { type: 'thread.started', thread_id: 'synthetic' },
        ...parts.map((text) => ({ type: 'item.completed', item: { type: 'agent_message', text } })),
        { type: 'turn.completed', usage },
      ];
    case 'hermes':
      return [
        ...parts.map((text) => ({ type: 'text', text })),
        { type: 'result', exit_code: 0, tokens: { input: 10, output: 5 } },
      ];
    case 'grok':
      return [
        ...parts.map((data) => ({ type: 'text', data })),
        { type: 'end', stopReason: 'end_turn' },
      ];
    case 'claude':
      return [
        ...parts.map((text) => ({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
        })),
        { type: 'result', is_error: false, result: parts.join(''), subtype: 'success', usage },
      ];
    default:
      return [
        ...parts.map((text, index) => ({
          type: 'assistant',
          timestamp_ms: index + 1,
          message: { content: [{ type: 'text', text }] },
        })),
        { type: 'result', is_error: false, result: parts.join(''), usage },
      ];
  }
}

export async function runCli(route: Route, adapter: Provider, scratch: string) {
  const command = commands[adapter.name];
  if (!command || !isUnix()) return;
  const [binary, model] = command;
  const log = join(scratch, 'received');
  Object.assign(process.env, {
    CURSOR_API_KEY: 'test',
    QODER_PERSONAL_ACCESS_TOKEN: 'test',
    HERMES_API_KEY: 'test',
    CODEBUDDY_API_KEY: 'test',
    GROK_API_KEY: 'test',
  });
  if (adapter.name === 'antigravity') {
    adapter.listModels = () => [];
    process.env.KORY_HOOK_BRIDGE_SCRIPT = join(
      import.meta.dir,
      '../../src/providers/kory-hook-bridge.ts',
    );
  }
  if (adapter.name === 'omnirush') {
    const state = join(scratch, '.omnirush');
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, 'auth.json'), '{}', { mode: 0o600 });
    writeFileSync(
      join(state, 'model-catalog.json'),
      JSON.stringify({
        payload: {
          data: [
            {
              id: model,
              limits: { context: 400000, output: 128000 },
              capabilities: { reasoning: false, tool_call: true, image_input: false },
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
  }
  if (adapter.name === 'deepai-code') {
    const { setDeepAiCodeTestHooksForTesting } = await import('../../src/providers/deepai-code');
    setDeepAiCodeTestHooksForTesting({
      readModels: () => [
        {
          id: model,
          name: model,
          provider: 'deepai-code',
          contextWindow: 32000,
          maxOutputTokens: 2000,
        },
      ],
      locate: () => ({
        appPath: scratch,
        cliPath: join(scratch, 'bin', binary),
        dataHome: scratch,
        cachePath: join(scratch, 'cache.json'),
        accountPath: join(scratch, 'account.bin'),
        hasAccountFile: true,
        releaseVersion: '0.3.61',
      }),
    });
  }
  if (adapter.name === 'codex') {
    mkdirSync(join(scratch, '.codex'), { recursive: true });
    writeFileSync(join(scratch, '.codex', 'auth.json'), '{}');
  }
  if (adapter.name === 'codebuddy')
    adapter.listModels = () => [
      {
        id: model,
        apiModelId: model,
        name: model,
        provider: 'codebuddy',
        contextWindow: 32000,
        maxOutputTokens: 2000,
      },
    ];
  // Do not answer discovery or print a successful turn until the actual
  // inference prompt arrived on the private channel.
  const body = [
    '#!' + process.execPath,
    'const fs=require("node:fs");',
    'const args=process.argv.slice(2);',
    adapter.name === 'codex' ? appServer : '',
    adapter.name === 'cursor'
      ? 'if(args.includes("--list-models")){console.log(JSON.stringify(["gpt-5"]));process.exit(0);}if(args[args.indexOf("--model")+1]!=="gpt-5")process.exit(14);'
      : '',
    adapter.name === 'qoder'
      ? 'if(args.includes("--list-models")){console.log(JSON.stringify(["model"]));process.exit(0);}if(args[args.indexOf("--model")+1]!=="model")process.exit(14);'
      : '',
    'if(args.includes("--help")){console.log("--input-format stream-json --output-format stream-json");process.exit(0);}',
    'if(!args.some(a=>["--output-format","--format","--prompt-file","exec","--print"].includes(a)))process.exit(2);',
    'const name=' + JSON.stringify(adapter.name) + ';',
    'const prompt=args.includes("--prompt-file")?fs.readFileSync(args[args.indexOf("--prompt-file")+1],"utf8"):await Bun.stdin.text();',
    'if(args.some(a=>/probe-[A-Z]/.test(a)))process.exit(3);',
    'const received=prompt.match(/probe-[A-Z]/g);',
    'if(!received)process.exit(4);',
    'fs.appendFileSync(' + JSON.stringify(log) + ',received.join()+String.fromCharCode(10));',
    'if(received[0]==="probe-F")process.exit(7);',
    'if(received[0]==="probe-U"){',
    'if(name==="qoder" && (!args.includes("--strict-mcp-config") || args[args.indexOf("--tools")+1]!==""))process.exit(12);',
    'if(name==="deepai-code" && args[args.indexOf("--mode")+1]!=="plan")process.exit(13);',
    'const {textReply}=await import(' +
      JSON.stringify(join(import.meta.dir, 'text-reply.ts')) +
      ');',
    'const reply=textReply(prompt);',
    'for (const event of ' + JSON.stringify(response(adapter.name)) + '){',
    `const json=JSON.stringify(event).replaceAll('"fixture-"', JSON.stringify(reply.slice(0,5))).replaceAll('"ok"', JSON.stringify(reply.slice(5))).replaceAll('"fixture-ok"', JSON.stringify(reply));`,
    'console.log(json);',
    '}process.exit(0);}',
    String.raw`if(name==="omnirush"){
      if(received[0]!=="probe-M"){console.log("fixture-ok");process.exit(0);}
      if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.KORY_BACKEND_URL))process.exit(9);
      const plugin=await import(process.cwd()+"/.opencode/plugins/kory-tools/index.mjs");
      const tools=[];
      let verify;
      await plugin.default.setup({
        tool:{transform:f=>f({add:t=>tools.push(t)}),hook:(_,f)=>{verify=f;}},
        session:{hook:()=>{}}
      });
      if(tools.length!==1||tools[0].name!=="kory__read_file")process.exit(10);
      let denied=false;
      try{await verify({tool:"write_file"});}catch{denied=true;}
      if(!denied)process.exit(11);
      await verify({tool:tools[0].name});
      const result=await tools[0].execute({path:"fixture.txt"},{});
      console.log("fixture-"+result.content);
      process.exit(0);
    }`,
    'if(received[0]==="probe-N"){',
    'console.log(JSON.stringify({type:name==="hermes"?"tool_use":"tool_call",name:"read_file",input:{path:"fixture.txt"},tool_call_id:"native-1"}));',
    'console.log(JSON.stringify({type:"tool_result",name:"read_file",tool_call_id:"native-1",output:"denied",is_error:true}));',
    '}',
    'let answer="ok";',
    'if(received[0]==="probe-M"){',
    'const {readSample}=await import(' +
      JSON.stringify(join(import.meta.dir, 'bridge-client.ts')) +
      ');',
    'const read=p=>fs.readFileSync(p,"utf8");',
    'const server=name==="codex"?Bun.TOML.parse(read(process.env.CODEX_HOME+"/"+args[args.indexOf("--profile")+1]+".config.toml")).mcp_servers.kory:',
    'JSON.parse(read(name==="antigravity"?process.env.GEMINI_DIR+"/config/mcp_config.json":name==="cursor"?process.env.CURSOR_CONFIG_DIR+"/mcp.json":name==="grok"?process.env.GROK_HOME+"/mcp.json":args[args.indexOf("--mcp-config")+1])).mcpServers.kory;',
    'answer=await readSample(server);',
    '}',
    'for(const event of ' +
      JSON.stringify(response(adapter.name)) +
      `)console.log(JSON.stringify(event).replaceAll('"ok"',JSON.stringify(answer)).replaceAll("fixture-ok","fixture-"+answer));`,
  ].join('\n');
  writeFileSync(join(scratch, 'bin', binary), body, { mode: 0o700 });
  if (adapter.name === 'codex') await runCodex(route, adapter, model);
  const makeRequest = (role: (typeof roles)[number], letter: string, sessionId: string) => ({
    ...request(role, model, letter, sessionId),
    nativeToolsDisabled: adapter.name === 'omnirush',
  });
  const runText = async (
    req: ReturnType<typeof request>,
    trace: string[],
    hold?: () => Promise<void>,
  ) => {
    const events: ProviderEvent[] = [];
    const stream = async () => {
      for await (const e of adapter.streamResponse(req)) {
        events.push(e);
        trace.push(eventName(e));
        if (hold && e.type === 'content_delta') {
          await hold();
          hold = undefined;
        }
      }
    };
    if (adapter.name === 'antigravity') await withBridge(req, trace, stream, 'probe');
    else await stream();
    return events;
  };
  for (const role of roles) {
    if (['qoder', 'hermes', 'deepai-code'].includes(adapter.name))
      await observe(route, 'simulation', role, 'tools', async (trace) => {
        writeFileSync(log, '');
        await managedTextExchange(adapter, makeRequest(role, 'U', crypto.randomUUID()), trace);
        check(readFileSync(log, 'utf8').trim() === 'probe-U\nprobe-U', 'Wrong CLI exchange count');
      });
    if (adapter.name === 'hermes' || adapter.name === 'qoder')
      await observe(route, 'simulation', role, 'native-tool-telemetry', async (trace) => {
        const events = await runText(makeRequest(role, 'N', crypto.randomUUID()), trace);
        finished(events);
        const tools = events.filter((e) => e.type === 'tool_executed');
        check(
          tools.length === 1 &&
            tools[0].toolName === 'read_file' &&
            tools[0].toolCallId === 'native-1' &&
            tools[0].toolOutput === 'denied' &&
            JSON.parse(tools[0].toolInput ?? '{}').path === 'fixture.txt' &&
            tools[0].isError &&
            !events.some((e) => e.type === 'tool_use_stop'),
          'Native tool failure lost arguments, output or status',
        );
      });
    if (
      ['antigravity', 'codex', 'cursor', 'grok', 'claude', 'codebuddy', 'omnirush'].includes(
        adapter.name,
      )
    )
      await observe(route, 'simulation', role, 'tools', async (trace) => {
        writeFileSync(log, '');
        const req = request(role, model, 'M', crypto.randomUUID());
        await withBridge(
          req,
          trace,
          async (answer) => {
            const events = await Array.fromAsync(adapter.streamResponse(req));
            trace.push(...events.map(eventName));
            finished(events, 'fixture-' + answer);
            check(readFileSync(log, 'utf8').trim() === 'probe-M', 'Wrong signed tool prompt');
          },
          adapter.name === 'omnirush' ? 'plugin' : 'mcp',
        );
      });
    await observe(route, 'simulation', role, 'early-exit', async (trace) => {
      writeFileSync(log, '');
      const req = makeRequest(role, 'F', crypto.randomUUID());
      const events = await runText(req, trace);
      check(
        readFileSync(log, 'utf8').trim() === 'probe-F' &&
          events.some((e) => e.type === 'error') &&
          !events.some((e) => e.type === 'complete'),
        'Failed CLI launch became success or duplicated prompt',
      );
    });
    for (const scenario of ['generation', 'priority-queue']) {
      await observe(route, 'simulation', role, scenario, async (trace) => {
        writeFileSync(log, '');
        const send = async (letter: string, sessionId: string, hold: () => Promise<void>) => {
          trace.push('run-' + letter);
          const events = await runText(
            makeRequest(role, letter, sessionId),
            trace,
            letter === 'A' ? hold : undefined,
          );
          finished(events);
        };
        if (scenario === 'priority-queue') await priorityQueue(role, trace, send);
        else await send('G', crypto.randomUUID(), async () => {});
        const expected =
          scenario === 'priority-queue' ? 'probe-A,probe-D,probe-B,probe-C' : 'probe-G';
        check(
          readFileSync(log, 'utf8').trim().split('\n').join() === expected,
          'Wrong, repeated or leaked private prompt',
        );
      });
    }
  }
}
