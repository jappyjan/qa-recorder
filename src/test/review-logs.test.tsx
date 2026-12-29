import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IssueEditor } from "@/components/review/issue-editor";
import { Logs } from "@/components/review/logs";
import { Timeline } from "@/components/review/timeline";
import type { FullIssue } from "@/lib/domain";
import type { LogAiContext } from "@/lib/log-ai-context";
import type { LogTick, LogViewEvent, SessionLogsPage } from "@/lib/log-query";
import type { IngestTokenSummary, LogIssueLink } from "@/lib/log-schema";

const api = vi.hoisted(() => ({
  getSessionLogs: vi.fn(),
  listIngestTokens: vi.fn(),
  createIngestToken: vi.fn(),
  revokeIngestToken: vi.fn(),
  rotateIngestToken: vi.fn(),
  previewLogsAiContext: vi.fn(),
  setLogsAiEnabled: vi.fn(),
  exportSessionLogs: vi.fn(),
  linkLogToIssue: vi.fn(),
}));

vi.mock("@/lib/log.functions", () => api);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const CHUNK_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const ISSUE: FullIssue = {
  id: "22222222-3333-4444-8555-666666666666",
  session_id: SESSION_ID,
  title: "Checkout fails after clicking Pay",
  description: "Payment times out",
  steps: "",
  expected: "",
  actual: "",
  notes: "",
  type: "functional",
  severity: "high",
  source: "user",
  status: "open",
  merged_into: null,
  confidence: null,
  at_ms: 5000,
  region: null,
  screenshot_path: null,
  quote: "",
  created_at: "2026-12-29T10:00:00.000Z",
  updated_at: "2026-12-29T10:00:00.000Z",
  sightings: [],
};

function makeEvent(overrides: Partial<LogViewEvent> = {}): LogViewEvent {
  return {
    eventId: `${CHUNK_ID}:1`,
    chunkId: CHUNK_ID,
    line: 1,
    ts: "2026-12-29T10:00:05.000Z",
    receivedAt: "2026-12-29T10:00:06.000Z",
    atMs: 5000,
    storedAtMs: 5000,
    timeStatus: "aligned",
    timeReason: "ok",
    level: "error",
    source: "browser",
    message: "Checkout failed",
    ...overrides,
  };
}

const SUMMARY = {
  totalEvents: 2,
  bySource: { browser: 2, server: 0, network: 0, custom: 0 },
  byLevel: { error: 1, warn: 0, info: 1, debug: 0 },
  chunks: 1,
  bytes: 120,
  lastReceivedAt: "2026-12-29T10:00:06.000Z",
  scannedChunks: 1,
  scanTruncated: false,
};

function makePage(
  events: LogViewEvent[],
  options: { nextCursor?: string | null; hasMore?: boolean; matched?: number } = {},
): SessionLogsPage {
  return {
    events,
    nextCursor: options.nextCursor ?? null,
    hasMore: options.hasMore ?? false,
    matched: options.matched ?? events.length,
    summary: SUMMARY,
    clock: null,
  };
}

function makeContext(text: string): LogAiContext {
  return {
    text,
    lines: text ? text.split("\n") : [],
    eventIds: [],
    lineCount: text ? 1 : 0,
    bytes: text.length,
    omitted: 0,
    totalEligible: text ? 1 : 0,
    truncated: false,
  };
}

const TOKEN: IngestTokenSummary = {
  id: "33333333-4444-4555-8666-777777777777",
  session_id: SESSION_ID,
  label: "browser collector",
  created_at: "2026-12-29T10:00:00.000Z",
  last_used_at: null,
  revoked_at: null,
};

function installPolyfills() {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
}

function renderLogs(props: Partial<Parameters<typeof Logs>[0]> = {}) {
  installPolyfills();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const onSeek = vi.fn();
  const onSelectIssue = vi.fn();
  const onLinksChanged = vi.fn(async () => {});
  const baseProps: Parameters<typeof Logs>[0] = {
    sessionId: SESSION_ID,
    issues: [ISSUE],
    links: [],
    time: 0,
    onSeek,
    onSelectIssue,
    onLinksChanged,
    logsAiEnabled: false,
    ...props,
  };
  const view = render(
    <QueryClientProvider client={client}>
      <Logs {...baseProps} />
    </QueryClientProvider>,
  );
  const rerenderLogs = (update: Partial<Parameters<typeof Logs>[0]>) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <Logs {...baseProps} {...update} />
      </QueryClientProvider>,
    );
  return { ...view, rerenderLogs, client, onSeek, onSelectIssue, onLinksChanged };
}

