/**
 * The usage error `shrk mcp serve --http` and `bun run mcp --http` print. The
 * MCP server speaks stdio only; the HTTP transport was removed and nothing
 * opens a port.
 */
export const MCP_HTTP_REMOVED_MESSAGE =
  'The MCP HTTP transport was removed; stdio is the supported transport. Run `shrk mcp serve` and let your MCP client start it over stdio.';
