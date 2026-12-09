#!/usr/bin/env bun
/**
 * Live product-level E2E for Devin CLI image input through the real backend.
 *
 * Drives a PACKAGED backend (backend/build/server.js) on a disposable data dir
 * and a non-default port through the product HTTP/WS API, with a fresh
 * temporary git repo as the project/workspace. Gated on
 * KORY_RUN_LIVE_PROVIDER_TESTS=1 — never runs by default and never touches the
 * user's real data/config dirs.
 *
 * Two scenarios, both on a real Devin turn:
 *   D1 — an image attached to the CURRENT message reaches the model.
 *   D2 — an image attached to an EARLIER message is still delivered on the next
 *        turn (the `@path` mention covers replayed history, not just the live
 *        turn). Without image replay the model cannot know the colour.
 *
 * Output: one JSON result line per scenario, booleans/counters only. No
 * prompts, no model output, no tokens, no credentials.
 *
 *   KORY_RUN_LIVE_PROVIDER_TESTS=1 bun scripts/e2e-devin-image-live.ts
 */
import { spawn, spawnSync, type Subprocess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';

if (process.env.KORY_RUN_LIVE_PROVIDER_TESTS !== '1') {
  console.log(
    JSON.stringify({ skipped: true, reason: 'set KORY_RUN_LIVE_PROVIDER_TESTS=1 to run live E2E' }),
  );
  process.exit(0);
}

const projectRoot = resolve(import.meta.dir, '..');
const backendDir = join(projectRoot, 'backend');
const bundlePath = join(backendDir, 'build', 'server.js');
const port = 3900 + Math.floor(Math.random() * 90);
const baseUrl = `http://127.0.0.1:${port}`;
const TURN_TIMEOUT_MS = 8 * 60_000;

const dataDir = mkdtempSync(join(tmpdir(), 'kory-devin-data-'));
const repoDir = mkdtempSync(join(tmpdir(), 'kory-devin-repo-'));
const logPath = join(dataDir, 'eval-backend.log');
let backend: Subprocess | undefined;

const emit = (scenario: string, result: Record<string, unknown>): void => {
  console.log(JSON.stringify({ scenario, ...result }));
};

const nonce = () => randomBytes(4).toString('hex');

// ── solid-colour PNG (no deps) — the filename never names the colour ──
function crc32(buf: Buffer): number {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  let crc = 0xffffffff;
  for (const byte of buf) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), out.length - 4);
  return out;
}
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Distinguishable, unambiguous solid fills. The prompt asks only for the
// dominant colour, so any correct answer contains the word with no synonyms.
const COLORS = {
  blue: [20, 40, 220] as [number, number, number],
  magenta: [220, 20, 180] as [number, number, number],
};

// ── API + WS plumbing ──
let token = '';
const headers = () => ({
  authorization: token,
  'content-type': 'application/json',
  'x-koryphaios-project': repoDir,
});
async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: headers(),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    data?: unknown;
    error?: string;
  };
  if (!res.ok || json.ok === false)
    throw new Error(`${method} ${path} -> ${res.status} ${json.error ?? ''}`);
  return json.data;
}

interface WSEvent {
  type: string;
  sessionId?: string;
  payload?: Record<string, unknown>;
}
let ws: WebSocket | undefined;
const pendingWaiters: Array<(e: WSEvent) => boolean> = [];
const eventLog: WSEvent[] = [];
function waitFor(pred: (e: WSEvent) => boolean, ms: number): Promise<WSEvent> {
  return new Promise((resolveP, reject) => {
    const timer = setTimeout(() => reject(new Error('waitFor timeout')), ms);
    pendingWaiters.push((e) => {
      if (!pred(e)) return false;
      clearTimeout(timer);
      resolveP(e);
      return true;
    });
  });
}
async function connectWs(): Promise<void> {
  await new Promise<void>((resolveWs, reject) => {
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { authorization: token } });
    ws.onopen = () => resolveWs();
    ws.onerror = (err) => reject(new Error(`ws error ${String(err)}`));
    ws.onmessage = (m) => {
      try {
        const ev = JSON.parse(String(m.data)) as WSEvent;
        if (ev.type === 'ping') ws!.send(JSON.stringify({ type: 'pong' }));
        eventLog.push(ev);
        for (const waiter of [...pendingWaiters])
          if (waiter(ev)) pendingWaiters.splice(pendingWaiters.indexOf(waiter), 1);
      } catch {
        /* ignore */
      }
    };
  });
}
function subscribe(sessionId: string): void {
  ws!.send(JSON.stringify({ type: 'subscribe_session', sessionId, replayHistory: false }));
}
/** Approve every permission request and answer every interactive question so a
 *  turn cannot park itself. */
