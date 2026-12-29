import { queryOptions } from "@tanstack/react-query";
import { listMcpConnections } from "./mcp-oauth.functions";

export type { McpConnection } from "./mcp-oauth.functions";

export const mcpConnectionsQuery = queryOptions({
  queryKey: ["mcp-connections"],
  queryFn: () => listMcpConnections(),
});
