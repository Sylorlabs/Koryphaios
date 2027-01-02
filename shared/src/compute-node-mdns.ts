/**
 * Minimal DNS wire codec for Koryphaios compute-node mDNS discovery.
 *
 * Pure Uint8Array logic so the daemon, backend and tests share one encoder and
 * decoder. The transport (node:dgram multicast) lives in the daemon/server.
 */

export const MDNS_MULTICAST_ADDRESS = '224.0.0.251';
export const MDNS_PORT = 5353;

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;
const CLASS_IN = 1;
const CLASS_CACHE_FLUSH = 0x8001;

export interface DnsQuestion {
  name: string;
  type: number;
  cls?: number;
}

export interface DnsRecord {
  name: string;
  type: number;
  ttl: number;
  /** PTR: domain name; SRV: { priority, weight, port, target }; TXT: string[]; A: IPv4 string */
  data: string | string[] | { priority: number; weight: number; port: number; target: string };
  cls?: number;
}

export interface DnsPacket {
  id: number;
  flags: number;
  questions: DnsQuestion[];
  answers: DnsRecord[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, false);
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, false);
}

export function encodeDnsName(name: string): Uint8Array {
  const labels = name
    .replace(/\.$/, '')
    .split('.')
    .filter((label) => label.length > 0);
  const chunks: Uint8Array[] = [];
  for (const label of labels) {
    const bytes = encoder.encode(label);
    if (bytes.length > 63) throw new Error('DNS label too long');
    chunks.push(Uint8Array.of(bytes.length), bytes);
  }
  chunks.push(Uint8Array.of(0));
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function decodeDnsName(
  buffer: Uint8Array,
  start: number,
): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = start;
  let nextOffset = start;
  let jumped = false;
  let guard = 0;
  while (offset < buffer.length && guard < 128) {
    guard += 1;
    const length = buffer[offset]!;
    if (length === 0) {
      offset += 1;
      if (!jumped) nextOffset = offset;
      break;
    }
    if ((length & 0xc0) === 0xc0) {
      const pointer = ((length & 0x3f) << 8) | (buffer[offset + 1] ?? 0);
      if (!jumped) nextOffset = offset + 2;
      jumped = true;
      if (pointer >= offset) break;
      offset = pointer;
      continue;
    }
    offset += 1;
    labels.push(decoder.decode(buffer.subarray(offset, offset + length)));
    offset += length;
    if (!jumped) nextOffset = offset;
  }
  return { name: labels.join('.'), nextOffset };
}

