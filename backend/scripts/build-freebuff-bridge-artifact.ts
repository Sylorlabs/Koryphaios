import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';

const BRIDGE_SOURCE_PATH = resolve(import.meta.dir, '../src/providers/kory-mcp-bridge.ts');
const EMBEDDED_STUB_PATH = resolve(
  import.meta.dir,
  '../src/providers/freebuff-embedded-mcp-bridge.ts',
);

export async function buildFreebuffMcpBridgeArtifact(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [BRIDGE_SOURCE_PATH],
    target: 'bun',
    format: 'esm',
    minify: true,
  });
  if (!result.success) {
    throw new AggregateError(result.logs, 'Freebuff MCP bridge artifact build failed');
  }
  const output = result.outputs.find((candidate) => candidate.kind === 'entry-point');
  if (!output) throw new Error('Freebuff MCP bridge artifact build produced no entry point');
  const artifact = await output.text();
  if (artifact.length < 100_000 || !/\brunBridge\b/.test(artifact)) {
    throw new Error('Freebuff MCP bridge artifact failed its build-time integrity check');
  }
  return artifact;
}

export function freebuffMcpBridgeArtifactPlugin(bundle: string): BunPlugin {
  return {
    name: 'freebuff-mcp-bridge-artifact',
    setup(build) {
      build.onLoad({ filter: /freebuff-embedded-mcp-bridge\.ts$/ }, (args) => {
        if (args.path !== EMBEDDED_STUB_PATH) return undefined;
        return {
          loader: 'js',
          contents: `export const EMBEDDED_FREEBUFF_MCP_BRIDGE_BUNDLE = ${JSON.stringify(bundle)};`,
        };
      });
    },
  };
}
