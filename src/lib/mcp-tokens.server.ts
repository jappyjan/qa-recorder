import { createHash, randomBytes } from "node:crypto";
import { getSql, toText } from "./db.server";
import type { CreateMcpTokenResult, McpTokenSummary } from "./mcp-tokens.functions";

export const MCP_TOKEN_PREFIX = "snag_mcp_";
const TOKEN_BYTES = 32;
export const MAX_ACTIVE_MCP_TOKENS = 20;
export const MAX_MCP_TOKEN_NAME_LENGTH = 100;
const HINT_CHARS = 4;

type Raw = Record<string, unknown>;

const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : toText(value);

/** `snag_mcp_` + 32 random bytes as base64url (43 chars), unguessable and URL/header safe. */
export function generateMcpToken(): { token: string; hash: string; hint: string } {
  const token = `${MCP_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;
  return {
    token,
    hash: hashMcpToken(token),
    hint: `${MCP_TOKEN_PREFIX}${token.slice(MCP_TOKEN_PREFIX.length, MCP_TOKEN_PREFIX.length + HINT_CHARS)}…`,
  };
}

/** Tokens are stored only as their SHA-256 hex digest. */
export function hashMcpToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Extracts the token from `Authorization: Bearer <token>`; null when malformed/absent. */
export function parseBearerHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function mapToken(row: Raw): McpTokenSummary {
  const expiresAt = nullableText(row["expires_at"]);
  return {
    id: toText(row["id"]),
    name: toText(row["name"]),
    token_hint: toText(row["token_hint"]),
    created_at: toText(row["created_at"]),
    last_used_at: nullableText(row["last_used_at"]),
    expires_at: expiresAt,
    expired: expiresAt !== null && new Date(expiresAt).getTime() <= Date.now(),
  };
}

export async function listMcpTokensForUser(userId: string): Promise<McpTokenSummary[]> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT id, name, token_hint, created_at, last_used_at, expires_at
    FROM mcp_tokens
    WHERE user_id = ${userId} AND revoked_at IS NULL
    ORDER BY created_at DESC, id DESC
  `;
  return rows.map(mapToken);
}

export async function createMcpTokenForUser(
  userId: string,
  input: { name: string; expiresInDays: number | null },
): Promise<CreateMcpTokenResult> {
  const name = input.name.trim();
  if (name.length === 0 || name.length > MAX_MCP_TOKEN_NAME_LENGTH) {
    return { ok: false, problem: "name" };
  }
  const days = input.expiresInDays;
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
    throw Object.assign(new Error("Invalid expiry"), { statusCode: 400 });
  }
  const expiresAt = days === null ? null : new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const sql = await getSql();

  // Serialize creation per user so two concurrent requests cannot both exceed the cap.
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`mcp_tokens:${userId}`}))`;
    const counted = await tx<{ total: number }[]>`
      SELECT count(*)::int AS total FROM mcp_tokens
      WHERE user_id = ${userId}
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())
    `;
    if ((counted[0]?.total ?? 0) >= MAX_ACTIVE_MCP_TOKENS) {
      return { ok: false, problem: "limit" } as const;
    }
    // A hash collision is astronomically unlikely; skip the conflicting row and retry a few times.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const generated = generateMcpToken();
      const rows = await tx<Raw[]>`
        INSERT INTO mcp_tokens (user_id, name, token_hash, token_hint, expires_at)
        VALUES (${userId}, ${name}, ${generated.hash}, ${generated.hint}, ${expiresAt})
        ON CONFLICT (token_hash) DO NOTHING
        RETURNING id, name, token_hint, created_at, last_used_at, expires_at
      `;
      if (!rows[0]) continue;
      return {
        ok: true,
        token: generated.token,
        record: mapToken(rows[0]),
      } satisfies CreateMcpTokenResult;
    }
    throw new Error("Could not create the token");
  });
}

export async function revokeMcpTokenForUser(userId: string, id: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql<{ id: string }[]>`
    UPDATE mcp_tokens
    SET revoked_at = COALESCE(revoked_at, now())
    WHERE id = ${id}::uuid AND user_id = ${userId}
    RETURNING id
  `;
  return rows.length > 0;
}

/** Looks up a bearer token by hash, rejects revoked/expired tokens, and records last use. */
export async function authenticateMcpToken(
  token: string,
): Promise<{ userId: string; tokenId: string } | null> {
  if (!token || token.length > 500) return null;
  const sql = await getSql();
  const hash = hashMcpToken(token);
  const rows = await sql<{ id: string; user_id: string }[]>`
    UPDATE mcp_tokens
    SET last_used_at = now()
    WHERE token_hash = ${hash}
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > now())
    RETURNING id, user_id
  `;
  const row = rows[0];
  return row ? { userId: row.user_id, tokenId: row.id } : null;
}
