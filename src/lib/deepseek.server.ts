import type { DeepSeekModel } from "./ai-rules";

const BASE_URL = "https://connector-gateway.lovable.dev/udc_deepseek";
/** DeepSeek now and then answers with a passing server error. */
const RETRY_AFTER_MS = [800, 2500];

export type AiProblem = "key" | "balance" | "busy" | "failed";

export class DeepSeekError extends Error {
  constructor(
    readonly problem: AiProblem,
    message: string,
  ) {
    super(message);
  }
}

function problemFor(status: number): AiProblem {
  if (status === 401 || status === 403) return "key";
  if (status === 402) return "balance";
  if (status === 429 || status >= 500) return "busy";
  return "failed";
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const lovableKey = process.env["LOVABLE_API_KEY"];
  const connectionKey = process.env["UDC_DEEPSEEK_API_KEY"];
  if (!lovableKey || !connectionKey) {
    throw new DeepSeekError("key", "The DeepSeek connection is missing");
  }
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${lovableKey}`);
  headers.set("X-Connection-Api-Key", connectionKey);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${BASE_URL}${path}`, { ...init, headers });
    if (response.ok) return response;
    const body = await response.text();
    console.error(`DeepSeek ${path} failed [${response.status}]: ${body.slice(0, 1000)}`);
    const problem = problemFor(response.status);
    const wait = RETRY_AFTER_MS[attempt];
    if (problem !== "busy" || wait === undefined) {
      throw new DeepSeekError(problem, `DeepSeek returned ${response.status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

export type ContentPart =
  { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface JsonReply {
  value: unknown;
  tokens: { cached: number; input: number; output: number };
}

interface ChatResponse {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: {
    prompt_cache_hit_tokens?: number;
    prompt_cache_miss_tokens?: number;
    completion_tokens?: number;
  };
}

export async function askForJson(
  model: DeepSeekModel,
  system: string,
  content: ContentPart[] | string,
): Promise<JsonReply> {
  const response = await request("/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content },
      ],
    }),
  });
  const body = (await response.json()) as ChatResponse;
  const tokens = {
    cached: body.usage?.prompt_cache_hit_tokens ?? 0,
    input: body.usage?.prompt_cache_miss_tokens ?? 0,
    output: body.usage?.completion_tokens ?? 0,
  };
  let value: unknown = null;
  try {
    value = JSON.parse(body.choices?.[0]?.message?.content ?? "");
  } catch {
    console.error("DeepSeek did not return valid JSON", body.choices?.[0]?.finish_reason);
  }
  return { value, tokens };
}

export async function transcribe(audio: Blob): Promise<{ text: string; durationMs: number }> {
  const form = new FormData();
  form.append("file", audio, "speech.wav");
  const response = await request("/v1/tools/asr", { method: "POST", body: form });
  const body = (await response.json()) as { text?: string; duration_ms?: number };
  return { text: (body.text ?? "").trim(), durationMs: body.duration_ms ?? 0 };
}

export async function speak(text: string): Promise<ArrayBuffer> {
  const response = await request("/v1/tools/tts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, format: "wav" }),
  });
  return response.arrayBuffer();
}

export async function balance(): Promise<{ available: boolean; amount: string }> {
  const response = await request("/user/balance");
  const body = (await response.json()) as {
    is_available?: boolean;
    balance_infos?: { currency?: string; total_balance?: string }[];
  };
  const info = body.balance_infos?.[0];
  return {
    available: body.is_available === true,
    amount: info ? `${info.total_balance ?? "0"} ${info.currency ?? ""}`.trim() : "",
  };
}
