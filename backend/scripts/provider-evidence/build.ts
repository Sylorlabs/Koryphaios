// Build into the disposable data root so another build cannot replace the
// bundle during a run. The CLI lane also needs a sibling bridge.
import { join } from 'node:path';
import { currentV1SkillEvaluationContractsPlugin } from '../build-current-v1-contracts';
import {
  buildOmnirushPluginArtifact,
  omnirushPluginArtifactPlugin,
} from '../build-omnirush-plugin-artifact';
const bundle = await Bun.build({
  entrypoints: [join(import.meta.dir, 'smoke-server.ts')],
  target: 'bun',
  outdir: process.argv[2],
  plugins: [
    currentV1SkillEvaluationContractsPlugin(),
    omnirushPluginArtifactPlugin(await buildOmnirushPluginArtifact()),
  ],
});
if (!bundle.success) throw new Error('Could not build smoke backend');
const bridge = await Bun.build({
  entrypoints: [join(import.meta.dir, '../../src/providers/kory-mcp-bridge.ts')],
  target: 'bun',
  outdir: process.argv[2],
});
if (!bridge.success) throw new Error('Could not build smoke bridge');
