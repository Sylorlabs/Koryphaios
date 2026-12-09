import { describe, expect, it } from 'bun:test';
import { createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __workBuddyEdgeSyncTesting } from '../workbuddy-edge-sync';

const testing = __workBuddyEdgeSyncTesting as any;

function credentialFixture() {
  const channel = 'executor:5764672a-2575-582d-ad9b-ea3be5ea4602';
  return {
    channel,
    credentials: {
      connectToken: 'connect',
      publishToken: 'publish',
      subscriptionTokens: {},
      encryptionKeys: { [channel]: randomBytes(32).toString('base64') },
      signingKeys: { [channel]: randomBytes(32).toString('base64') },
      apisixPublishUrl: 'https://example.invalid/publish',
      cfWsUrl: 'wss://example.invalid/websocket',
      maxPayloadBytes: 49152,
      expiresIn: 1800,
      renewBefore: 120,
      keyVersion: 1,
    },
  };
}

describe('workbuddy edge-sync protocol helpers', () => {
  it('derives the WBIPC ticket id exactly as the broker does', () => {
    // SHA-256("ticket") begins 14069429..., and WBIPC keeps its first 16 hex chars.
    expect(testing.ticketId('ticket')).toBe('14069429150abcbf');
  });

  it('computes client and server proofs over role-separated length-prefixed transcripts', () => {
    const transcript = {
      protocol: 1,
      endpoint: '/tmp/broker.sock',
      clientNonce: 'client-nonce',
      serverNonce: 'server-nonce',
    };
    const clientProof = testing.computeProof('ticket', 'client', transcript);
    const serverProof = testing.computeProof('ticket', 'server', transcript);
    expect(clientProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(serverProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(clientProof).not.toBe(serverProof);

    // Independent calculation with an explicitly length-prefixed transcript.
    const parts = [
      'wbipc-c',
      '1',
      transcript.endpoint,
      transcript.clientNonce,
      transcript.serverNonce,
    ];
    const chunks: Buffer[] = [];
    for (const part of parts) {
      const body = Buffer.from(part, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(body.length, 0);
      chunks.push(length, body);
    }
    const expected = createHmac('sha256', Buffer.from('ticket', 'utf8'))
      .update(Buffer.concat(chunks))
      .digest('base64url');
    expect(clientProof).toBe(expected);
  });

  it('packs a decryptable AES-GCM envelope with the exact signed field ordering', () => {
    const { channel, credentials } = credentialFixture();
    const payload = { type: 'prompt.submit', prompt: 'hello', nested: { ok: true } };
    const [envelope] = testing.packEnvelope(payload, channel, credentials, 'device-id') as any[];
    expect(envelope.v).toBe(1);
    expect(envelope.partIndex).toBe(0);
    expect(envelope.partTotal).toBe(1);
    expect(envelope.keyVersion).toBe(1);
    expect(envelope.senderDeviceId).toBe('device-id');
    expect(envelope.traceOperation).toBe('request');

    const signatureInput = {
      v: envelope.v,
      msgId: envelope.msgId,
      partIndex: envelope.partIndex,
      partTotal: envelope.partTotal,
      eventId: envelope.eventId,
      ts: envelope.ts,
      iv: envelope.iv,
      ciphertext: envelope.ciphertext,
      tag: envelope.tag,
      keyVersion: envelope.keyVersion,
      senderDeviceId: envelope.senderDeviceId,
    };
    const signingKey = Buffer.from(credentials.signingKeys[channel], 'base64');
    const expectedSig = createHmac('sha256', signingKey)
      .update(JSON.stringify(signatureInput), 'utf8')
      .digest('base64');
    expect(envelope.sig).toBe(expectedSig);

    const encryptionKey = Buffer.from(credentials.encryptionKeys[channel], 'base64');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      encryptionKey,
      Buffer.from(envelope.iv, 'base64'),
    );
    decipher.setAAD(Buffer.from(`${envelope.msgId}|0|1|${envelope.keyVersion}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    expect(JSON.parse(plaintext)).toEqual(payload);
  });

  it('extracts assistant output text and usage from daemon JSONL rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-edge-ledger-'));
    const path = join(dir, 'session.jsonl');
    writeFileSync(
      path,
      [
        JSON.stringify({ type: 'session-meta', id: 'meta' }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hi' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'assistant-1',
          status: 'completed',
          content: [
            { type: 'output_text', text: 'hello ' },
            { type: 'output_text', text: 'world' },
          ],
          providerData: { usage: { inputTokens: 10, outputTokens: 2 } },
        }),
      ].join('\n'),
    );
    expect(testing.extractAssistantRows(path)).toEqual([
      {
        id: 'assistant-1',
        text: 'hello world',
        status: 'completed',
        tokensIn: 10,
        tokensOut: 2,
        error: undefined,
      },
    ]);
  });

  it('parses terminal completion and dispatch errors from SDK conversation logs', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-edge-config-'));
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const logDir = join(root, 'logs', '2026-01-01', 'sdk', 'conversations');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, `${sessionId}.log`),
      `noise\nstate-machine:transition {"input":"TURN_COMPLETED"}\n`,
    );
    expect(testing.readConversationState(root, sessionId)).toEqual({
      completed: true,
      error: undefined,
    });

    writeFileSync(
      join(logDir, `${sessionId}.log`),
      `prompt:dispatch-failed:terminalError {"rawErrorMessage":"Selected model unavailable"}\n`,
    );
    expect(testing.readConversationState(root, sessionId)).toEqual({
      completed: false,
      error: 'Selected model unavailable',
    });
  });

  it('parses runtime TURN_ERROR refusal metadata and incomplete assistant provider errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-edge-turn-error-'));
    const sessionId = '22222222-2222-4333-8444-555555555555';
    const logDir = join(root, 'logs', '2026-01-01', 'sdk', 'conversations');
    mkdirSync(logDir, { recursive: true });
    const inner = JSON.stringify({
      code: -32003,
      message: 'outer',
      data: { details: '429 Credits exhausted. Please purchase add-on packs.' },
    });
    writeFileSync(
      join(logDir, `${sessionId}.log`),
      `runtime.applyStopReason {"event":"TURN_ERROR","errorMessageMetaPreview":${JSON.stringify(inner)}}
`,
    );
    expect(testing.readConversationState(root, sessionId).error).toBe(
      '429 Credits exhausted. Please purchase add-on packs.',
    );
  });

  it('discovers WorkBuddy device and account ids without exposing secrets', () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-edge-identity-'));
    const userId = 'ab59971b-1430-4df2-9570-eaaa4b21ce78';
    const deviceId = '5764672a-2575-582d-ad9b-ea3be5ea4602';
    writeFileSync(join(root, 'device-id'), `${deviceId}\n`);
    mkdirSync(join(root, userId));
    expect(testing.readDeviceId(root)).toBe(deviceId);
    expect(testing.readUserId(root)).toBe(userId);
  });
});
