import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WSMessage } from '@koryphaios/shared';
import {
  onRealtimeEvent,
  onRealtimeReconnect,
  publishRealtimeEvent,
  publishRealtimeReconnect,
  resetRealtimeBusForTesting,
  sendRealtimeCommand,
  setRealtimeSender,
  setRealtimeSessionSubscriber,
  subscribeRealtimeSession,
} from './realtime-bus';

afterEach(() => resetRealtimeBusForTesting());

describe('realtime bus', () => {
  it('delivers by event type, isolates a throwing listener and unsubscribes', () => {
    const output = vi.fn();
    const bad = vi.fn(() => {
      throw new Error('boom');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    onRealtimeEvent('terminal.output', bad);
    const off = onRealtimeEvent('terminal.output', output);
    const msg = { type: 'terminal.output', sessionId: 's', payload: {}, timestamp: 1 } as WSMessage;
    publishRealtimeEvent(msg);
    publishRealtimeEvent({ ...msg, type: 'terminal.exit' } as WSMessage);
    expect(output).toHaveBeenCalledTimes(1);
    off();
    publishRealtimeEvent(msg);
    expect(output).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('reports a closed socket and forwards reconnects and subscriptions', () => {
    expect(sendRealtimeCommand({ type: 'terminal.input' })).toBe(false);
    const sender = vi.fn(() => true);
    setRealtimeSender(sender);
    expect(sendRealtimeCommand({ type: 'terminal.input' })).toBe(true);
    const reconnect = vi.fn();
    onRealtimeReconnect(reconnect);
    publishRealtimeReconnect();
    expect(reconnect).toHaveBeenCalledOnce();
    const subscribe = vi.fn();
    setRealtimeSessionSubscriber(subscribe);
    subscribeRealtimeSession('');
    subscribeRealtimeSession('s1');
    expect(subscribe).toHaveBeenCalledExactlyOnceWith('s1');
  });
});