function armApprovals(sessionId: string): void {
  void (async () => {
    for (;;) {
      const ev = await waitFor(
        (e) => e.type === 'permission.request' && e.sessionId === sessionId,
        TURN_TIMEOUT_MS,
      ).catch(() => null);
      if (!ev) return;
      ws!.send(
        JSON.stringify({
          type: 'permission.response',
          sessionId,
          payload: { id: ev.payload?.id, response: 'granted' },
        }),
      );
    }
  })();
  void (async () => {
    for (;;) {
      const ev = await waitFor(
        (e) => e.type === 'kory.ask_user' && e.sessionId === sessionId,
        TURN_TIMEOUT_MS,
      ).catch(() => null);
      if (!ev) return;
      const payload = ev.payload as { questionId?: string } | undefined;
      ws!.send(
        JSON.stringify({
          type: 'user_input',
          sessionId,
          selection: 'Continue autonomously and answer the question directly.',
          questionId: payload?.questionId,
        }),
      );
    }
  })();
}

function textOf(m: { content?: string; parts?: unknown[] }): string {
  if (m.content) return m.content;
  return (m.parts ?? [])
    .map((part) => {
      const p = part as { text?: string; content?: string };
      return p.text ?? p.content ?? '';
    })
    .join('\n');
}

async function sendTurn(
  sessionId: string,
  content: string,
  model: string,
  attachments?: unknown[],
  // Mirrors the composer's "use images with this model" consent: an image from
  // an earlier message is still an image input for this turn, so the override
  // must be sent on the follow-up too.
  imageInputMode?: 'allow',
): Promise<{ outcome: string; terminalReason: string; reply: string }> {
  const startIdx = eventLog.length;
  armApprovals(sessionId);
  const done = waitFor(
    (e) =>
      e.type === 'run.state' &&
      e.sessionId === sessionId &&
      (e.payload?.snapshot as { status?: string } | undefined)?.status === 'terminal',
    TURN_TIMEOUT_MS,
  );
  await api('POST', '/api/messages', {
    sessionId,
    content,
    clientMessageId: `e2e_${randomBytes(8).toString('hex')}`,
    model,
    ...(attachments ? { attachments } : {}),
    ...(imageInputMode ? { imageInputMode } : {}),
  });
  let outcome = 'complete';
  let terminalReason = '';
  try {
    const ev = await done;
    const snapshot = ev.payload?.snapshot as { phase?: string; terminalReason?: string };
    terminalReason = snapshot.terminalReason ?? '';
    outcome =
      snapshot.phase === 'cancelled' ? 'cancel' : snapshot.phase === 'error' ? 'fail' : 'complete';
  } catch {
    outcome = 'timeout';
  }
  void startIdx;
  const projection = (await api('GET', `/api/messages/${sessionId}`)) as {
    messages?: Array<{ role?: string; content?: string; parts?: unknown[] }>;
  };
  const reply = (projection.messages ?? [])
    .filter((m) => m.role === 'assistant')
    .map(textOf)
    .join('\n');
  return { outcome, terminalReason, reply };
}

