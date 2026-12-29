import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "./auth-middleware";

export interface McpConnection {
  client_id: string;
  client_name: string;
  authorized_at: string;
  last_used_at: string | null;
  expires_at: string | null;
}

export const listMcpConnections = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }): Promise<McpConnection[]> => {
    const { listMcpConnectionsForUser } = await import("./oauth.server");
    return listMcpConnectionsForUser(context.user.id);
  });

export const revokeMcpConnection = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ client_id: z.string().trim().min(1).max(200) }).parse(input),
  )
  .handler(async ({ data, context }): Promise<{ ok: boolean }> => {
    const { revokeMcpConnectionForUser } = await import("./oauth.server");
    return { ok: await revokeMcpConnectionForUser(context.user.id, data.client_id) };
  });
