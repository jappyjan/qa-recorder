import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeepSeekError,
  apiModel,
  askForJson,
  balance,
  baseUrl,
  speak,
  transcribe,
} from "@/lib/deepseek.server";

const ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "UDC_DEEPSEEK_API_KEY",
  "DEEPSEEK_BASE_URL",
  "DEEPSEEK_MODEL_FLASH",
  "DEEPSEEK_MODEL_PRO",
] as const;

let saved: Record<string, string | undefined> = {};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const chatReply = (content: string) =>
  json({
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage: { prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 20, completion_tokens: 5 },
  });

function requestAt(fetchMock: ReturnType<typeof vi.fn>, index = 0) {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return { url, init, headers: new Headers(init.headers) };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DeepSeek direct API", () => {
  it("calls api.deepseek.com with the server key and the existing request shape", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    const fetchMock = vi.fn().mockResolvedValue(chatReply('{"findings":[],"answers":[]}'));
    vi.stubGlobal("fetch", fetchMock);

    const reply = await askForJson("deepseek-flash", "system prompt", [
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
    ]);

    expect(reply).toEqual({
      value: { findings: [], answers: [] },
      tokens: { cached: 10, input: 20, output: 5 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init, headers } = requestAt(fetchMock);
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect(headers.get("Authorization")).toBe("Bearer ds-test-key");
    expect(headers.get("X-Connection-Api-Key")).toBeNull();
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "deepseek-flash",
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "system prompt" },
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
          ],
        },
      ],
    });
  });

  it("honours the base URL and model overrides", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    process.env["DEEPSEEK_BASE_URL"] = "https://deepseek.internal/proxy/v1/";
    process.env["DEEPSEEK_MODEL_FLASH"] = "deepseek-chat";
    process.env["DEEPSEEK_MODEL_PRO"] = "deepseek-reasoner";
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(chatReply('{"same_as":null}')));
    vi.stubGlobal("fetch", fetchMock);

    expect(baseUrl()).toBe("https://deepseek.internal/proxy");
    expect(apiModel("deepseek-flash")).toBe("deepseek-chat");
    expect(apiModel("deepseek-v4-pro")).toBe("deepseek-reasoner");

    await askForJson("deepseek-v4-pro", "system", "text");
    const { url, init } = requestAt(fetchMock);
    expect(url).toBe("https://deepseek.internal/proxy/chat/completions");
    expect(JSON.parse(String(init.body)).model).toBe("deepseek-reasoner");
  });

  it("uses the stock model names and base URL when nothing is overridden", () => {
    expect(baseUrl()).toBe("https://api.deepseek.com");
    expect(apiModel("deepseek-flash")).toBe("deepseek-flash");
    expect(apiModel("deepseek-v4-pro")).toBe("deepseek-v4-pro");
  });

  it("keeps the ASR, TTS and balance paths on the configured base URL", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    process.env["DEEPSEEK_BASE_URL"] = "https://deepseek.internal/v1";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ text: " hello there ", duration_ms: 1234 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
      .mockResolvedValueOnce(
        json({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "12.34" }],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const audio = new Blob([new Uint8Array([0, 1])], { type: "audio/wav" });
    await expect(transcribe(audio)).resolves.toEqual({ text: "hello there", durationMs: 1234 });
    const asr = requestAt(fetchMock, 0);
    expect(asr.url).toBe("https://deepseek.internal/v1/tools/asr");
    expect(asr.init.method).toBe("POST");
    expect(asr.init.body).toBeInstanceOf(FormData);
    expect((asr.init.body as FormData).get("file")).toBeTruthy();

    const spoken = await speak("Is this a defect?");
    expect(new Uint8Array(spoken)).toEqual(new Uint8Array([1, 2, 3]));
    const tts = requestAt(fetchMock, 1);
    expect(tts.url).toBe("https://deepseek.internal/v1/tools/tts");
    expect(JSON.parse(String(tts.init.body))).toEqual({
      text: "Is this a defect?",
      format: "wav",
    });

    await expect(balance()).resolves.toEqual({ available: true, amount: "12.34 USD" });
    const bal = requestAt(fetchMock, 2);
    expect(bal.url).toBe("https://deepseek.internal/user/balance");
  });
});

describe("DeepSeek problems", () => {
  it("reports a missing key without calling the network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const failure = await askForJson("deepseek-flash", "s", "u").catch((error) => error);
    expect(failure).toBeInstanceOf(DeepSeekError);
    expect(failure.problem).toBe("key");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts the old UDC_DEEPSEEK_API_KEY as a fallback, preferring DEEPSEEK_API_KEY", async () => {
    process.env["UDC_DEEPSEEK_API_KEY"] = "old-key";
    let fetchMock = vi.fn().mockResolvedValue(chatReply("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await askForJson("deepseek-flash", "s", "u");
    expect(requestAt(fetchMock).headers.get("Authorization")).toBe("Bearer old-key");

    process.env["DEEPSEEK_API_KEY"] = "new-key";
    fetchMock = vi.fn().mockResolvedValue(chatReply("{}"));
    vi.stubGlobal("fetch", fetchMock);
    await askForJson("deepseek-flash", "s", "u");
    expect(requestAt(fetchMock).headers.get("Authorization")).toBe("Bearer new-key");
  });

  it("maps status codes to the same problems as before", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [status, problem] of [
      [401, "key"],
      [403, "key"],
      [402, "balance"],
      [400, "failed"],
    ] as const) {
      const fetchMock = vi.fn().mockResolvedValue(new Response("no", { status }));
      vi.stubGlobal("fetch", fetchMock);
      const failure = await askForJson("deepseek-flash", "s", "u").catch((error) => error);
      expect(failure).toBeInstanceOf(DeepSeekError);
      expect(failure.problem).toBe(problem);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("retries a busy answer and fails with busy once the retries run out", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();

    const busy = () => new Response("busy", { status: 503 });
    let fetchMock = vi
      .fn()
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(chatReply('{"ok":true}'));
    vi.stubGlobal("fetch", fetchMock);
    const pending = askForJson("deepseek-flash", "s", "u");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ value: { ok: true } });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock = vi.fn().mockImplementation(() => Promise.resolve(busy()));
    vi.stubGlobal("fetch", fetchMock);
    const failing = askForJson("deepseek-flash", "s", "u").catch((error) => error);
    await vi.runAllTimersAsync();
    const failure = await failing;
    expect(failure).toBeInstanceOf(DeepSeekError);
    expect(failure.problem).toBe("busy");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("returns no value and logs when the model content is not JSON", async () => {
    process.env["DEEPSEEK_API_KEY"] = "ds-test-key";
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(chatReply("not json")));
    await expect(askForJson("deepseek-flash", "s", "u")).resolves.toEqual({
      value: null,
      tokens: { cached: 10, input: 20, output: 5 },
    });
    expect(logged).toHaveBeenCalled();
  });
});
