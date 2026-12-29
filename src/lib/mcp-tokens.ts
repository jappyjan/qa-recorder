import { queryOptions } from "@tanstack/react-query";
import { listMcpTokens } from "./mcp-tokens.functions";

export type { McpTokenSummary } from "./mcp-tokens.functions";

export const mcpTokensQuery = queryOptions({
  queryKey: ["mcp-tokens"],
  queryFn: () => listMcpTokens(),
});