function recordRdata(record: DnsRecord): Uint8Array {
  if (record.type === TYPE_PTR) {
    return encodeDnsName(typeof record.data === 'string' ? record.data : '');
  }
  if (record.type === TYPE_SRV) {
    const data = record.data as { priority: number; weight: number; port: number; target: string };
    const target = encodeDnsName(data.target);
    const out = new Uint8Array(6 + target.length);
    const view = new DataView(out.buffer);
    writeU16(view, 0, data.priority);
    writeU16(view, 2, data.weight);
    writeU16(view, 4, data.port);
    out.set(target, 6);
    return out;
  }
  if (record.type === TYPE_TXT) {
    const values = Array.isArray(record.data) ? record.data : [record.data as string];
    const chunks: Uint8Array[] = [];
    for (const value of values) {
      const bytes = encoder.encode(String(value).slice(0, 255));
      chunks.push(Uint8Array.of(bytes.length), bytes);
    }
    return concat(chunks);
  }
  if (record.type === TYPE_A) {
    const parts = String(record.data).split('.').map(Number);
    return Uint8Array.of(parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0);
  }
  return new Uint8Array(0);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function encodeDnsPacket(packet: DnsPacket): Uint8Array {
  const chunks: Uint8Array[] = [];
  const header = new Uint8Array(12);
  const headerView = new DataView(header.buffer);
  writeU16(headerView, 0, packet.id);
  writeU16(headerView, 2, packet.flags);
  writeU16(headerView, 4, packet.questions.length);
  writeU16(headerView, 6, packet.answers.length);
  writeU16(headerView, 8, 0);
  writeU16(headerView, 10, 0);
  chunks.push(header);
  for (const question of packet.questions) {
    chunks.push(encodeDnsName(question.name));
    const tail = new Uint8Array(4);
    const view = new DataView(tail.buffer);
    writeU16(view, 0, question.type);
    writeU16(view, 2, question.cls ?? CLASS_IN);
    chunks.push(tail);
  }
  for (const answer of packet.answers) {
    chunks.push(encodeDnsName(answer.name));
    const rdata = recordRdata(answer);
    const tail = new Uint8Array(10);
    const view = new DataView(tail.buffer);
    writeU16(view, 0, answer.type);
    writeU16(view, 2, answer.cls ?? CLASS_IN);
    writeU32(view, 4, answer.ttl);
    writeU16(view, 8, rdata.length);
    chunks.push(tail, rdata);
  }
  return concat(chunks);
}

export function decodeDnsPacket(buffer: Uint8Array): DnsPacket {
  if (buffer.length < 12) throw new Error('DNS packet too short');
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const id = view.getUint16(0);
  const flags = view.getUint16(2);
  const qdcount = view.getUint16(4);
  const ancount = view.getUint16(6);
  let offset = 12;
  const questions: DnsQuestion[] = [];
  for (let i = 0; i < qdcount && offset < buffer.length; i += 1) {
    const { name, nextOffset } = decodeDnsName(buffer, offset);
    offset = nextOffset;
    if (offset + 4 > buffer.length) break;
    const type = view.getUint16(offset);
    const cls = view.getUint16(offset + 2);
    offset += 4;
    questions.push({ name, type, cls });
  }
  const answers: DnsRecord[] = [];
  for (let i = 0; i < ancount && offset < buffer.length; i += 1) {
    const decodedName = decodeDnsName(buffer, offset);
    offset = decodedName.nextOffset;
    if (offset + 10 > buffer.length) break;
    const type = view.getUint16(offset);
    const cls = view.getUint16(offset + 2);
    const ttl = view.getUint32(offset + 4);
    const rdlength = view.getUint16(offset + 8);
    offset += 10;
    if (offset + rdlength > buffer.length) break;
    const rdataStart = offset;
    let data: DnsRecord['data'] = '';
    if (type === TYPE_PTR) {
      data = decodeDnsName(buffer, rdataStart).name;
    } else if (type === TYPE_SRV) {
      const priority = view.getUint16(rdataStart);
      const weight = view.getUint16(rdataStart + 2);
      const port = view.getUint16(rdataStart + 4);
      const target = decodeDnsName(buffer, rdataStart + 6).name;
      data = { priority, weight, port, target };
    } else if (type === TYPE_TXT) {
      const values: string[] = [];
      let cursor = rdataStart;
      while (cursor < rdataStart + rdlength) {
        const length = buffer[cursor]!;
        cursor += 1;
        values.push(decoder.decode(buffer.subarray(cursor, cursor + length)));
        cursor += length;
      }
      data = values;
    } else if (type === TYPE_A && rdlength === 4) {
      data = `${buffer[rdataStart]}.${buffer[rdataStart + 1]}.${buffer[rdataStart + 2]}.${buffer[rdataStart + 3]}`;
    }
    offset = rdataStart + rdlength;
    answers.push({ name: decodedName.name, type, ttl, cls, data });
  }
  return { id, flags, questions, answers };
}

export function buildMdnsQuery(service: string): Uint8Array {
  return encodeDnsPacket({
    id: 0,
    flags: 0,
    questions: [{ name: service, type: TYPE_PTR, cls: CLASS_IN }],
    answers: [],
  });
}

export function buildMdnsAnnouncement(input: {
  instanceLabel: string;
  service: string;
  hostName: string;
  port: number;
  txt: string[];
  ipv4?: string;
}): Uint8Array {
  const instance = `${input.instanceLabel}.${input.service}`;
  const answers: DnsRecord[] = [
    { name: input.service, type: TYPE_PTR, ttl: 120, data: instance },
    {
      name: instance,
      type: TYPE_SRV,
      ttl: 120,
      cls: CLASS_CACHE_FLUSH,
      data: { priority: 0, weight: 0, port: input.port, target: input.hostName },
    },
    { name: instance, type: TYPE_TXT, ttl: 120, cls: CLASS_CACHE_FLUSH, data: input.txt },
    {
      name: input.hostName,
      type: TYPE_A,
      ttl: 120,
      cls: CLASS_CACHE_FLUSH,
      data: input.ipv4 ?? '127.0.0.1',
    },
  ];
  return encodeDnsPacket({ id: 0, flags: 0x8400, questions: [], answers });
}

export interface ParsedServiceInstance {
  instanceLabel: string;
  service: string;
  hostName: string;
  port: number;
  txt: Record<string, string>;
  ipv4: string[];
}

export function parseServiceAnnouncements(
  packets: DnsPacket[],
  service: string,
): ParsedServiceInstance[] {
  const normalizedService = service.replace(/\.$/, '').toLowerCase();
  const instances = new Map<string, ParsedServiceInstance>();
  for (const packet of packets) {
    for (const record of packet.answers) {
      if (record.type === TYPE_PTR && typeof record.data === 'string') {
        const name = record.data.replace(/\.$/, '');
        if (!name.toLowerCase().endsWith(`.${normalizedService}`)) continue;
        if (!instances.has(name)) {
          instances.set(name, {
            instanceLabel: name.slice(0, -(normalizedService.length + 1)),
            service: normalizedService,
            hostName: '',
            port: 0,
            txt: {},
            ipv4: [],
          });
        }
      }
    }
    for (const record of packet.answers) {
      const name = record.name.replace(/\.$/, '');
      const entry = instances.get(name);
      if (entry) {
        if (
          record.type === TYPE_SRV &&
          record.data &&
          typeof record.data === 'object' &&
          !Array.isArray(record.data)
        ) {
          entry.hostName = record.data.target.replace(/\.$/, '');
          entry.port = record.data.port;
        } else if (record.type === TYPE_TXT && Array.isArray(record.data)) {
          for (const pair of record.data) {
            const eq = pair.indexOf('=');
            if (eq > 0) entry.txt[pair.slice(0, eq)] = pair.slice(eq + 1);
          }
        }
      }
      if (record.type === TYPE_A && typeof record.data === 'string') {
        for (const candidate of instances.values()) {
          if (candidate.hostName && candidate.hostName.toLowerCase() === name.toLowerCase()) {
            candidate.ipv4.push(record.data);
          }
        }
      }
    }
  }
  return [...instances.values()];
}

/** Safe DNS label from an arbitrary node name. */
export function mdnsInstanceLabel(name: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'koryphaios-node';
}