beforeEach(() => {
  installPolyfills();
  vi.clearAllMocks();
  const first = makeEvent();
  const second = makeEvent({
    eventId: `${CHUNK_ID}:2`,
    line: 2,
    atMs: 8000,
    storedAtMs: 8000,
    level: "info",
    message: "Page loaded",
    ts: "2026-12-29T10:00:08.000Z",
  });
  api.getSessionLogs.mockResolvedValue(makePage([first, second]));
  api.listIngestTokens.mockResolvedValue({ tokens: [] });
  api.createIngestToken.mockResolvedValue({
    id: "44444444-5555-4666-8777-888888888888",
    session_id: SESSION_ID,
    label: "browser",
    token: "snag_ing_new_secret_token",
    created_at: "2026-12-29T10:00:00.000Z",
  });
  api.revokeIngestToken.mockResolvedValue(undefined);
  api.rotateIngestToken.mockResolvedValue({
    id: "55555555-6666-4777-8888-999999999999",
    session_id: SESSION_ID,
    label: "browser collector",
    token: "snag_ing_rotated_secret",
    created_at: "2026-12-29T10:00:00.000Z",
  });
  api.previewLogsAiContext.mockResolvedValue({
    enabled: false,
    summary: makeContext(
      "Log excerpts from the app under test:\n<log_excerpts>\n- boom\n</log_excerpts>",
    ),
    moment: makeContext(
      "Log excerpts from the app under test:\n<log_excerpts>\n- boom\n</log_excerpts>",
    ),
    momentAtMs: 5000,
    totalEvents: 2,
    scanTruncated: false,
    limits: {
      momentWindowMs: 10_000,
      momentMaxLines: 120,
      momentMaxBytes: 12 * 1024,
      summaryMaxLines: 96,
      summaryMaxBytes: 8 * 1024,
    },
  });
  api.setLogsAiEnabled.mockImplementation(async ({ data }: { data: { enabled: boolean } }) => ({
    enabled: data.enabled,
  }));
  api.exportSessionLogs.mockResolvedValue({
    filename: "snag-logs-11111111.ndjson",
    format: "ndjson",
    content: "{}\n",
    count: 1,
    truncated: false,
    matched: 1,
  });
  api.linkLogToIssue.mockResolvedValue({
    link: {
      id: "link-1",
      session_id: SESSION_ID,
      issue_id: ISSUE.id,
      event_ref: `${CHUNK_ID}:1`,
      at_ms: 5000,
      source: "browser",
      level: "error",
      excerpt: "boom",
      created_at: "2026-12-29T10:00:00.000Z",
    },
  });
});

