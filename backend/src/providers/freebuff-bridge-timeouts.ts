// Shared timing contract between the MCP bridge server and the host-side
// relay that fronts it. These live in a leaf module so the orchestration side
// (freebuff-bridge-runtime) never has to import the bridge server
// implementation — which pulls in the entire MCP SDK module graph — merely to
// agree on deadlines.

// Catalog startup should fail promptly. Any tool may wait for a human: a
// question, or an approval. The execute deadline therefore matches the longest a
// task may run; hung agents are ended sooner by their provider's turn timeout,
// which stops only while a question is open. Neither deadline is unlimited and
// neither bypasses backend policy.
export const BRIDGE_CATALOG_TIMEOUT_MS = 30_000;
export const BRIDGE_EXECUTE_TIMEOUT_MS = 45 * 60_000;
