#!/usr/bin/env node
// Stdio <-> Streamable HTTP bridge for local MCP clients (Claude Desktop, OpenCode, ...).
// Reads newline-delimited JSON-RPC on stdin, POSTs each message to SNAG_MCP_URL with
// Authorization: Bearer <SNAG_MCP_TOKEN>, and writes JSON responses as JSON lines to stdout.
// Never prints the token or request headers.

import readline from "node:readline";

const endpoint = process.env.SNAG_MCP_URL?.trim() || "http://localhost:3000/mcp";
const token = process.env.SNAG_MCP_TOKEN?.trim() || "";

function writeMessage(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorFor(id, code, message) {
  const safeId = typeof id === "string" || typeof id === "number" ? id : null;
  return { jsonrpc: "2.0", id: safeId, error: { code, message } };
}

function extractSseMessages(text) {
  const messages = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const dataLines = [];
    for (const line of event.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload) continue;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON keep-alive or malformed frames.
    }
  }
  return messages;
}

async function forward(line) {
  let id = null;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) id = parsed.id ?? null;
  } catch {
    writeMessage(errorFor(null, -32700, "Parse error"));
    return;
  }

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: line,
    });
  } catch {
    writeMessage(errorFor(id, -32000, "Could not reach the Snag MCP server"));
    return;
  }

  if (response.status === 202 || response.status === 204) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }

  let text;
  try {
    text = await response.text();
  } catch {
    writeMessage(errorFor(id, -32000, "Could not read the Snag MCP response"));
    return;
  }

  if (!response.ok) {
    writeMessage(errorFor(id, -32000, `Snag MCP request failed with HTTP ${response.status}`));
    return;
  }
  if (!text.trim()) return;

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    for (const message of extractSseMessages(text)) writeMessage(message);
    return;
  }
  try {
    const message = JSON.parse(text);
    if (Array.isArray(message)) {
      for (const item of message) writeMessage(item);
    } else {
      writeMessage(message);
    }
  } catch {
    writeMessage(errorFor(id, -32603, "Snag MCP returned an invalid JSON response"));
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

input.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(() => forward(trimmed)).catch(() => undefined);
});

input.on("close", () => {
  // Let queued requests finish and flush stdout; the process exits naturally.
  void chain.finally(() => {
    process.exitCode = 0;
  });
});
