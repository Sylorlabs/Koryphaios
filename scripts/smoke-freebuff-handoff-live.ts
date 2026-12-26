#!/usr/bin/env bun
/**
 * Live Freebuff handoff smoke: a long multi-turn history (emoji, surrogate
 * pairs, CRLF) flattened by the real adapter, pasted into the real OpenTUI,
 * submitted, and answered. Verifies the paste receipt path end to end and
 * that the model recalls a needle buried mid-history.
 *
 * Gated on KORY_RUN_LIVE_PROVIDER_TESTS=1. Disposable DB/root only; prompt
 * and pane text are never printed — booleans/counters only. The account
 * admits ONE live session: if another Freebuff session owns the slot, the
 * turn fails closed with SLOT_BUSY and this script reports `blocked: slot`.
 */
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

if (process.env.KORY_RUN_LIVE_PROVIDER_TESTS !== '1') {
  console.error('Set KORY_RUN_LIVE_PROVIDER_TESTS=1 to authorize a real Freebuff handoff turn.');
  process.exit(2);
}
const root = mkdtempSync(join(tmpdir(), 'kory-freebuff-handoff-'));
process.env.DATABASE_URL = join(root, 'probe.db');
process.env.KORYPHAIOS_DATA_DIR = join(root, 'data');
process.env.PROJECT_ROOT = root;
const { initDb, getDb } = await import('../backend/src/db');
const { verifySignedBridgeRequest } = await import('../backend/src/providers/bridge-grant');
const { discoverFreebuffAccounts } = await import('../backend/src/providers/auth-utils');
const {
  FreebuffProvider,
  freebuffStartupState,
  freebuffPromptReady,
  freebuffPromptReceiptMatches,
} = await import('../backend/src/providers/freebuff-cli');
const { refreshFreebuffRuntimeStatus, createFreebuffTurnRuntime } =
  await import('../backend/src/providers/freebuff-runtime');

const abort = new AbortController();
const timer = setTimeout(() => abort.abort(), 420_000);

const needle = `HANDOFF${randomBytes(6).toString('hex').toUpperCase()}`;
const emojiTurn =
  'Previous agent note 🚀✨🧪: investigated the renderer, found the leak in the paste path 💥, verified with a profile.';
// Multi-turn history as a prior agent would leave it: user/assistant/tool
// turns, emoji + surrogate pairs, CRLF line endings, one buried needle.
const history: Array<{ role: string; content: string }> = [];
for (let turn = 0; turn < 14; turn += 1) {
  history.push({
    role: 'user',
    content:
      `Turn ${turn} of the handoff transcript 📜🔍 — please review the prior findings and keep the summary tight.\r\n` +
      `Context line with accents café naïve résumé and flags 🇯🇵🇺🇸🇬🇴.\r\n`.repeat(6),
  });
  history.push({
    role: 'assistant',
    content:
      (turn === 5
        ? `Mid-history checkpoint: the migration codename is ${needle}. Everything after this line is routine recap.\r\n`
        : `Acknowledged turn ${turn}; prior findings retained, no action needed yet. 🧭\r\n`) +
      'Recap filler describing completed steps, decisions taken, and files already touched. '.repeat(
        10,
      ),
  });
}
history.push({
  role: 'user',
  content:
    'You are taking over this task from another agent. Using ONLY the transcript above, reply with exactly the migration codename from the mid-history checkpoint and nothing else.',
});

