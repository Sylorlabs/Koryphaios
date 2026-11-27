import type { WSMessage } from '@koryphaios/shared';
import { wsBroker, type BrokerEvent } from '../pubsub';
import { serverLog } from '../logger';
import { laneWrap, runContained } from '../runtime/lanes';
import { WSManager } from './ws-manager';
import { StreamCoalescer } from './stream-coalescer';

// Resubscribe backoff after the broker stream fails or ends: 1s, 2s, 4s…
// capped at 30s. Reset to the floor once the pump reads events again.
const RESTART_MIN_DELAY_MS = 1_000;
const RESTART_MAX_DELAY_MS = 30_000;

/**
 * Initialize the WebSocket broker.
 * This bridges the global pub/sub broker to the active WebSocket connections.
 *
 * Fault isolation:
 * - `deliver` contains enqueue-time faults per event — one bad event kills one
 *   delivery, never the pump.
 * - `publish` contains broadcast faults at the boundary the StreamCoalescer
 *   calls, which also covers its internal flush timer — a throwing broadcast
 *   cannot escape into a setTimeout callback.
 * - A terminal read failure or a stream that ends resubscribes after
 *   exponential backoff instead of silently ending the bridge. Only a
 *   deliberate broker shutdown (or the returned stop function) ends the pump.
 *
 * Returns a disposer that stops the pump and releases the subscription.
 */
export function initWSBroker(manager: WSManager): () => void {
  const publish = laneWrap('ws.broker-publish', (message: WSMessage): void => {
    if (message.sessionId) {
      manager.broadcastToSession(message.sessionId, message);
    } else {
      manager.broadcast(message);
    }
  });

  const coalescer = new StreamCoalescer(publish);
  const deliver = laneWrap('ws.broker-deliver', (message: WSMessage): void => {
    coalescer.enqueue(message);
  });

  let stopped = false;
  let activeReader: ReadableStreamDefaultReader<BrokerEvent<WSMessage>> | null = null;
  let wake: (() => void) | null = null;

  const backoff = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      // stop() wakes the pending backoff so a shutdown never waits out a delay.
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
    });

  const disposeCoalescer = (): void => {
    try {
      coalescer.dispose();
    } catch (err) {
      serverLog.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'WS broker coalescer dispose failed',
      );
    }
  };

  const pump = async (): Promise<void> => {
    let restartDelayMs = RESTART_MIN_DELAY_MS;
    while (!stopped) {
      try {
        activeReader = wsBroker.subscribe().getReader();
        try {
          while (!stopped) {
            const { value, done } = await activeReader.read();
            if (done) break;
            if (value?.payload) {
              deliver(value.payload);
              // A live stream resets the restart backoff to the floor.
              restartDelayMs = RESTART_MIN_DELAY_MS;
            }
          }
        } finally {
          activeReader.releaseLock();
          activeReader = null;
        }
        if (stopped || wsBroker.isShuttingDown()) break;
        serverLog.warn('WS broker event stream ended; resubscribing');
      } catch (err) {
        // Deliberate shutdown ends the bridge; anything else restarts it.
        if (stopped || wsBroker.isShuttingDown()) break;
        serverLog.error(
          { err: err instanceof Error ? err.message : String(err) },
          'WS broker pump failed; restarting after backoff',
        );
      }
      await backoff(restartDelayMs);
      restartDelayMs = Math.min(restartDelayMs * 2, RESTART_MAX_DELAY_MS);
    }
    disposeCoalescer();
  };

  // The pump itself is a floating promise; contain any fault that slips past
  // its internal guards so the bridge can never become an unhandled rejection.
  void runContained('ws.broker-bridge', pump);

  return () => {
    stopped = true;
    wake?.();
    void activeReader?.cancel().catch(() => {});
  };
}