describe("Logs panel", () => {
  it("applies debounced search, clears filters and paginates with Load more", async () => {
    const secondPageEvent = makeEvent({
      eventId: `${CHUNK_ID}:3`,
      line: 3,
      atMs: 12_000,
      storedAtMs: 12_000,
      level: "info",
      message: "Second page event",
    });
    api.getSessionLogs.mockImplementation(
      async ({ data }: { data: { cursor?: string | null; filters?: Record<string, unknown> } }) => {
        if (data.cursor) return makePage([secondPageEvent], { matched: 3 });
        if (data.filters?.["query"]) {
          return makePage([makeEvent()], { matched: 1 });
        }
        return makePage([makeEvent()], { nextCursor: "cursor-1", hasMore: true, matched: 3 });
      },
    );
    renderLogs();
    expect(await screen.findByText("Checkout failed")).toBeInTheDocument();
    expect(screen.queryByText("Second page event")).not.toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "Search logs" });
    fireEvent.change(search, { target: { value: "checkout" } });
    await waitFor(
      () =>
        expect(api.getSessionLogs).toHaveBeenLastCalledWith({
          data: {
            sessionId: SESSION_ID,
            filters: { query: "checkout" },
            cursor: null,
            limit: 100,
          },
        }),
      { timeout: 1500 },
    );
    expect(
      await screen.findByText("Showing 1 of 1 event matching these filters"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(search).toHaveValue("");
    await waitFor(() =>
      expect(api.getSessionLogs).toHaveBeenLastCalledWith({
        data: { sessionId: SESSION_ID, filters: {}, cursor: null, limit: 100 },
      }),
    );

    fireEvent.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("Second page event")).toBeInTheDocument();
    expect(api.getSessionLogs).toHaveBeenLastCalledWith({
      data: { sessionId: SESSION_ID, filters: {}, cursor: "cursor-1", limit: 100 },
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument(),
    );
  });

  it("freezes preview atMs while the video plays and toggles the AI opt-in", async () => {
    api.setLogsAiEnabled.mockResolvedValue({ enabled: true });
    const { rerenderLogs } = renderLogs({ time: 1200 });
    expect(await screen.findByText("Checkout failed")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Preview AI excerpts/ }));
    await waitFor(() =>
      expect(api.previewLogsAiContext).toHaveBeenCalledWith({
        data: { sessionId: SESSION_ID, atMs: 1200 },
      }),
    );
    expect(api.previewLogsAiContext).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText(/Logs are currently OFF for AI/)).toBeInTheDocument();

    rerenderLogs({ time: 4500 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.previewLogsAiContext).toHaveBeenCalledTimes(1);
    expect(api.previewLogsAiContext).toHaveBeenCalledWith({
      data: { sessionId: SESSION_ID, atMs: 1200 },
    });

    fireEvent.click(screen.getByRole("button", { name: /Refresh preview/ }));
    await waitFor(() => expect(api.previewLogsAiContext).toHaveBeenCalledTimes(2));
    expect(api.previewLogsAiContext).toHaveBeenLastCalledWith({
      data: { sessionId: SESSION_ID, atMs: 1200 },
    });

    // Close the modal preview before toggling the (now aria-hidden) switch.
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const toggle = screen.getByRole("switch", {
      name: "Include logs in AI checks and summary",
    });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.setLogsAiEnabled).toHaveBeenCalledWith({
        data: { sessionId: SESSION_ID, enabled: true },
      }),
    );
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("shows token plaintext once and confirms revoke/rotate actions", async () => {
    api.listIngestTokens.mockResolvedValue({ tokens: [TOKEN] });
    renderLogs();
    expect(await screen.findByText("Checkout failed")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Tokens/ }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("browser collector")).toBeInTheDocument();

    const label = within(dialog).getByLabelText("New token label");
    fireEvent.change(label, { target: { value: "browser" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Create token/ }));
    expect(await within(dialog).findByText("snag_ing_new_secret_token")).toBeInTheDocument();
    expect(api.createIngestToken).toHaveBeenCalledWith({
      data: { sessionId: SESSION_ID, label: "browser" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Tokens/ }));
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("browser collector");
    expect(within(dialog).queryByText("snag_ing_new_secret_token")).not.toBeInTheDocument();

    // Revoke asks for confirmation first.
    fireEvent.click(within(dialog).getByRole("button", { name: /^Revoke$/ }));
    expect(await screen.findByText("Revoke ingest token?")).toBeInTheDocument();
    expect(api.revokeIngestToken).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Revoke ingest token?")).not.toBeInTheDocument());
    expect(api.revokeIngestToken).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: /^Revoke$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Revoke token" }));
    await waitFor(() =>
      expect(api.revokeIngestToken).toHaveBeenCalledWith({
        data: { sessionId: SESSION_ID, tokenId: TOKEN.id },
      }),
    );

    // Rotate also asks for confirmation and shows the new plaintext once.
    fireEvent.click(within(dialog).getByRole("button", { name: /^Rotate$/ }));
    expect(await screen.findByText("Rotate ingest token?")).toBeInTheDocument();
    expect(api.rotateIngestToken).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Rotate token" }));
    await waitFor(() =>
      expect(api.rotateIngestToken).toHaveBeenCalledWith({
        data: { sessionId: SESSION_ID, tokenId: TOKEN.id, label: TOKEN.label },
      }),
    );
    expect(await within(dialog).findByText("snag_ing_rotated_secret")).toBeInTheDocument();
  });
});

