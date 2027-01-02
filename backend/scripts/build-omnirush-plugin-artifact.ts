import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';

const PLUGIN_SOURCE_PATH = resolve(import.meta.dir, '../src/providers/omnirush-plugin-runtime.ts');
const EMBEDDED_STUB_PATH = resolve(
  import.meta.dir,
  '../src/providers/omnirush-embedded-plugin.ts',
);

export async function buildOmnirushPluginArtifact(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [PLUGIN_SOURCE_PATH],
    target: 'bun',
    format: 'esm',
    minify: true,
  });
  if (!result.success) {
    throw new AggregateError(result.logs, 'Omnirush plugin artifact build failed');
  }
  const output = result.outputs.find((candidate) => candidate.kind === 'entry-point');
  if (!output) throw new Error('Omnirush plugin artifact build produced no entry point');
  const artifact = await output.text();
  if (artifact.length < 10_000 || !/\bkoryphaios\.kory-tools\b/.test(artifact)) {
    throw new Error('Omnirush plugin artifact failed its build-time integrity check');
  }
  return artifact;
}

export function omnirushPluginArtifactPlugin(bundle: string): BunPlugin {
  return {
    name: 'omnirush-plugin-artifact',
    setup(build) {
      build.onLoad({ filter: /omnirush-embedded-plugin\.ts$/ }, (args) => {
        if (args.path !== EMBEDDED_STUB_PATH) return undefined;
        return {
          loader: 'js',
          contents: `export const EMBEDDED_OMNIRUSH_PLUGIN_BUNDLE = ${JSON.stringify(bundle)};`,
        };
      });
    },
  };
}
