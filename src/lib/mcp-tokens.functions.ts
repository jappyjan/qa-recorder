import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "./auth-middleware";

export interface McpTokenSummary {
  id: string;
  name: string;
  token_hint: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  expired: boolean;
}

export type CreateMcpTokenResult =
  { ok: true; token: string; record: McpTokenSummary } | { ok: false; problem: "name" | "limit" };

export const listMcpTokens = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }): Promise<McpTokenSummary[]> => {
    const { listMcpTokensForUser } = await import("./mcp-tokens.server");
    return listMcpTokensForUser(context.user.id);
  });

export const createMcpToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        name: z.string(),
        expiresInDays: z.number().int().min(1).max(365).nullable(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<CreateMcpTokenResult> => {
    const { createMcpTokenForUser } = await import("./mcp-tokens.server");
    return createMcpTokenForUser(context.user.id, data);
  });

export const revokeMcpToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ id: z.uuid() }).parse(input))
  .handler(async ({ data, context }): Promise<{ ok: boolean }> => {
    const { revokeMcpTokenForUser } = await import("./mcp-tokens.server");
    return { ok: await revokeMcpTokenForUser(context.user.id, data.id) };
  });
