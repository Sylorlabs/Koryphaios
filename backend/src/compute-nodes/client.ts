import {
  COMPUTE_NODE_PROTOCOL_VERSION,
  type CreateMachineRequest,
  type ComputeExecutionTarget,
  type MachineErrorBody,
  type MachineExecRequest,
  type MachineExecResult,
  type MachineRecord,
  type NodeCapacity,
  type NodeManifest,
  type NodePairResponse,
  type PairedNodeRecord,
  type TargetSidecar,
} from '@koryphaios/shared';

export class NodeClientError extends Error {
  readonly status: number;
  readonly body: MachineErrorBody | { ok: false; error: string; reason?: string };

  constructor(
    status: number,
    body: MachineErrorBody | { ok: false; error: string; reason?: string },
  ) {
    super(body.error);
    this.name = 'NodeClientError';
    this.status = status;
    this.body = body;
  }
}

function baseUrl(node: Pick<PairedNodeRecord, 'host' | 'port'>): string {
  const host = node.host.includes(':') && !node.host.startsWith('[') ? `[${node.host}]` : node.host;
  return `http://${host}:${node.port}`;
}

export interface NodeFetchOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

async function nodeRequest<T>(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  path: string,
  method: string,
  body: unknown,
  options: NodeFetchOptions = {},
): Promise<T> {
  const fetcher = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetcher(`${baseUrl(node)}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${node.bearer}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (error) {
    throw new NodeClientError(503, {
      ok: false,
      error: `Node ${node.host}:${node.port} is unreachable: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const payload = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    data?: T;
    error?: string;
    reason?: string;
  };
  if (!response.ok || payload.ok === false) {
    throw new NodeClientError(
      response.status || 500,
      payload as { ok: false; error: string; reason?: string },
    );
  }
  return payload.data as T;
}

export async function fetchNodeManifest(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  options: NodeFetchOptions = {},
): Promise<NodeManifest> {
  const manifest = await nodeRequest<NodeManifest>(node, '/node/manifest', 'GET', undefined, {
    ...options,
    timeoutMs: options.timeoutMs ?? 4000,
  });
  if (manifest?.protocol !== COMPUTE_NODE_PROTOCOL_VERSION) {
    throw new NodeClientError(409, {
      ok: false,
      error: `Node protocol mismatch: expected ${COMPUTE_NODE_PROTOCOL_VERSION}, got ${manifest?.protocol ?? 'none'}`,
    });
  }
  return manifest;
}

/** The discovery manifest is public. Health verifies the stored pairing bearer. */
export async function verifyNodeAccess(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  options: NodeFetchOptions = {},
): Promise<void> {
  try {
    await nodeRequest(node, '/node/health', 'GET', undefined, {
      ...options,
      timeoutMs: options.timeoutMs ?? 4000,
    });
  } catch (error) {
    // Older nodes may serve the manifest without implementing this endpoint.
    if (error instanceof NodeClientError && [404, 405, 501].includes(error.status)) return;
    throw error;
  }
}

export async function pairRemoteNode(
  input: { host: string; port: number; token: string; clientName?: string },
  options: NodeFetchOptions = {},
): Promise<NodePairResponse> {
  const fetcher = options.fetch ?? fetch;
  const host =
    input.host.includes(':') && !input.host.startsWith('[') ? `[${input.host}]` : input.host;
  let response: Response;
  try {
    response = await fetcher(`http://${host}:${input.port}/pair`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ token: input.token, client_name: input.clientName }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
  } catch (error) {
    throw new NodeClientError(503, {
      ok: false,
      error: `Could not reach node at ${input.host}:${input.port}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const payload = (await response.json().catch(() => ({}))) as {
    ok?: boolean;
    data?: NodePairResponse;
    error?: string;
  };
  if (!response.ok || payload.ok === false || !payload.data) {
    throw new NodeClientError(response.status || 500, {
      ok: false,
      error: payload.error ?? 'Pairing failed',
    });
  }
  return payload.data;
}

export function listRemoteMachines(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  options: NodeFetchOptions = {},
): Promise<{ machines: MachineRecord[]; capacity: NodeCapacity }> {
  return nodeRequest(node, '/machines', 'GET', undefined, options);
}

export function createRemoteMachine(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  request: Partial<CreateMachineRequest>,
  options: NodeFetchOptions = {},
): Promise<{ machine: MachineRecord; capacity: NodeCapacity }> {
  return nodeRequest(node, '/machines', 'POST', request, { timeoutMs: 60_000, ...options });
}

export function deleteRemoteMachine(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  machineId: string,
  options: NodeFetchOptions = {},
): Promise<{ machine: MachineRecord; capacity: NodeCapacity }> {
  return nodeRequest(node, `/machines/${encodeURIComponent(machineId)}`, 'DELETE', undefined, {
    timeoutMs: 20_000,
    ...options,
  });
}

export function execRemoteMachine(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  machineId: string,
  request: Partial<MachineExecRequest>,
  options: NodeFetchOptions = {},
): Promise<MachineExecResult> {
  return nodeRequest(node, `/machines/${encodeURIComponent(machineId)}/exec`, 'POST', request, {
    timeoutMs: 60_000,
    ...options,
  });
}

export function overrideRemoteTarget(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  targetId: string,
  patch: TargetSidecar,
  options: NodeFetchOptions = {},
): Promise<ComputeExecutionTarget> {
  return nodeRequest(
    node,
    `/node/targets/${encodeURIComponent(targetId)}/override`,
    'POST',
    patch,
    options,
  );
}

export function registerRemoteImage(
  node: Pick<PairedNodeRecord, 'host' | 'port' | 'bearer'>,
  input: { path: string } & TargetSidecar,
  options: NodeFetchOptions = {},
): Promise<ComputeExecutionTarget> {
  return nodeRequest(node, '/node/images/register', 'POST', input, options);
}
