#!/usr/bin/env bun
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { ADMIN_HELP, parseAdminArgs, runAdminCli } from './admin-cli';
import { AGENT_HELP, runAgentCli } from './kory-cli';
import { validateDeviceRelayUrl } from '../shared/src/devices';

/**
 * One binary, two clearly separated surfaces:
 *
 *   admin (this file)  — pairing, grants, workspace, providers, config, serve
 *   agent (kory-cli)   — status/models/sessions/targets/run/collect/dispatch
 *
 * They share a process because an operator who pairs a machine from a terminal
 * then wants to drive it from the same terminal. Anything that runs a turn lives
 * in the agent surface, so `koryphaios help` names both halves and a reader can
 * tell which command spends provider tokens.
 */
const AGENT_COMMANDS = new Set([
  'models',
  'sessions',
  'targets',
  'run',
  'collect',
  'dispatch',
  'wait',
  'unblock',
  'node',
  'machine',
]);
/**
 * The command must be resolved before any parser runs: `parseAdminArgs` rejects
 * flags it does not know, and an agent command legitimately carries `--device`,
 * `--prompt` and friends. Only the global value flags can precede the command.
 */
const GLOBAL_VALUE_FLAGS = new Set(['port', 'url', 'project']);
function leadingCommand(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') return args[i + 1];
    if (arg.startsWith('--')) {
      if (!arg.includes('=') && GLOBAL_VALUE_FLAGS.has(arg.slice(2))) i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return undefined;
}

async function serve(args: string[]) {
  const { words, flags, json } = parseAdminArgs(args);
  if (words.length !== 1 || flags.url || flags.project || json)
    throw new Error(
      'Usage: koryphaios serve --data-dir PATH [--port PORT] [--runtime-dir PATH] [--relay URL] [--workspace PATH] [--bun PATH]',
    );
  for (const key of Object.keys(flags))
    if (!['data-dir', 'port', 'runtime-dir', 'relay', 'workspace', 'bun'].includes(key))
      throw new Error(`--${key} is not valid for serve`);
  if (!flags['data-dir'])
    throw new Error('Supply --data-dir for this headless instance’s persistent state');
  if (flags.relay) validateDeviceRelayUrl(flags.relay);
  const runtime = resolve(
    flags['runtime-dir'] ??
      process.env.KORYPHAIOS_INSTALL_DIR ??
      (import.meta.dir.startsWith('/$bunfs') ? '/opt/koryphaios' : join(import.meta.dir, '..')),
  );
  const entry = join(runtime, 'backend', 'src', 'server.ts');
  if (!existsSync(entry)) throw new Error('Backend runtime not found; supply --runtime-dir PATH');
  const executable =
    flags.bun ??
    process.env.KORYPHAIOS_BUN ??
    (existsSync(join(homedir(), '.bun/bin/bun')) ? join(homedir(), '.bun/bin/bun') : 'bun');
  const child = spawn(executable, ['run', entry], {
    cwd: runtime,
    stdio: 'inherit',
    env: {
      ...process.env,
      KORYPHAIOS_HOST: '127.0.0.1',
      KORYPHAIOS_PORT: flags.port ?? '3001',
      KORYPHAIOS_DATA_DIR: resolve(flags['data-dir']),
      ...(flags.relay !== undefined ? { RELAY_URL: flags.relay } : {}),
      ...(flags.workspace ? { KORYPHAIOS_REMOTE_WORKSPACE: resolve(flags.workspace) } : {}),
    },
  });
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  const code = await new Promise<number>((res, rej) => {
    child.once('error', rej);
    child.once('exit', (code, signal) => res(code ?? (signal ? 1 : 0)));
  });
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
  process.exitCode = code;
}
try {
  const args = process.argv.slice(2);
  const command = leadingCommand(args);
  if (!command || command === 'help' || command === '--help') {
    console.log(AGENT_HELP);
    console.log(ADMIN_HELP);
  } else if (command === 'serve') await serve(args);
  else if (AGENT_COMMANDS.has(command)) process.exitCode = await runAgentCli(args);
  else await runAdminCli(args);
} catch (error) {
  console.error(`koryphaios: ${error instanceof Error ? error.message : 'Command failed'}`);
  process.exitCode = 1;
}