try {
  const accounts = discoverFreebuffAccounts();
  if (!accounts.length) throw new Error('No Freebuff CLI account. Run freebuff login first.');
  const runtime = await refreshFreebuffRuntimeStatus(true);
  if (!runtime.available) throw new Error(runtime.reason ?? 'Freebuff runtime unavailable');
  await initDb();

  // The real adapter requires its signed MCP bridge catalog to answer before
  // it will paste; stand up the same disposable loopback server the notes
  // probe uses. This handoff needs no tools, so the catalog is empty and any
  // execution is refused — readiness is what matters.
  const sessionId = `freebuff-handoff-${randomBytes(8).toString('hex')}`;
  const bridgeServer = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (
        request.method !== 'POST' ||
        !['/api/v1/mcp-bridge/catalog', '/api/v1/mcp-bridge/execute'].includes(path)
      )
        return new Response('Not found', { status: 404 });
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const grant = verifySignedBridgeRequest(request.headers, 'mcp', request.method, path, body);
      if (!grant || grant.sessionId !== sessionId || body.sessionId !== sessionId)
        return new Response('Unauthorized', { status: 401 });
      if (path.endsWith('/catalog')) return Response.json({ tools: [] });
      return Response.json({
        output: 'No tools are available in this handoff smoke.',
        isError: true,
      });
    },
  });
  process.env.KORYPHAIOS_HOST = '127.0.0.1';
  process.env.KORYPHAIOS_PORT = String(bridgeServer.port);

  let receiptLogged = false;
  let receiptOk = false;
  let receiptChars = 0;
  const provider = new FreebuffProvider(
    { name: 'freebuff', disabled: false },
    {
      createRuntime: async (options) => {
        const inner = await createFreebuffTurnRuntime(options);
        let pasted = false;
        return {
          ...inner,
          tmux: async (args: string[]) => {
            const result = await inner.tmux(args);
            if (args[0] === 'paste-buffer') pasted = true;
            if (pasted && args[0] === 'capture-pane' && !receiptLogged) {
              receiptLogged = true;
              const prompt = readFileSync(join(options.runRoot, 'prompt.txt'), 'utf8');
              receiptChars = prompt.length;
              receiptOk = freebuffPromptReceiptMatches(result, prompt.length);
              // The displayed count itself (not pane text) pins the observed
              // receipt shape for the regression test. Counts only, never prose.
              const shown = /([\d][\d,]*)\s*chars/i.exec(result)?.[1] ?? null;
              console.log(
                JSON.stringify({
                  stage: 'paste_receipt_live',
                  expectedCharacters: prompt.length,
                  displayedCount: shown ? Number(shown.replace(/,/g, '')) : null,
                  receiptMatches: receiptOk,
                  ready: freebuffPromptReady(result, prompt),
                  nativeTextCard: /\d[\d,]* chars/.test(result),
                  pasteToast: /Pasted text/.test(result),
                  startupState: freebuffStartupState(result),
                  firstReceiptPoll: true,
                }),
              );
            }
            return result;
          },
        };
      },
    },
  );

  const models = await provider.refreshModels();
  if (!models.length)
    throw new Error(provider.getModelDiscoveryError() ?? 'CLI model discovery failed');

  let completed = false;
  let sawNeedle = false;
  let errorText = '';
  for await (const event of provider.streamResponse({
    sessionId,
    model: models[0]!.id,
    workingDirectory: root,
    harnessRole: 'critic',
    signal: abort.signal,
    systemPrompt:
      'Synthetic handoff check. Answer only from the transcript provided. No tools are needed; reply with the single codename requested.',
    messages: history.map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    })),
  })) {
    if (event.type === 'content_delta' && event.content?.includes(needle)) sawNeedle = true;
    if (event.type === 'complete') completed = true;
    if (event.type === 'error') errorText = event.error ?? '';
  }
  bridgeServer.stop(true);

  const slotBusy = /live-session slot is in use/i.test(errorText);
  console.log(
    JSON.stringify({
      stage: 'handoff_result',
      receiptLogged,
      receiptChars,
      receiptOk,
      completed,
      needleRecalled: sawNeedle,
      slotBusy,
      blocked: slotBusy ? 'slot' : undefined,
      ...(errorText
        ? { errorClass: slotBusy ? 'slot_busy' : 'other', errorPreview: errorText.slice(0, 160) }
        : {}),
    }),
  );
  if (slotBusy) {
    console.log(
      JSON.stringify({
        stage: 'blocked',
        reason:
          'another Freebuff session owns the account live-session slot; close it (or take over in its TUI) and rerun',
      }),
    );
    process.exitCode = 3;
  } else if (!(completed && sawNeedle && receiptOk)) {
    process.exitCode = 1;
  }
} catch (error) {
  console.error(JSON.stringify({ stage: 'fatal', message: String(error).slice(0, 200) }));
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  abort.abort();
  try {
    getDb().close();
  } catch {
    /* db may not have opened */
  }
  rmSync(root, { recursive: true, force: true });
}
