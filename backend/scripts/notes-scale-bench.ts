// Times the Notes paths that run on the backend's only thread, on a synthetic
// vault. Usage: bun run scripts/notes-scale-bench.ts <workdir> [documents]
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const workdir = process.argv[2];
if (!workdir) throw new Error('usage: notes-scale-bench.ts <workdir> [documents]');
const total = Number(process.argv[3] ?? 45_000);
const vault = join(workdir, 'vault');
process.env.DATABASE_URL = join(workdir, 'bench.db');
process.env.KORYPHAIOS_DATA_DIR = join(workdir, 'data');

if (!existsSync(vault)) {
  for (let i = 0; i < total; i++) {
    const topic = i % 900;
    const dir = join(vault, `area-${topic % 40}`, `topic-${topic}`);
    if (i < 900) mkdirSync(dir, { recursive: true });
    const link = i % 20 === 0 ? `\nSee [[note-${(i + 1) % total}]].\n` : '';
    writeFileSync(
      join(dir, `note-${i}.md`),
      `# Note ${i}\n\n${'lorem ipsum dolor '.repeat(60)}${link}`,
    );
  }
}

const { initDb } = await import('../src/db');
await initDb();
const notes = await import('../src/notes/notes-service');

async function measure(name: string, work: () => Promise<unknown>) {
  let worst = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last - 5);
    last = now;
  }, 5);
  await Bun.sleep(20);
  worst = 0;
  last = performance.now();
  const startedAt = performance.now();
  await work();
  const total = performance.now() - startedAt;
  await Bun.sleep(20);
  clearInterval(timer);
  console.log(
    `${name.padEnd(28)} ${String(Math.round(total)).padStart(7)} ms   worst stall ${Math.round(worst)} ms`,
  );
}

await measure('project sync', () => notes.syncProjectDocuments(vault, { maxFiles: 0 }));
await measure('project sync (unchanged)', () => notes.syncProjectDocuments(vault, { maxFiles: 0 }));
let version = '';
await measure('list notes (tools)', async () => JSON.stringify(await notes.listNotes({}, vault)));
await measure('list payload (UI)', async () => {
  version = (await notes.listNotesPayload(vault)).version;
});
await measure('list payload (cached)', () => notes.listNotesPayload(vault));
await measure('list payload (since)', () => notes.listNotesPayload(vault, version));
await measure('agent catalog', () => notes.getNotesCatalog(vault));
await measure('agent catalog (again)', () => notes.getNotesCatalog(vault));
await measure('folder tree', () => notes.getFolderTree(vault));
await measure('graph', () => notes.getGraphData(vault));
console.log(`peak rss ${Math.round(process.resourceUsage().maxRSS / 2 ** 20)} MB`);
process.exit(0);
