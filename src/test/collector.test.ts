// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
// @ts-expect-error jsdom ships without type declarations in this repo
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const SOURCE = readFileSync(resolve(process.cwd(), "public/collector.js"), "utf8");

interface SnagApi {
  init(options?: Record<string, unknown>): SnagApi;
  log(level: string, message: unknown, attrs?: unknown, source?: string): SnagApi;
  error(message: unknown, attrs?: unknown): SnagApi;
  warn(message: unknown, attrs?: unknown): SnagApi;
  info(message: unknown, attrs?: unknown): SnagApi;
  debug(message: unknown, attrs?: unknown): SnagApi;
  flush(): Promise<void>;
  queueSize(): number;
  getConfig(): { endpoint: string; source: string; initialized: boolean } | null;
}

type TestWindow = Window &
  typeof globalThis & {
    SnagLogs: SnagApi;
  };

const opened: JSDOM[] = [];

afterEach(() => {
  for (const dom of opened.splice(0)) dom.window.close();
});

function createApp(
  html = "<!doctype html><html><body></body></html>",
  url = "https://app.example/page",
) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  opened.push(dom);
  const win = dom.window as unknown as TestWindow;
  const sent: { url: string; init: RequestInit }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    return { ok: true, status: 202 } as Response;
  });
  (win as unknown as { fetch: unknown }).fetch = fetchMock;
  win.eval(SOURCE);
  return { dom, win, sent, fetchMock };
}

