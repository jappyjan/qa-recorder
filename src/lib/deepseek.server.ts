import type { DeepSeekModel } from "./ai-rules";

/** DeepSeek's own OpenAI-compatible API. Override for a self-hosted proxy or gateway. */
const DEFAULT_BASE_URL = "https://api.deepseek.com";
/** DeepSeek now and then answers with a passing server error. */
const RETRY_AFTER_MS = [800, 2500];

/** Optional per-model overrides, e.g. to use deepseek-chat instead of deepseek-flash. */
const MODEL_ENV: Record<DeepSeekModel, string> = {
  "deepseek-flash": "DEEPSEEK_MODEL_FLASH",
  "deepseek-v4-pro": "DEEPSEEK_MODEL_PRO",
};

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

/** Server-only DeepSeek key. `UDC_DEEPSEEK_API_KEY` is read as a migration fallback. */
function apiKey(): string | undefined {
  const key =
    process.env["DEEPSEEK_API_KEY"]?.trim() || process.env["UDC_DEEPSEEK_API_KEY"]?.trim();
  return key || undefined;
}

/** Base URL without a trailing slash or `/v1`, since the API paths already name their version. */
export function baseUrl(): string {
  const raw = (process.env["DEEPSEEK_BASE_URL"]?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");
  return raw.replace(/\/v1$/, "");
}

/** The DeepSeek model name sent to the API for one of the app's logical models. */
export function apiModel(model: DeepSeekModel): string {
  return process.env[MODEL_ENV[model]]?.trim() || model;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const key = apiKey();
  if (!key) {
    throw new DeepSeekError("key", "DEEPSEEK_API_KEY is not set");
  }
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${key}`);
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${baseUrl()}${path}`, { ...init, headers });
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
      model: apiModel(model),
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
