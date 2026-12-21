/**
 * Safe static parser and resolver for user-supplied CLI launch commands
 * (e.g. `agy1`, `HOME=~/.agy1 agy`, `~/bin/agy1`, shell aliases/functions,
 * or direct profile directory paths like `~/.gemini2`).
 *
 * Security model:
 *  - Never invokes `sh -c`, `zsh -ic`, or `eval`.
 *  - Rejects shell control/redirection metacharacters.
 *  - Only accepts an explicit allowlist of profile-scoping environment variables.
 *  - Static shell rc inspection is read-only, size-capped, and confined to the user's home.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { findExecutableOnPath, isContainedBy, looksLikePath } from '../runtime/platform';

const MAX_SCRIPT_INSPECT_BYTES = 64 * 1024;
const MAX_RC_INSPECT_BYTES = 256 * 1024;
const MAX_ALIAS_DEPTH = 3;

const SHELL_METACHAR_RE = /[;&|`<>]|\$\(|\r|\n|\0/;
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export const ALLOWED_PROFILE_ENV_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'ANTIGRAVITY_HOME',
  'GEMINI_DIR',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'HERMES_HOME',
  'GROK_HOME',
  'KIMI_HOME',
  'CODEBUDDY_HOME',
  'CODEBUDDY_CONFIG_DIR',
  'QODER_HOME',
  'CURSOR_CONFIG_DIR',
  'MANICODE_CONFIG_DIR',
  'FREEBUFF_CONFIG_DIR',
]);

export interface ResolvedCliLaunchInput {
  /** Original command typed by the user (omitted for plain folder paths). */
  launchCommand?: string;
  /** Resolved profile/home directory when discovered from path, inline env, script, or shell alias. */
  profileDir?: string;
  /** Resolved executable path when input references an executable wrapper (e.g. ~/bin/agy1). */
  commandOverride?: string;
  /** Static extra args from the launch command (never shell-evaluated). */
  commandArgs?: string[];
  /** Allowlisted profile-scoping environment variables extracted from the command/wrapper. */
  envOverrides?: Record<string, string>;
  /** Suggested display label when the user did not supply one (e.g. `agy1`). */
  suggestedLabel?: string;
  /** How the input was resolved. */
  resolutionKind: 'directory' | 'inline-env' | 'wrapper-script' | 'shell-alias' | 'executable';
}

export interface ResolveCliLaunchOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
}

/** Expand leading `~`, `$HOME`, or `${HOME}` deterministically against `home`. */
export function expandHomeTokens(raw: string, home: string): string {
  let value = raw.trim();
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    value = join(home, value.slice(2));
  }
  value = value.replace(/\$\{HOME\}/g, home).replace(/\$HOME(?=\/|\\|$)/g, home);
  return value;
}

