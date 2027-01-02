/** Bundled marks only. IDs are exact curated registry records, never raw
 * connector name or external SVG. The same lookup drives browse and activity. */
export interface McpBrandMark { src: string; monochrome?: boolean; }
const KNOWN_MCP_MARKS: Readonly<Record<string, McpBrandMark>> = Object.freeze({
  'io.github.github/github-mcp-server': { src: '/provider-icons/lobehub/github.svg', monochrome: true },
  'io.gitlab/gitlab-mcp-server': { src: '/provider-icons/gitlab-color.svg' },
  'io.github.modelcontextprotocol/server-brave-search': { src: '/provider-icons/brave-color.svg' },
  'com.notion/notion-mcp': { src: '/provider-icons/lobehub/notion.svg', monochrome: true },
});
export function knownMcpBrandMark(id: unknown): McpBrandMark | undefined {
  return typeof id === 'string' && Object.hasOwn(KNOWN_MCP_MARKS, id) ? KNOWN_MCP_MARKS[id] : undefined;
}


/** The registry result provides an identity, not authority to load any remote
 * image. Until its declared icon has a validated local cache, unknown entries
 * use the transport glyph instead of a potentially misleading publisher avatar. */
export function mcpRegistryIconUrl(result: {
  id?: string;
  websiteUrl: string | null;
  repositoryUrl: string | null;
}): string {
  return knownMcpBrandMark(result.id)?.src ?? '';
}