function parseBody(body: unknown): Record<string, unknown>[] {
  return String(body)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("public/collector.js", () => {
  it("auto-initializes from data attributes and guards against double init", async () => {
    const html = `<!doctype html><html><body>
      <script src="https://snag.example/collector.js"
        data-snag-endpoint="https://snag.example/api/ingest"
        data-snag-token="snag_ing_demo_token"
        data-snag-source="server"
        data-snag-batch-ms="60000"></script>
    </body></html>`;
    const { win, sent } = createApp(html);
    expect(win.SnagLogs.getConfig()).toEqual({
      endpoint: "https://snag.example/api/ingest",
      source: "server",
      initialized: true,
    });
    win.SnagLogs.init({ endpoint: "https://evil.example/api/ingest", source: "browser" });
    expect(win.SnagLogs.getConfig()).toEqual({
      endpoint: "https://snag.example/api/ingest",
      source: "server",
      initialized: true,
    });

    win.SnagLogs.info("first event");
    await win.SnagLogs.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://snag.example/api/ingest");
    const headers = sent[0]?.init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer snag_ing_demo_token");
    expect(headers["Content-Type"]).toBe("application/x-ndjson");
    expect(headers["X-Snag-Source"]).toBe("server");
    expect(parseBody(sent[0]?.init.body)[0]).toMatchObject({
      level: "info",
      source: "server",
      message: "first event",
    });
    expect(win.SnagLogs.queueSize()).toBe(0);
    // The token is never persisted in browser storage.
    expect(win.localStorage.length).toBe(0);
  });

  it("wraps console methods without recursion or breaking the original methods", async () => {
    const { win, sent } = createApp();
    const originalError = vi.fn();
    win.console.error = originalError as unknown as typeof win.console.error;
    win.console.warn = vi.fn() as unknown as typeof win.console.warn;
    win.console.info = vi.fn() as unknown as typeof win.console.info;
    win.console.log = vi.fn() as unknown as typeof win.console.log;
    win.console.debug = vi.fn() as unknown as typeof win.console.debug;
    win.SnagLogs.init({
      endpoint: "https://snag.example/api/ingest",
      token: "snag_ing_console_token",
      source: "browser",
      batchIntervalMs: 60000,
      maxBatch: 1000,
    });
    win.SnagLogs.init({ endpoint: "https://snag.example/other" }); // ignored

    win.console.error("boom %s", "detail");
    win.console.warn("careful");
    win.console.info("note");
    win.console.log("log line");
    win.console.debug("trace");
    expect(originalError).toHaveBeenCalledWith("boom %s", "detail");
    expect(win.SnagLogs.queueSize()).toBe(5);
    await win.SnagLogs.flush();
    expect(sent).toHaveLength(1);
    const events = parseBody(sent[0]?.init.body);
    expect(events.map((event) => event["level"])).toEqual([
      "error",
      "warn",
      "info",
      "info",
      "debug",
    ]);
    expect(events[0]?.["message"]).toBe("boom %s detail");
    // Own ingest request was not wrapped/recorded or duplicated.
    expect(win.SnagLogs.queueSize()).toBe(0);
  });

  it("records fetch/XHR timing and status without bodies or headers, stripping query strings", async () => {
    const { win, sent } = createApp();
    const instances: FakeXhr[] = [];
    class FakeXhr {
      status = 0;
      method = "";
      url = "";
      sent = false;
      listeners = new Map<string, (() => void)[]>();
      constructor() {
        instances.push(this);
      }
      open(method: string, url: string) {
        this.method = method;
        this.url = url;
      }
      send() {
        this.sent = true;
      }
      addEventListener(type: string, callback: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(callback);
        this.listeners.set(type, list);
      }
      dispatch(type: string) {
        for (const callback of this.listeners.get(type) ?? []) callback();
      }
    }
    (win as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
    win.SnagLogs.init({
      endpoint: "https://snag.example/api/ingest",
      token: "snag_ing_token",
      source: "browser",
      batchIntervalMs: 60000,
      maxBatch: 1000,
    });

    // Own ingest fetch is ignored for event capture.
    await win.fetch("https://snag.example/api/ingest", {
      method: "POST",
      body: "own-body",
    });
    expect(win.SnagLogs.queueSize()).toBe(0);

    await win.fetch("https://api.example/orders?token=secret#frag", {
      method: "POST",
      headers: { Authorization: "Bearer page-secret-token" },
      body: "page-secret-body",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.SnagLogs.queueSize()).toBe(1);

    const xhr = new FakeXhr();
    xhr.open("GET", "https://api.example/items?token=secret");
    xhr.send();
    expect(xhr.sent).toBe(true);
    xhr.status = 500;
    xhr.dispatch("loadend");
    expect(win.SnagLogs.queueSize()).toBe(2);

    await win.SnagLogs.flush();
    expect(sent).toHaveLength(3); // own fetch + external fetch + collector flush
    const events = parseBody(sent[2]?.init.body);
    expect(events).toHaveLength(2);
    const json = JSON.stringify(events);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("page-secret-body");
    expect(json).not.toContain("Authorization");
    expect(json).not.toContain("token=secret");
    expect(events[0]).toMatchObject({
      level: "info",
      source: "network",
      attrs: {
        kind: "fetch",
        method: "POST",
        url: "https://api.example/orders",
        status: 202,
        ok: true,
      },
    });
    expect(events[1]).toMatchObject({
      level: "error",
      source: "network",
      attrs: {
        kind: "xhr",
        method: "GET",
        url: "https://api.example/items",
        status: 500,
      },
    });
  });

  it("persists a bounded offline queue without the token and restores it on retry", async () => {
    const first = createApp();
    first.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      first.sent.push({ url: String(input), init: init ?? {} });
      return { ok: false, status: 503 } as Response;
    });
    first.win.SnagLogs.init({
      endpoint: "https://snag.example/api/ingest",
      token: "snag_ing_secret_token",
      source: "browser",
      batchIntervalMs: 60000,
      maxBatch: 2,
      maxBuffer: 3,
      maxStored: 2,
    });
    for (const message of ["e1", "e2", "e3", "e4", "e5"]) first.win.SnagLogs.info(message);
    expect(first.win.SnagLogs.queueSize()).toBe(3);
    const storedBefore = first.win.localStorage.getItem("snag_logs_queue_v1") ?? "";
    expect(storedBefore).not.toContain("snag_ing_secret_token");
    const storedEvents = JSON.parse(storedBefore) as { message: string }[];
    expect(storedEvents.map((event) => event.message)).toEqual(["e4", "e5"]);

    // A failed flush keeps the queue intact and does not persist the token.
    await first.win.SnagLogs.flush();
    expect(first.win.SnagLogs.queueSize()).toBe(3);
    const storedAfter = first.win.localStorage.getItem("snag_logs_queue_v1") ?? "";
    expect(storedAfter).not.toContain("snag_ing_secret_token");
    const restored = storedAfter;
    const firstDom = first.dom;
    firstDom.window.close();
    opened.splice(opened.indexOf(firstDom), 1);

    const second = createApp();
    second.win.localStorage.setItem("snag_logs_queue_v1", restored);
    second.win.SnagLogs.init({
      endpoint: "https://snag.example/api/ingest",
      token: "snag_ing_second_token",
      source: "server",
      batchIntervalMs: 60000,
      maxBatch: 10,
    });
    expect(second.win.SnagLogs.queueSize()).toBe(2);
    await second.win.SnagLogs.flush();
    expect(second.sent).toHaveLength(1);
    const headers = second.sent[0]?.init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer snag_ing_second_token");
    expect(parseBody(second.sent[0]?.init.body).map((event) => event["message"])).toEqual([
      "e4",
      "e5",
    ]);
    expect(second.win.localStorage.length).toBe(0);
    expect(second.win.SnagLogs.queueSize()).toBe(0);
  });
});