/** Tokenize a simple shell command string supporting single/double quotes and backslash escapes. */
export function tokenizeSimpleCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (quote) {
    throw new Error('Unterminated quote in launch command.');
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function readCappedText(filePath: string, maxBytes: number): string | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const content = readFileSync(filePath, 'utf8');
    if (content.includes('\0')) return null;
    return content;
  } catch {
    return null;
  }
}

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Extract allowlisted profile env assignments from shell script or function body text. */
function extractSafeEnvFromShellBody(body: string, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = body.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Fish syntax: `set -gx HOME ~/.agy1` or `set -x ANTIGRAVITY_HOME ...`
    const fishMatch = line.match(
      /^set\s+(?:-[A-Za-z]+\s+)*([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/,
    );
    if (fishMatch) {
      const key = fishMatch[1]!;
      if (ALLOWED_PROFILE_ENV_KEYS.has(key)) {
        const val = stripOuterQuotes(fishMatch[2]!.split(/\s+#/)[0]!.trim());
        if (val && !SHELL_METACHAR_RE.test(val)) {
          env[key] = resolve(expandHomeTokens(val, home));
        }
      }
      continue;
    }

    // POSIX/zsh/bash export or inline assignment (handles `export HOME=...`, `env HOME=... agy`, `HOME=... agy`)
    const stripped = line.replace(/^(?:export|env)\s+/, '');
    const assignRegex = /\b([A-Za-z_][A-Za-z0-9_]*)=("[^"\n]*"|'[^'\n]*'|[^\s;&|`<>]+)/g;
    let match: RegExpExecArray | null;
    while ((match = assignRegex.exec(stripped)) !== null) {
      const key = match[1]!;
      if (!ALLOWED_PROFILE_ENV_KEYS.has(key)) continue;
      const val = stripOuterQuotes(match[2]!);
      if (!val || SHELL_METACHAR_RE.test(val)) continue;
      env[key] = resolve(expandHomeTokens(val, home));
    }
  }

  return env;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectShellRcFiles(home: string, commandName: string): string[] {
  const primary = [
    join(home, '.zshrc'),
    join(home, '.zprofile'),
    join(home, '.zshenv'),
    join(home, '.bashrc'),
    join(home, '.bash_profile'),
    join(home, '.profile'),
    join(home, '.config', 'fish', 'config.fish'),
    join(home, '.config', 'fish', 'functions', `${commandName}.fish`),
  ];

  const files: string[] = [];
  const seen = new Set<string>();
  const pushIfValid = (p: string) => {
    const resolved = resolve(p);
    if (seen.has(resolved) || !existsSync(resolved)) return;
    seen.add(resolved);
    files.push(resolved);
  };

  for (const p of primary) pushIfValid(p);

  // Follow 1-level local `source <path>` / `. <path>` lines strictly inside `home`.
  for (const rc of [...files]) {
    const text = readCappedText(rc, MAX_RC_INSPECT_BYTES);
    if (!text) continue;
    const sourceRe = /^\s*(?:source|\.)\s+("[^"\n]+"|'[^'\n]+'|[^\s#;&|`<>]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = sourceRe.exec(text)) !== null) {
      const target = expandHomeTokens(stripOuterQuotes(match[1]!), home);
      const resolvedTarget = resolve(dirname(rc), target);
      if (isContainedBy(resolvedTarget, home)) {
        pushIfValid(resolvedTarget);
      }
    }
  }

  return files;
}

/** Find a shell alias or function body matching `commandName` in the user's shell rc files. */
function findShellAliasOrFunction(
  commandName: string,
  home: string,
): { kind: 'alias' | 'function'; body: string } | null {
  if (!/^[A-Za-z0-9._-]+$/.test(commandName)) return null;
  const escaped = escapeRegExp(commandName);
  const aliasRe = new RegExp(
    `^\\s*alias\\s+(?:--\\s+)?${escaped}=(?:'([^'\\n]+)'|"([^"\\n]+)"|([^\\s#]+))`,
    'm',
  );
  const fishAliasRe = new RegExp(
    `^\\s*(?:alias|abbr(?:\\s+-[A-Za-z]+)*)\\s+${escaped}(?:\\s+|=)(?:'([^'\\n]+)'|"([^"\\n]+)"|([^\\n#]+))`,
    'm',
  );
  const funcStartRe = new RegExp(
    `^\\s*(?:function\\s+${escaped}\\s*(?:\\(\\s*\\))?\\s*\\{|${escaped}\\s*\\(\\s*\\)\\s*\\{)`,
    'm',
  );
  const fishFuncStartRe = new RegExp(`^\\s*function\\s+${escaped}(?:\\s|$)`, 'm');

  for (const rcPath of collectShellRcFiles(home, commandName)) {
    const text = readCappedText(rcPath, MAX_RC_INSPECT_BYTES);
    if (!text) continue;

    const aliasMatch = text.match(aliasRe) ?? text.match(fishAliasRe);
    if (aliasMatch) {
      const body = (aliasMatch[1] ?? aliasMatch[2] ?? aliasMatch[3] ?? '').trim();
      if (body) return { kind: 'alias', body };
    }

    const funcMatch = funcStartRe.exec(text);
    if (funcMatch) {
      const start = funcMatch.index;
      const tail = text.slice(start);
      let depth = 0;
      let end = -1;
      for (let i = 0; i < tail.length; i++) {
        if (tail[i] === '{') depth++;
        else if (tail[i] === '}') {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end > 0) {
        return { kind: 'function', body: tail.slice(0, end) };
      }
    }

    const fishFuncMatch = fishFuncStartRe.exec(text);
    if (fishFuncMatch) {
      const tail = text.slice(fishFuncMatch.index);
      const endMatch = tail.match(/^\s*end\b/m);
      if (endMatch && endMatch.index !== undefined) {
        return { kind: 'function', body: tail.slice(0, endMatch.index + endMatch[0].length) };
      }
    }
  }

  return null;
}

/** Pick the canonical profile directory for `provider` from extracted safe env vars. */
export function selectProfileDirFromEnv(
  provider: string,
  env: Record<string, string>,
): string | undefined {
  const byProvider: Record<string, string[]> = {
    antigravity: ['ANTIGRAVITY_HOME', 'HOME', 'USERPROFILE', 'GEMINI_DIR'],
    claude: ['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE'],
    codex: ['CODEX_HOME', 'HOME', 'USERPROFILE'],
    'codex-auth': ['CODEX_HOME', 'HOME', 'USERPROFILE'],
    devin: ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'],
    opencode: ['HOME', 'USERPROFILE', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'],
    freebuff: ['FREEBUFF_CONFIG_DIR', 'MANICODE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'HOME', 'USERPROFILE'],
    codebuddy: ['CODEBUDDY_CONFIG_DIR', 'CODEBUDDY_HOME', 'HOME', 'USERPROFILE'],
    hermes: ['HERMES_HOME', 'HOME', 'USERPROFILE'],
    grok: ['GROK_HOME', 'HOME', 'USERPROFILE'],
    kimicode: ['KIMI_HOME', 'HOME', 'USERPROFILE'],
    qoder: ['QODER_HOME', 'HOME', 'USERPROFILE'],
    cursor: ['CURSOR_CONFIG_DIR', 'HOME', 'USERPROFILE'],
  };

  const keys = byProvider[provider] ?? ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];
  for (const key of keys) {
    const val = env[key]?.trim();
    if (!val) continue;
    // If GEMINI_DIR is `<root>/.gemini`, normalize to `<root>` so both HOME and
    // `.gemini` subdir resolution agree.
    if (key === 'GEMINI_DIR' && basename(val) === '.gemini') {
      return dirname(val);
    }
    return val;
  }
  return undefined;
}

function resolveExecutableToken(
  token: string,
  home: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const expanded = expandHomeTokens(token, home);
  if (looksLikePath(expanded)) {
    const full = resolve(expanded);
    try {
      const stat = statSync(full);
      if (stat.isFile()) return full;
    } catch {
      return null;
    }
    return null;
  }
  return findExecutableOnPath(expanded, env.PATH ?? env.Path);
}

/**
 * Resolve a user-supplied CLI profile input: either a local profile folder path
 * (e.g. `~/.gemini2`) or a launch command (e.g. `agy1`, `HOME=~/.agy1 agy`,
 * `~/bin/agy1`).
 */
export function resolveCliLaunchInput(
  provider: string,
  rawInput: string,
  options: ResolveCliLaunchOptions = {},
): ResolvedCliLaunchInput {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Enter a launch command (for example, agy1) or a profile folder path.');
  }
  if (SHELL_METACHAR_RE.test(trimmed)) {
    throw new Error(
      'Launch command cannot contain shell operators (;, &&, ||, |, redirects, or subshells).',
    );
  }

  const home = options.home ?? homedir();
  const env = options.env ?? process.env;

  // 1. Direct directory path (e.g. `~/.gemini2` or `/Users/me/.agy1`).
  const expandedAsPath = expandHomeTokens(trimmed, home);
  const resolvedAsPath = resolve(expandedAsPath);
  if (looksLikePath(expandedAsPath) && existsSync(resolvedAsPath)) {
    try {
      if (statSync(resolvedAsPath).isDirectory()) {
        return {
          profileDir: resolvedAsPath,
          suggestedLabel: basename(resolvedAsPath),
          resolutionKind: 'directory',
        };
      }
    } catch {
      /* fall through to command resolution */
    }
  }

  // 2. Parse as `[KEY=VALUE ...] <command> [args...]`.
  const tokens = tokenizeSimpleCommand(trimmed);
  if (tokens.length === 0) {
    throw new Error('Enter a launch command or profile folder path.');
  }

  const inlineEnv: Record<string, string> = {};
  let idx = 0;
  // Optional leading `env` utility token (e.g. `env HOME=~/.agy1 agy`).
  if (tokens[0] === 'env' && tokens.length > 1) idx = 1;

  while (idx < tokens.length) {
    const match = tokens[idx]!.match(ENV_ASSIGN_RE);
    if (!match) break;
    const key = match[1]!;
    const rawVal = match[2]!;
    if (!ALLOWED_PROFILE_ENV_KEYS.has(key)) {
      throw new Error(
        `Environment variable "${key}" is not allowed in a CLI launch command. Only profile directory variables (such as HOME, ANTIGRAVITY_HOME, CLAUDE_CONFIG_DIR, CODEX_HOME) are supported.`,
      );
    }
    inlineEnv[key] = resolve(expandHomeTokens(rawVal, home));
    idx++;
  }

  const cmdToken = tokens[idx];
  const extraArgs = tokens.slice(idx + 1);

  // If the user provided inline env vars (e.g. `HOME=~/.agy1 agy`), extract profileDir directly.
  const inlineProfileDir = selectProfileDirFromEnv(provider, inlineEnv);
  if (inlineProfileDir) {
    if (!existsSync(inlineProfileDir)) {
      throw new Error(`Profile directory from launch command does not exist: ${inlineProfileDir}`);
    }
    const commandOverride = cmdToken ? resolveExecutableToken(cmdToken, home, env) ?? undefined : undefined;
    return {
      launchCommand: trimmed,
      profileDir: inlineProfileDir,
      ...(commandOverride ? { commandOverride } : {}),
      ...(extraArgs.length > 0 ? { commandArgs: extraArgs } : {}),
      envOverrides: inlineEnv,
      suggestedLabel: cmdToken ? basename(cmdToken) : basename(inlineProfileDir),
      resolutionKind: 'inline-env',
    };
  }

  if (!cmdToken) {
    throw new Error('Launch command is missing the command name.');
  }

  // 3. Check if `cmdToken` is an executable file on PATH or explicit file path.
  const executablePath = resolveExecutableToken(cmdToken, home, env);
  if (executablePath) {
    const scriptText = readCappedText(executablePath, MAX_SCRIPT_INSPECT_BYTES);
    if (scriptText && scriptText.startsWith('#!')) {
      const scriptEnv = extractSafeEnvFromShellBody(scriptText, home);
      const scriptProfileDir = selectProfileDirFromEnv(provider, scriptEnv);
      if (scriptProfileDir && existsSync(scriptProfileDir)) {
        return {
          launchCommand: trimmed,
          profileDir: scriptProfileDir,
          commandOverride: executablePath,
          ...(extraArgs.length > 0 ? { commandArgs: extraArgs } : {}),
          envOverrides: scriptEnv,
          suggestedLabel: basename(cmdToken),
          resolutionKind: 'wrapper-script',
        };
      }
    }
    // Executable exists on PATH (compiled binary or wrapper whose profileDir is dynamic).
    return {
      launchCommand: trimmed,
      commandOverride: executablePath,
      ...(extraArgs.length > 0 ? { commandArgs: extraArgs } : {}),
      suggestedLabel: basename(cmdToken),
      resolutionKind: 'executable',
    };
  }

  // 4. Inspect shell aliases and functions in user rc files (read-only, recursive up to depth 3).
  let lookupName = cmdToken;
  let mergedEnv: Record<string, string> = {};
  let foundAlias = false;
  let resolvedAliasExec: string | undefined;
  let resolvedAliasArgs: string[] = [...extraArgs];
  const visited = new Set<string>();

  for (let depth = 0; depth < MAX_ALIAS_DEPTH; depth++) {
    if (visited.has(lookupName)) break;
    visited.add(lookupName);

    const def = findShellAliasOrFunction(lookupName, home);
    if (!def) break;
    foundAlias = true;

    const extracted = extractSafeEnvFromShellBody(def.body, home);
    mergedEnv = { ...extracted, ...mergedEnv };

    if (def.kind === 'alias' && !SHELL_METACHAR_RE.test(def.body)) {
      try {
        const aliasTokens = tokenizeSimpleCommand(def.body);
        let aIdx = aliasTokens[0] === 'env' ? 1 : 0;
        while (aIdx < aliasTokens.length && ENV_ASSIGN_RE.test(aliasTokens[aIdx]!)) {
          aIdx++;
        }
        const nextCmd = aliasTokens[aIdx];
        if (nextCmd) {
          const maybeExec = resolveExecutableToken(nextCmd, home, env);
          if (maybeExec) {
            resolvedAliasExec = maybeExec;
            resolvedAliasArgs = [...aliasTokens.slice(aIdx + 1), ...resolvedAliasArgs];
            break;
          }
          lookupName = nextCmd;
          continue;
        }
      } catch {
        /* fall back to regex-extracted env */
      }
    }
    break;
  }

  if (foundAlias) {
    const aliasProfileDir = selectProfileDirFromEnv(provider, mergedEnv);
    if (aliasProfileDir) {
      if (!existsSync(aliasProfileDir)) {
        throw new Error(
          `Resolved "${cmdToken}" to profile folder ${aliasProfileDir}, but that directory does not exist yet.`,
        );
      }
      return {
        launchCommand: trimmed,
        profileDir: aliasProfileDir,
        ...(resolvedAliasExec ? { commandOverride: resolvedAliasExec } : {}),
        ...(resolvedAliasArgs.length > 0 ? { commandArgs: resolvedAliasArgs } : {}),
        envOverrides: mergedEnv,
        suggestedLabel: cmdToken,
        resolutionKind: 'shell-alias',
      };
    }
    if (resolvedAliasExec) {
      return {
        launchCommand: trimmed,
        commandOverride: resolvedAliasExec,
        ...(resolvedAliasArgs.length > 0 ? { commandArgs: resolvedAliasArgs } : {}),
        ...(Object.keys(mergedEnv).length > 0 ? { envOverrides: mergedEnv } : {}),
        suggestedLabel: cmdToken,
        resolutionKind: 'shell-alias',
      };
    }
  }

  throw new Error(
    `Could not resolve "${trimmed}" from PATH, shell aliases (~/.zshrc, ~/.bashrc), or as an existing folder. Enter a full command like HOME=~/.agy1 agy, a profile folder path, or use Isolated Sign-In.`,
  );
}