describe("Timeline log ticks", () => {
  it("shows truncated tick labels, toggles visibility and is not a tab stop", () => {
    const longMessage = `A very long log message ${"x".repeat(300)} ENDMARKER`;
    const ticks: LogTick[] = [
      {
        eventId: `${CHUNK_ID}:1`,
        chunkId: CHUNK_ID,
        line: 1,
        atMs: 5000,
        ts: "2026-12-29T10:00:05.000Z",
        level: "error",
        source: "browser",
        message: longMessage,
      },
      {
        eventId: `${CHUNK_ID}:2`,
        chunkId: CHUNK_ID,
        line: 2,
        atMs: 10_000,
        ts: "2026-12-29T10:00:10.000Z",
        level: "warn",
        source: "browser",
        message: "Short warning",
      },
    ];
    const onSeek = vi.fn();
    const onToggle = vi.fn();
    const { rerender } = render(
      <Timeline
        duration={60_000}
        time={0}
        issues={[]}
        markers={[]}
        questions={[]}
        selectedId={undefined}
        onSeek={onSeek}
        onSelectIssue={vi.fn()}
        logTicks={ticks}
        showLogTicks
        onToggleLogTicks={onToggle}
      />,
    );
    const errorTick = screen.getByRole("button", { name: /Error log at 00:05:/ });
    expect(errorTick).toHaveAttribute("tabindex", "-1");
    expect(errorTick.getAttribute("aria-label")?.length).toBeLessThan(180);
    expect(errorTick.getAttribute("aria-label")).not.toContain("ENDMARKER");
    expect(errorTick.getAttribute("title")?.length).toBeLessThan(180);
    expect(errorTick.getAttribute("title")).not.toContain("ENDMARKER");
    fireEvent.click(errorTick);
    expect(onSeek).toHaveBeenCalledWith(5000);

    const toggle = screen.getByRole("button", { name: /Logs \(1 error, 1 warn\)/ });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(
      <Timeline
        duration={60_000}
        time={0}
        issues={[]}
        markers={[]}
        questions={[]}
        selectedId={undefined}
        onSeek={onSeek}
        onSelectIssue={vi.fn()}
        logTicks={ticks}
        showLogTicks={false}
        onToggleLogTicks={onToggle}
      />,
    );
    expect(screen.queryByRole("button", { name: /Error log at 00:05:/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Logs \(1 error, 1 warn\)/ })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});

describe("IssueEditor linked logs", () => {
  it("shows linked excerpts, seeks and unlinks them", async () => {
    const link: LogIssueLink = {
      id: "link-1",
      session_id: SESSION_ID,
      issue_id: ISSUE.id,
      event_ref: `${CHUNK_ID}:1`,
      at_ms: 5000,
      source: "browser",
      level: "error",
      excerpt: "[00:05] ERROR browser: Checkout failed",
      created_at: "2026-12-29T10:00:00.000Z",
    };
    const onUnlinkLog = vi.fn(async () => {});
    const onSeekLog = vi.fn();
    render(
      <IssueEditor
        issue={ISSUE}
        atMs={ISSUE.at_ms}
        exports={[]}
        onSave={vi.fn(async () => {})}
        onClose={vi.fn()}
        onSeek={vi.fn()}
        onSeparate={vi.fn(async () => {})}
        logLinks={[link]}
        onUnlinkLog={onUnlinkLog}
        onSeekLog={onSeekLog}
      />,
    );
    expect(screen.getByText("[00:05] ERROR browser: Checkout failed")).toBeInTheDocument();
    const seek = screen.getAllByRole("button", { name: "Seek to 00:05" });
    fireEvent.click(seek[0]!);
    expect(onSeekLog).toHaveBeenCalledWith(5000);
    fireEvent.click(screen.getByRole("button", { name: "Unlink log excerpt" }));
    await waitFor(() => expect(onUnlinkLog).toHaveBeenCalledWith(link));
  });
});
