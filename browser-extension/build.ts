import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const root = import.meta.dir;
const out = join(root, 'unpacked');
await mkdir(out, { recursive: true });
for (const file of [
  'manifest.json',
  'popup.js',
  'popup.html',
  'worker.js',
  'content.js',
  'protocol.js',
]) {
  await copyFile(join(root, file), join(out, file));
}
await copyFile(
  join(root, '../desktop/src-tauri/src/workspace_browser_action.js'),
  join(out, 'workspace_browser_action.js'),
);
