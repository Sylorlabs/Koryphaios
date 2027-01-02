/**
 * The address a CLI child (MCP bridge or permission hook) calls Koryphaios on.
 *
 * Every spawner must use this. The packaged app sets only KORYPHAIOS_PORT, so a
 * caller that forwards `KORY_BACKEND_URL` alone sends nothing, the child falls
 * back to port 3001, and a permission hook then denies every tool call.
 */
export function koryBackendUrl(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.KORY_BACKEND_URL?.trim();
  if (explicit) return explicit;
  const host = env.KORYPHAIOS_HOST?.trim() || '127.0.0.1';
  const port = env.KORYPHAIOS_PORT?.trim() || '3001';
  // A wildcard bind address is not something a client can connect to.
  return `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
}
