/**
 * Isolated CLI-chat scan/import process.
 *
 * Discovery touches multi-gigabyte CLI databases and transcript trees. Imports
 * deliberately parse whole selected transcripts and write them in one database
 * transaction. Both are intentionally isolated from the API process so health,
 * websocket, and session traffic stay responsive on real user machines. The
 * parent communicates with this entrypoint through one base64url JSON argv job
 * and one JSON stdout response.
 */
import { discoverCliChats, importCliChats } from './cli-chat-porting';

type CliChatWorkerJob =
  | { kind: 'discover' }
  | { kind: 'import'; chatIds: string[] };

function decodeJob(argv: string[]): CliChatWorkerJob {
  const prefix = '--kory-cli-chat-job=';
  const encoded = argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
  if (!encoded) return { kind: 'discover' };
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && (parsed as { kind?: unknown }).kind === 'import') {
      const chatIds = (parsed as { chatIds?: unknown }).chatIds;
      return {
        kind: 'import',
        chatIds: Array.isArray(chatIds)
          ? chatIds.filter((id): id is string => typeof id === 'string')
          : [],
      };
    }
  } catch {
    // A malformed job is never trusted as an import instruction.
  }
  return { kind: 'discover' };
}

export async function runCliChatImportScanChild(argv: string[] = process.argv): Promise<void> {
  try {
    const job = decodeJob(argv);
    const result =
      job.kind === 'import' ? await importCliChats({ chatIds: job.chatIds }) : discoverCliChats();
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(JSON.stringify({ ok: false, error: message }));
    process.exitCode = 1;
  }
}

if (import.meta.main) await runCliChatImportScanChild();
