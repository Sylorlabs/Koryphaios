import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import {
  buildMdnsQuery,
  COMPUTE_NODE_MDNS_SERVICE,
  decodeDnsPacket,
  MDNS_MULTICAST_ADDRESS,
  MDNS_PORT,
  parseServiceAnnouncements,
  type DiscoveredNode,
  type DnsPacket,
} from '@koryphaios/shared';

export function localLanIpv4(): string {
  const candidates: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      candidates.push(entry.address);
    }
  }
  const rank = (address: string): number => {
    if (address.startsWith('192.168.')) return 0;
    if (address.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
    return 3;
  };
  candidates.sort((a, b) => rank(a) - rank(b));
  return candidates[0] ?? '127.0.0.1';
}

export interface BrowseMdnsOptions {
  timeoutMs?: number;
  service?: string;
}

/** LAN mDNS scan for `_koryphaios-node._tcp.local`. Resolves to [] on failure. */
export function browseComputeNodes(options: BrowseMdnsOptions = {}): Promise<DiscoveredNode[]> {
  const timeoutMs = Math.min(6000, Math.max(300, options.timeoutMs ?? 1500));
  const service = options.service ?? COMPUTE_NODE_MDNS_SERVICE;
  return new Promise((resolve) => {
    let socket: ReturnType<typeof createSocket> | null = null;
    const packets: DnsPacket[] = [];
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      try {
        socket?.close();
      } catch {
        /* closed */
      }
      let instances: ReturnType<typeof parseServiceAnnouncements> = [];
      try {
        instances = parseServiceAnnouncements(packets, service);
      } catch {
        instances = [];
      }
      resolve(
        instances
          .filter((instance) => instance.port > 0)
          .map((instance) => ({
            name: instance.txt.name || instance.instanceLabel,
            host: instance.ipv4[0] ?? instance.txt.host ?? instance.hostName ?? '127.0.0.1',
            port: instance.port,
            node_id: instance.txt.node_id || instance.instanceLabel,
            ...(instance.txt.os ? { os: instance.txt.os } : {}),
          })),
      );
    };
    try {
      socket = createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', finish);
      socket.on('message', (message) => {
        try {
          packets.push(decodeDnsPacket(new Uint8Array(message)));
        } catch {
          /* ignore malformed packets */
        }
      });
      socket.bind(0, () => {
        try {
          const query = buildMdnsQuery(service);
          socket?.send(query, 0, query.length, MDNS_PORT, MDNS_MULTICAST_ADDRESS);
          socket?.send(query, 0, query.length, MDNS_PORT, MDNS_MULTICAST_ADDRESS);
        } catch {
          finish();
        }
      });
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
  });
}
