import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EMBEDDED_OMNIRUSH_PLUGIN_BUNDLE } from './omnirush-embedded-plugin';
import { isCompiledStandalone } from '../runtime/standalone';

/** Bundles the Omnirush OpenCode plugin (omnirush-plugin-runtime.ts) into a
 * single ESM string for staging into a disposable OpenCode project.
 *
 * The compiled desktop backend has no readable source, so the embedded-build
 * plugin (backend/scripts/build-omnirush-plugin-artifact.ts) replaces the
 * null stub in omnirush-embedded-plugin.ts with the prebuilt bundle at
 * package time. Source and bundled-directory runs build lazily here with the
 * in-process Bun.build API. No child process is spawned: a macro-scoped
 * Bun.spawnSync failed with EBADF posix_spawn under `bun test` inside this
 * repo (it only succeeded when the test path was passed as an absolute or
 * ./-prefixed path), which broke every suite importing the manager graph at
 * import time. Building lazily also keeps plain module imports free of a
 * build step. */
let cachedPlugin: string | null = null;
let cachedPluginPromise: Promise<string> | null = null;

export function omnirushPluginEntrypointPath(): string {
  return fileURLToPath(new URL('./omnirush-plugin-runtime.ts', import.meta.url));
}

export async function bundleOmnirushPlugin(): Promise<string> {
  if (cachedPlugin) return cachedPlugin;
  if (EMBEDDED_OMNIRUSH_PLUGIN_BUNDLE) {
    cachedPlugin = EMBEDDED_OMNIRUSH_PLUGIN_BUNDLE;
    return cachedPlugin;
  }
  if (isCompiledStandalone()) {
    throw new Error('Omnirush tool plugin is missing from the packaged backend');
  }
  cachedPluginPromise ??= buildOmnirushPluginFromSource().then((plugin) => {
    cachedPlugin = plugin;
    return plugin;
  });
  return cachedPluginPromise;
}

async function buildOmnirushPluginFromSource(): Promise<string> {
  const entrypoint = omnirushPluginEntrypointPath();
  if (!existsSync(entrypoint)) {
    throw new Error('Could not bundle the Omnirush tool plugin: source entrypoint is missing');
  }
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: 'bun',
    format: 'esm',
    minify: true,
  });
  if (!result.success) {
    throw new AggregateError(result.logs, 'Could not bundle the Omnirush tool plugin');
  }
  const output = result.outputs.find((candidate) => candidate.kind === 'entry-point');
  if (!output) throw new Error('Could not bundle the Omnirush tool plugin: no entry output');
  const plugin = await output.text();
  if (plugin.length < 10_000 || !/koryphaios\.kory-tools/.test(plugin)) {
    throw new Error('Omnirush tool plugin bundle failed its build-time integrity check');
  }
  return plugin;
}
