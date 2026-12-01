// Shared timing contract between the MCP bridge server and the host-side
// relay that fronts it. These live in a leaf module so the orchestration side
// (freebuff-bridge-runtime) never has to import the bridge server
// implementation — which pulls in the entire MCP SDK module graph — merely to
// agree on deadlines.

// Catalog startup should fail promptly; tools may wait for explicit human
// approval. Neither deadline is unlimited and neither bypasses backend policy.
export const BRIDGE_CATALOG_TIMEOUT_MS = 30_000;
export const BRIDGE_EXECUTE_TIMEOUT_MS = 5 * 60_000;
