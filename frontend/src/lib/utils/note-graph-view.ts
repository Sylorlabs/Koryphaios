import type { GraphEdge, GraphNode } from '@koryphaios/shared';

export const GRAPH_AUTO_FOCUS_THRESHOLD = 400;
export const GRAPH_STATIC_LAYOUT_THRESHOLD = 800;

/** Manual node sizes are user intent, not data: the only bounds are keeping
 * the node visible (minimum) and the canvas sane (maximum). There is no
 * small fixed cap, so a node can be made as large as the user wants. */
export const GRAPH_NODE_MIN_RADIUS = 3;
export const GRAPH_NODE_MAX_MANUAL_RADIUS = 512;
export const GRAPH_NODE_AUTO_MAX_RADIUS = 22;

export function clampGraphNodeRadius(radius: number): number {
  if (!Number.isFinite(radius)) return GRAPH_NODE_MIN_RADIUS;
  return Math.min(GRAPH_NODE_MAX_MANUAL_RADIUS, Math.max(GRAPH_NODE_MIN_RADIUS, radius));
}

/** Radius for a graph node. A manual override always wins over the
 * link-count sizing and is not limited by the automatic cap. */
export function resolveGraphNodeRadius(
  linkCount: number,
  includeInContext: boolean,
  hasIcon: boolean,
  manualRadius?: number,
): number {
  if (manualRadius !== undefined) return clampGraphNodeRadius(manualRadius);
  const base = 4 + Math.sqrt(linkCount + 1) * 2.2;
  const auto = Math.min(base + (includeInContext ? 2 : 0), GRAPH_NODE_AUTO_MAX_RADIUS);
  return hasIcon ? Math.max(14, auto) : auto;
}

/** New radius while edge-dragging: grow or shrink by pointer travel. */
export function graphNodeResizeRadius(
  startRadius: number,
  startPointerDistance: number,
  pointerDistance: number,
): number {
  return clampGraphNodeRadius(startRadius + (pointerDistance - startPointerDistance));
}

export function parseGraphNodeSizes(value: string | null | undefined): Map<string, number> {
  const sizes = new Map<string, number>();
  if (!value) return sizes;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return sizes;
    for (const [id, radius] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof radius === 'number' && Number.isFinite(radius) && radius > 0) {
        sizes.set(id, clampGraphNodeRadius(radius));
      }
    }
  } catch {
    return new Map();
  }
  return sizes;
}

export function serializeGraphNodeSizes(sizes: ReadonlyMap<string, number>): string {
  return JSON.stringify(Object.fromEntries(sizes));
}

export function stableGraphHash(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

export function graphNeighborIds(nodeId: string | null, edges: GraphEdge[]): Set<string> {
  if (!nodeId) return new Set();
  const neighbors = new Set<string>([nodeId]);
  for (const edge of edges) {
    if (edge.from === nodeId) neighbors.add(edge.to);
    if (edge.to === nodeId) neighbors.add(edge.from);
  }
  return neighbors;
}

/** Hover is informational; only an intentional selection may isolate the graph. */
export function shouldDimGraphNode(
  nodeId: string,
  selectedNodeId: string | null,
  hoveredNodeId: string | null,
  selectedNeighbors: ReadonlySet<string>,
  searchActive: boolean,
  matchesSearch: boolean,
): boolean {
  if (!selectedNodeId) return searchActive && !matchesSearch;
  if (searchActive) {
    return !matchesSearch && !selectedNeighbors.has(nodeId) && nodeId !== hoveredNodeId;
  }
  return !selectedNeighbors.has(nodeId) && nodeId !== hoveredNodeId;
}

export function selectGraphView(
  nodes: GraphNode[],
  edges: GraphEdge[],
  options: { showAllNodes: boolean; localGraph: boolean; selectedNodeId: string | null },
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  if (options.localGraph && options.selectedNodeId) {
    const keep = graphNeighborIds(options.selectedNodeId, edges);
    const filteredNodes = nodes.filter((node) => keep.has(node.id));
    const ids = new Set(filteredNodes.map((node) => node.id));
    const filteredEdges = edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
    return { nodes: filteredNodes, edges: filteredEdges };
  }

  if (!options.showAllNodes && nodes.length > GRAPH_AUTO_FOCUS_THRESHOLD && edges.length > 0) {
    const connected = new Set<string>();
    for (const edge of edges) {
      connected.add(edge.from);
      connected.add(edge.to);
    }
    const filteredNodes = nodes.filter(
      (node) => connected.has(node.id) || node.includeInContext,
    );
    return { nodes: filteredNodes, edges };
  }

  return { nodes, edges };
}