async function main(): Promise<void> {
  if (!existsSync(bundlePath)) {
    const b = spawnSync('bun', ['run', 'build'], { cwd: backendDir, stdio: 'inherit' });
    if (b.status !== 0) throw new Error('backend bundle build failed');
  }
  spawnSync('git', ['init', '-q'], { cwd: repoDir });
  spawnSync(
    'git',
    [
      '-c',
      'user.email=e2e@local',
      '-c',
      'user.name=e2e',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ],
    { cwd: repoDir },
  );

  backend = spawn('bun', [bundlePath], {
    cwd: backendDir,
    env: { ...process.env, KORYPHAIOS_PORT: String(port), KORYPHAIOS_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const writer = Bun.file(logPath).writer();
  backend.stdout?.on('data', (c: Buffer) => void writer.write(c));
  backend.stderr?.on('data', (c: Buffer) => void writer.write(c));

  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/auth/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin' }),
      });
      if (res.ok) {
        const body = (await res.json()) as { data?: { bearerToken?: string } };
        token = body.data?.bearerToken ?? '';
        if (token) break;
      }
    } catch {
      /* retry */
    }
    await Bun.sleep(1000);
  }
  if (!token) throw new Error('backend never became ready');
  await connectWs();

  // Connect the Devin CLI harness: the marker only says "use the locally
  // logged-in devin binary"; the CLI owns the real session.
  await api('PUT', '/api/providers/devin', { authToken: 'devin-cli-session' });

  const providers = (await api('GET', '/api/providers')) as Array<{
    name?: string;
    adapterAvailable?: boolean;
    allAvailableModels?: Array<{ id?: string; supportsAttachments?: boolean }>;
    models?: string[];
  }>;
  const devin = providers.find((p) => p.name === 'devin');
  const models = devin?.allAvailableModels ?? [];
  const visionModel = models.find((m) => m.supportsAttachments === true)?.id;
  // Devin's `models list` reports no modalities, so on a host whose models.dev
  // lookup has no row for the slug nothing advertises vision. The composer's
  // explicit "use images with this model" consent (imageInputMode=allow) is the
  // user-correctable path; the transport itself is what is under test here.
  // `swe-*` ids are the account's free tier and still accept images, so the
  // probe does not depend on paid weekly allowance being available.
  const bareModelId =
    models.find((m) => typeof m.id === 'string' && /^swe-/.test(m.id))?.id ??
    visionModel ??
    models.find((m) => m.id && m.id !== 'adaptive')?.id ??
    models[0]?.id;
  if (!bareModelId) throw new Error('devin reported no models');
  // The composer's routing key is `provider:model`; a bare id can resolve to a
  // different provider whose catalog carries a similar name.
  const modelId = `devin:${bareModelId}`;
  emit('setup', {
    devinAvailable: devin?.adapterAvailable === true,
    model: modelId,
    modelAdvertisesVision: !!visionModel,
    modelCount: models.length,
  });

  const only = (process.env.KORY_E2E_SCENARIOS ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const runs = (id: string) => only.length === 0 || only.includes(id);

  const newSession = async (title: string): Promise<string> => {
    const s = (await api('POST', '/api/sessions', { title, workingDirectory: repoDir })) as {
      id: string;
    };
    subscribe(s.id);
    return s.id;
  };
  const attachment = (color: keyof typeof COLORS) => ({
    type: 'image',
    data: solidPng(96, 64, COLORS[color]).toString('base64'),
    name: 'screenshot.png',
    mimeType: 'image/png',
  });

  // D1 — the image in THIS message reaches the model.
  if (runs('D1')) {
    const t0 = Date.now();
    const session = await newSession(`devin-d1-${nonce()}`);
    const t = await sendTurn(
      session,
      'Use the kory view_image tool on the image in this message, then reply with the single English word for its dominant colour, lowercase and nothing else. Do not use any other tool.',
      modelId,
      [attachment('blue')],
      'allow',
    );
    emit('D1', {
      outcome: t.outcome,
      reason: t.terminalReason.slice(0, 120),
      completed: t.outcome === 'complete',
      seesCurrentImage: /\b(blue|indigo|navy|azure)\b/i.test(t.reply),
      ...(process.env.KORY_E2E_VERBOSE === '1'
        ? { answerPreview: t.reply.trim().slice(0, 120) }
        : {}),
      wallMs: Date.now() - t0,
    });
  }

  // D2 — an image from a PREVIOUS message is still delivered on the next turn.
  if (runs('D2')) {
    const t0 = Date.now();
    const session = await newSession(`devin-d2-${nonce()}`);
    const first = await sendTurn(
      session,
      'Keep the screenshot in this message for the next question. Do not describe it yet; reply only with the word READY.',
      modelId,
      [attachment('magenta')],
      'allow',
    );
    let delayed = { outcome: 'skipped', terminalReason: '', reply: '' };
    if (first.outcome === 'complete') {
      delayed = await sendTurn(
        session,
        'An earlier message in this conversation contains an [Image attachment: <path>] line. Pass that exact path to the kory view_image tool, then reply with the single English word for the dominant colour of that image, lowercase and nothing else. Do not list or read any other files.',
        modelId,
        undefined,
        'allow',
      );
    }
    emit('D2', {
      firstOutcome: first.outcome,
      outcome: delayed.outcome,
      reason: delayed.terminalReason.slice(0, 120),
      completed: delayed.outcome === 'complete',
      // Magenta [220,20,180] is legitimately describable as pink/purple by a
      // vision model; accept the family, not one word.
      seesHistoricalImage: /\b(magenta|pink|purple|fuchsia|violet|rose)\b/i.test(delayed.reply),
      ...(process.env.KORY_E2E_VERBOSE === '1'
        ? { answerPreview: delayed.reply.trim().slice(0, 120) }
        : {}),
      wallMs: Date.now() - t0,
    });
  }
}

try {
  await main();
} catch (error) {
  emit('FATAL', { error: error instanceof Error ? error.message.slice(0, 200) : 'unknown' });
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  if (backend) {
    backend.kill('SIGTERM');
    await Bun.sleep(1500);
    if (backend.exitCode === null) backend.kill('SIGKILL');
  }
  if (process.env.KORY_E2E_KEEP === '1') {
    console.error(`KEPT disposable data: ${dataDir} repo: ${repoDir}`);
  } else {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
}
