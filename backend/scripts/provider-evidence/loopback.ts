// Bun test preload. Synthetic provider suites may replace fetch with their
// own doubles. Their original fetch cannot reach a remote network endpoint.
const local = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const target = new URL(input instanceof Request ? input.url : String(input));
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname))
    throw new Error('External HTTP is disabled in the evidence runner');
  return local(input, { ...init, redirect: 'error' });
}) as typeof fetch;
export {};
