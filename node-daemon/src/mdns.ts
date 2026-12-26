import { createSocket, type Socket } from 'node:dgram';
import {
  buildMdnsAnnouncement,
  buildMdnsQuery,
  COMPUTE_NODE_MDNS_SERVICE,
  decodeDnsPacket,
  MDNS_MULTICAST_ADDRESS,
  MDNS_PORT,
  mdnsInstanceLabel,
  parseServiceAnnouncements,
  type DiscoveredNode,
} from '@koryphaios/shared';
import { lanIpv4Address, hostOS } from './platform';

function hostNameLabel(): string {
  const name = (process.env.KORY_NODE_HOST_NAME ?? 'kory-node').replace(/[^a-zA-Z0-9-]+/g, '-');
  return `${name || 'kory-node'}.local`;
}

export interface MdnsAdvertiser {
  close(): void;
  announce(): void;
}

/**
 * Advertise `_koryphaios-node._tcp.local` over mDNS. Failures are swallowed:
 * discovery is a convenience, never a hard dependency of the node server.
 */
export function startMdnsAdvertiser(input: {
  instanceLabel: string;
  port: number;
  nodeId: string;
  nodeName: string;
  hostOsName: string;
  hostName?: string;
  ipv4?: string;
}): MdnsAdvertiser {
  let socket: Socket | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const hostName = input.hostName ?? hostNameLabel();
  const ipv4 = input.ipv4 ?? lanIpv4Address();
  const txt = [
    `node_id=${input.nodeId}`,
    `name=${input.nodeName.replace(/[=,]/g, ' ').slice(0, 60)}`,
    `os=${input.hostOsName.replace(/[=,]/g, ' ').slice(0, 60)}`,
    `proto=1`,
  ];
  const packet = buildMdnsAnnouncement({
    instanceLabel: mdnsInstanceLabel(input.instanceLabel),
    service: COMPUTE_NODE_MDNS_SERVICE,
    hostName,
    port: input.port,
    txt,
    ipv4,
  });

  const announce = (): void => {
    if (!socket) return;
    try {
      socket.send(packet, 0, packet.length, MDNS_PORT, MDNS_MULTICAST_ADDRESS);
    } catch {
      /* network may be unavailable */
    }
  };

  try {
    socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', () => undefined);
    socket.bind(MDNS_PORT, () => {
      try {
        socket?.addMembership(MDNS_MULTICAST_ADDRESS);
      } catch {
        /* multicast unsupported on this interface */
      }
      announce();
      timer = setInterval(announce, 30_000);
      timer.unref?.();
    });
    socket.on('message', (message) => {
      try {
        const decoded = decodeDnsPacket(new Uint8Array(message));
        if (
          decoded.questions.some(
            (q) => q.name.replace(/\.$/, '').toLowerCase() === COMPUTE_NODE_MDNS_SERVICE,
          )
        ) {
          announce();
        }
      } catch {
        /* ignore foreign packets */
      }
    });
  } catch {
    socket = null;
  }

  return {
    announce,
    close() {
      if (timer) clearInterval(timer);
      timer = null;
      try {
        socket?.close();
      } catch {
        /* already closed */
      }
      socket = null;
    },
  };
}

export function hostOsLabel(): string {
  const os = hostOS();
  return os === 'darwin'
    ? 'macOS'
    : os === 'win32'
      ? 'Windows'
      : os === 'linux'
        ? 'Linux'
        : 'Unknown';
}

export interface MdnsBrowseOptions {
  timeoutMs?: number;
  service?: string;
  port?: number;
}

/** Ask the LAN for compute nodes and collect announcements for `timeoutMs`. */
export function browseMdns(options: MdnsBrowseOptions = {}): Promise<DiscoveredNode[]> {
  const timeoutMs = Math.min(5000, Math.max(500, options.timeoutMs ?? 1500));
  const service = options.service ?? COMPUTE_NODE_MDNS_SERVICE;
  const port = options.port ?? 0;
  return new Promise((resolve) => {
    const packets: ReturnType<typeof decodeDnsPacket>[] = [];
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      const instances = parseServiceAnnouncements(packets, service);
      const nodes: DiscoveredNode[] = instances
        .filter((instance) => instance.port > 0 || port > 0)
        .map((instance) => {
          const host = instance.ipv4[0] ?? instance.txt.host ?? instance.hostName ?? '127.0.0.1';
          return {
            name: instance.txt.name || instance.instanceLabel,
            host,
            port: instance.port || port,
            node_id: instance.txt.node_id || instance.instanceLabel,
            ...(instance.txt.os ? { os: instance.txt.os } : {}),
          };
        });
      resolve(nodes);
    };
    socket.on('error', finish);
    socket.on('message', (message) => {
      try {
        packets.push(decodeDnsPacket(new Uint8Array(message)));
      } catch {
        /* ignore */
      }
    });
    const deadline = setTimeout(finish, timeoutMs);
    deadline.unref?.();
    socket.bind(0, () => {
      try {
        const query = buildMdnsQuery(service);
        socket.send(query, 0, query.length, MDNS_PORT, MDNS_MULTICAST_ADDRESS);
        socket.send(query, 0, query.length, MDNS_PORT, MDNS_MULTICAST_ADDRESS);
      } catch {
        finish();
      }
    });
  });
}
