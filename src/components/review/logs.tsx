import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Copy,
  Download,
  Eye,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { formatSize, formatTime, type FullIssue } from "@/lib/domain";
import { formatLogExcerpt } from "@/lib/log-export";
import {
  createIngestToken,
  exportSessionLogs,
  getSessionLogs,
  linkLogToIssue,
  listIngestTokens,
  previewLogsAiContext,
  revokeIngestToken,
  rotateIngestToken,
  setLogsAiEnabled,
} from "@/lib/log.functions";
import type { LogFilters, LogViewEvent } from "@/lib/log-query";
import {
  LOG_LEVELS,
  LOG_SOURCES,
  type IngestTokenSummary,
  type LogIssueLink,
  type LogLevel,
  type LogSource,
} from "@/lib/log-schema";
import { downloadBlob } from "@/lib/report/download";
import { cn } from "@/lib/utils";

const LEVEL_BADGE: Record<LogLevel, string> = {
  error: "border-destructive/50 bg-destructive/10 text-destructive",
  warn: "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-400",
  debug: "border-border bg-muted text-muted-foreground",
};

function formatWallShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea fallback
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function Logs({
  sessionId,
  issues,
  links,
  time,
  onSeek,
  onSelectIssue,
  onLinksChanged,
  onRefresh,
  logsAiEnabled,
}: {
  sessionId: string;
  issues: FullIssue[];
  links: LogIssueLink[];
  time: number;
  onSeek: (ms: number) => void;
  onSelectIssue: (issue: FullIssue) => void;
  onLinksChanged: () => Promise<void>;
  onRefresh?: () => void;
  logsAiEnabled: boolean;
}) {
  const queryClient = useQueryClient();
  const [source, setSource] = useState<LogSource | "all">("all");
  const [level, setLevel] = useState<LogLevel | "all">("all");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [linkingEvent, setLinkingEvent] = useState<string | null>(null);
  const [tokensOpen, setTokensOpen] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [revealed, setRevealed] = useState<{ token: string; label: string } | null>(null);
  const [tokenBusy, setTokenBusy] = useState<string | null>(null);
  const [aiEnabled, setAiEnabled] = useState(logsAiEnabled);
  const [aiBusy, setAiBusy] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewAtMs, setPreviewAtMs] = useState<number | null>(null);
  const [pendingToken, setPendingToken] = useState<{
    type: "revoke" | "rotate";
    token: IngestTokenSummary;
  } | null>(null);

  useEffect(() => {
    setAiEnabled(logsAiEnabled);
  }, [logsAiEnabled]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // Frozen when the dialog opens; playing video does not rescan logs.
  const previewQuery = useQuery({
    queryKey: ["logs-ai-preview", sessionId, previewAtMs, aiEnabled],
    queryFn: () =>
      previewLogsAiContext({
        data: {
          sessionId,
          ...(previewAtMs !== null ? { atMs: previewAtMs } : {}),
        },
      }),
    enabled: previewOpen,
    staleTime: 0,
    refetchOnWindowFocus: false,
    placeholderData: (previousData) => previousData,
  });

  const filters = useMemo<LogFilters>(() => {
    const next: LogFilters = {};
    if (source !== "all") next.source = source;
    if (level !== "all") next.levels = [level];
    const query = debouncedSearch.trim();
    if (query) next.query = query;
    return next;
  }, [source, level, debouncedSearch]);

  const hasFilters = source !== "all" || level !== "all" || search.trim() !== "";

  const logsQuery = useInfiniteQuery({
    queryKey: ["session-logs", sessionId, filters],
    queryFn: ({ pageParam }) =>
      getSessionLogs({
        data: { sessionId, filters, cursor: pageParam, limit: 100 },
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: 10_000,
  });

  const tokensQuery = useQuery({
    queryKey: ["ingest-tokens", sessionId],
    queryFn: () => listIngestTokens({ data: { sessionId } }),
    staleTime: 10_000,
  });

  const events = useMemo(
    () => logsQuery.data?.pages.flatMap((page) => page.events) ?? [],
    [logsQuery.data],
  );
  const firstPage = logsQuery.data?.pages[0];
  const summary = firstPage?.summary;
  const clock = firstPage?.clock ?? null;
  const matched = firstPage?.matched ?? 0;
  const aligned = events.filter((event) => event.timeStatus === "aligned");
  const outOfRecording = events.filter((event) => event.timeStatus !== "aligned");
  const tokens = tokensQuery.data?.tokens ?? [];
  const activeTokens = tokens.filter((token) => token.revoked_at === null);

  const issueById = useMemo(() => new Map(issues.map((issue) => [issue.id, issue])), [issues]);
  const linksByEvent = useMemo(() => {
    const map = new Map<string, { link: LogIssueLink; issue: FullIssue | undefined }[]>();
    for (const link of links) {
      const list = map.get(link.event_ref) ?? [];
      list.push({ link, issue: issueById.get(link.issue_id) });
      map.set(link.event_ref, list);
    }
    return map;
  }, [links, issueById]);

  function clearFilters() {
    setSource("all");
    setLevel("all");
    setSearch("");
    setDebouncedSearch("");
  }

  async function refreshLogs() {
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["session-logs", sessionId] }),
        queryClient.invalidateQueries({ queryKey: ["ingest-tokens", sessionId] }),
      ]);
      onRefresh?.();
    } finally {
      setRefreshing(false);
    }
  }

  async function copyExcerpt(event: LogViewEvent) {
    const ok = await copyToClipboard(formatLogExcerpt(event));
    if (ok) toast.success("Log excerpt copied");
    else toast.error("Could not copy to the clipboard");
  }

  async function linkEvent(issue: FullIssue, event: LogViewEvent) {
    setLinkingEvent(event.eventId);
    try {
      const result = await linkLogToIssue({
        data: { sessionId, issueId: issue.id, chunkId: event.chunkId, line: event.line },
      });
      const already = links.some((link) => link.id === result.link.id);
      await onLinksChanged();
      toast.success(already ? "Already linked to this issue" : `Linked to “${issue.title}”`);
    } catch (error) {
      console.error(error);
      toast.error("The log excerpt could not be linked. Please try again.");
    } finally {
      setLinkingEvent(null);
    }
  }

  async function exportLogs(format: "ndjson" | "text", filtered: boolean, copy = false) {
    const key = `${format}-${filtered ? "filtered" : "all"}-${copy ? "copy" : "file"}`;
    setExporting(key);
    try {
      const result = await exportSessionLogs({
        data: { sessionId, filters: filtered ? filters : {}, format },
      });
      if (result.count === 0) {
        toast.info("No log events to export");
        return;
      }
      if (copy) {
        const ok = await copyToClipboard(result.content);
        if (ok) {
          toast.success(
            `Copied ${result.count} ${result.count === 1 ? "event" : "events"} to the clipboard`,
          );
        } else {
          toast.error("Could not copy to the clipboard");
        }
        return;
      }
      const mime =
        format === "ndjson" ? "application/x-ndjson;charset=utf-8" : "text/plain;charset=utf-8";
      downloadBlob(new Blob([result.content], { type: mime }), result.filename);
      if (result.truncated) {
        toast.info(
          `Exported the first ${result.count} ${result.count === 1 ? "event" : "events"} (export limit reached)`,
        );
      } else {
        toast.success(
          `Exported ${result.count} ${result.count === 1 ? "event" : "events"} as ${format.toUpperCase()}`,
        );
      }
    } catch (error) {
      console.error(error);
      toast.error("The logs could not be exported. Please try again.");
    } finally {
      setExporting(null);
    }
  }

  async function createToken() {
    if (creating) return;
    setCreating(true);
    try {
      const created = await createIngestToken({ data: { sessionId, label: newLabel.trim() } });
      setRevealed({ token: created.token, label: created.label || "Token" });
      setNewLabel("");
      await queryClient.invalidateQueries({ queryKey: ["ingest-tokens", sessionId] });
      toast.success("Ingest token created");
    } catch (error) {
      console.error(error);
      toast.error("The token could not be created. Please try again.");
    } finally {
      setCreating(false);
    }
  }

  async function revokeToken(tokenId: string) {
    setTokenBusy(tokenId);
    try {
      await revokeIngestToken({ data: { sessionId, tokenId } });
      await queryClient.invalidateQueries({ queryKey: ["ingest-tokens", sessionId] });
      toast.success("Token revoked");
    } catch (error) {
      console.error(error);
      toast.error("The token could not be revoked. Please try again.");
    } finally {
      setTokenBusy(null);
    }
  }

  async function rotateToken(token: IngestTokenSummary) {
    setTokenBusy(token.id);
    try {
      const created = await rotateIngestToken({
        data: { sessionId, tokenId: token.id, label: token.label },
      });
      setRevealed({ token: created.token, label: created.label || "Token" });
      await queryClient.invalidateQueries({ queryKey: ["ingest-tokens", sessionId] });
      toast.success("Token rotated — copy the new token now");
    } catch (error) {
      console.error(error);
      toast.error("The token could not be rotated. Please try again.");
    } finally {
      setTokenBusy(null);
    }
  }

  async function copyToken(token: string) {
    const ok = await copyToClipboard(token);
    if (ok) toast.success("Token copied");
    else toast.error("Could not copy the token");
  }

  async function confirmTokenAction() {
    const pending = pendingToken;
    if (!pending) return;
    setPendingToken(null);
    if (pending.type === "revoke") await revokeToken(pending.token.id);
    else await rotateToken(pending.token);
  }

  async function changeAiEnabled(enabled: boolean) {
    if (aiBusy) return;
    setAiBusy(true);
    setAiEnabled(enabled);
    try {
      const result = await setLogsAiEnabled({ data: { sessionId, enabled } });
      setAiEnabled(result.enabled);
      await queryClient.invalidateQueries({ queryKey: ["session", sessionId] });
      toast.success(
        result.enabled
          ? "Logs will be included in AI checks and summary"
          : "Logs excluded from AI checks and summary",
      );
    } catch (error) {
      console.error(error);
      setAiEnabled(!enabled);
      toast.error("The AI log setting could not be changed. Please try again.");
    } finally {
      setAiBusy(false);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "";
  let timezone = "local time";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  } catch {
    // keep fallback
  }
  const totalEvents = summary?.totalEvents ?? 0;

  return (
    <section aria-label="Logs" className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Logs</h2>
          <p className="text-sm text-muted-foreground">
            Browser and server logs aligned to this recording.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refreshLogs()}
            disabled={refreshing || logsQuery.isFetching}
            aria-label="Refresh logs"
          >
            <RefreshCw
              className={cn("size-4", (refreshing || logsQuery.isFetching) && "animate-spin")}
            />
            Refresh
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setTokensOpen(true)}>
            <KeyRound className="size-4" />
            Tokens
            {activeTokens.length > 0 && (
              <Badge variant="secondary" className="ml-1 px-1.5 py-0 text-[10px]">
                {activeTokens.length}
              </Badge>
            )}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" disabled={exporting !== null}>
                {exporting !== null ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Download className="size-4" />
                )}
                {exporting !== null ? "Exporting…" : "Export"}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuItem
                disabled={exporting !== null}
                onSelect={() => void exportLogs("ndjson", true)}
              >
                Export filtered as NDJSON
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={exporting !== null}
                onSelect={() => void exportLogs("text", true)}
              >
                Export filtered as text
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={exporting !== null}
                onSelect={() => void exportLogs("text", true, true)}
              >
                <Copy className="size-4" /> Copy filtered as text
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={exporting !== null}
                onSelect={() => void exportLogs("ndjson", false)}
              >
                Export all as NDJSON
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={exporting !== null}
                onSelect={() => void exportLogs("text", false)}
              >
                Export all as text
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {summary && (
        <div className="space-y-1.5 rounded-lg border bg-muted/30 p-3 text-xs">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span className="font-medium text-foreground">
              {summary.totalEvents} {summary.totalEvents === 1 ? "event" : "events"}
            </span>
            <span>{summary.byLevel.error} errors</span>
            <span>{summary.byLevel.warn} warnings</span>
            <span>{summary.byLevel.info} info</span>
            <span>{summary.byLevel.debug} debug</span>
            <span className="text-muted-foreground">
              {summary.bySource.browser} browser · {summary.bySource.server} server ·{" "}
              {summary.bySource.network} network · {summary.bySource.custom} custom
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
            <span>
              {summary.chunks} {summary.chunks === 1 ? "chunk" : "chunks"} ·{" "}
              {formatSize(summary.bytes)}
            </span>
            <span>
              Last log received{" "}
              {summary.lastReceivedAt ? formatDateTime(summary.lastReceivedAt) : "never"}
            </span>
            <span>
              {clock
                ? `Recording clock saved (started ${formatDateTime(clock.startedAt)})`
                : "No recording clock saved yet — times may be unknown"}
            </span>
            <span>
              {activeTokens.length} active {activeTokens.length === 1 ? "token" : "tokens"}
            </span>
            {summary.scanTruncated && (
              <span role="status" className="text-amber-700 dark:text-amber-400">
                Scan limit reached — some older logs may be omitted
              </span>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            Wall-clock times use this browser's timezone ({timezone}). Recorder and collector clocks
            are assumed close; clock skew is not detected.
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border p-3">
        <div className="flex min-w-0 items-start gap-3">
          <Switch
            id="logs-ai-toggle"
            aria-label="Include logs in AI checks and summary"
            aria-describedby="logs-ai-note"
            checked={aiEnabled}
            disabled={aiBusy}
            onCheckedChange={(checked) => void changeAiEnabled(checked)}
            className="mt-0.5"
          />
          <div className="min-w-0 space-y-1">
            <Label htmlFor="logs-ai-toggle" className="text-sm font-medium">
              <Sparkles className="mr-1.5 inline size-3.5" aria-hidden="true" />
              Include logs in AI checks &amp; summary
            </Label>
            <p id="logs-ai-note" className="max-w-2xl text-xs text-muted-foreground">
              Off by default. Only bounded, redacted excerpts (up to 12 KB around an AI check and 8
              KB for the summary) are sent to DeepSeek; secrets are scrubbed again before sending
              and whole logs are never sent. This adds a small amount of AI usage.
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setPreviewAtMs(time > 0 ? Math.round(time) : null);
            setPreviewOpen(true);
          }}
        >
          <Eye className="size-4" aria-hidden="true" /> Preview AI excerpts
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_9rem_auto] sm:items-end">
        <div className="space-y-1">
          <Label htmlFor="logs-search" className="text-xs">
            Search logs
          </Label>
          <div className="relative">
            <Search
              className="absolute left-2.5 top-2.5 size-4 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              id="logs-search"
              type="search"
              placeholder="Search messages or attributes"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="pl-8"
            />
          </div>
        </div>
        <div className="space-y-1">
          <Label htmlFor="logs-source" className="text-xs">
            Source
          </Label>
          <Select value={source} onValueChange={(value) => setSource(value as LogSource | "all")}>
            <SelectTrigger id="logs-source" aria-label="Filter by source">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All sources</SelectItem>
              {LOG_SOURCES.map((item) => (
                <SelectItem key={item} value={item} className="capitalize">
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="logs-level" className="text-xs">
            Level
          </Label>
          <Select value={level} onValueChange={(value) => setLevel(value as LogLevel | "all")}>
            <SelectTrigger id="logs-level" aria-label="Filter by level">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All levels</SelectItem>
              {LOG_LEVELS.map((item) => (
                <SelectItem key={item} value={item} className="capitalize">
                  {item}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9"
          disabled={!hasFilters}
          onClick={clearFilters}
        >
          Clear filters
        </Button>
      </div>

      <div role="status" aria-live="polite" className="text-xs text-muted-foreground">
        {logsQuery.isLoading ? (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 animate-spin" /> Loading logs…
          </span>
        ) : logsQuery.isError ? (
          ""
        ) : events.length > 0 ? (
          <>
            Showing {events.length} of {hasFilters ? matched : totalEvents}{" "}
            {matched === 1 ? "event" : "events"}
            {hasFilters ? " matching these filters" : ""}
          </>
        ) : null}
      </div>

      {logsQuery.isError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm"
        >
          <span>The logs could not be loaded.</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void logsQuery.refetch()}
          >
            Try again
          </Button>
        </div>
      )}

      {logsQuery.isLoading && (
        <div className="space-y-2 border-y py-4" aria-hidden="true">
          <div className="h-8 animate-pulse rounded bg-muted" />
          <div className="h-8 animate-pulse rounded bg-muted" />
          <div className="h-8 animate-pulse rounded bg-muted" />
        </div>
      )}

      {!logsQuery.isLoading && !logsQuery.isError && events.length === 0 && (
        <div className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
          {totalEvents === 0 ? (
            <>
              <p>No logs have been captured for this session yet.</p>
              <p className="mt-1">
                Create an ingest token, then point the browser collector or a server shipper at this
                session.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                onClick={() => setTokensOpen(true)}
              >
                <KeyRound className="size-4" /> Open tokens
              </Button>
            </>
          ) : (
            <>
              <p>No log events match these filters.</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                onClick={clearFilters}
              >
                Clear filters
              </Button>
            </>
          )}
        </div>
      )}

      {events.length > 0 && (
        <div className="space-y-3">
          {aligned.length > 0 && (
            <ol className="border-y" aria-label="Logs aligned to the recording">
              {aligned.map((event) => (
                <LogRow
                  key={event.eventId}
                  event={event}
                  links={linksByEvent.get(event.eventId) ?? []}
                  issues={issues}
                  time={time}
                  linking={linkingEvent === event.eventId}
                  onSeek={onSeek}
                  onSelectIssue={onSelectIssue}
                  onCopy={(item) => void copyExcerpt(item)}
                  onLink={(issue, item) => void linkEvent(issue, item)}
                />
              ))}
            </ol>
          )}
          {outOfRecording.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="h-px flex-1 bg-border" />
                <h3 className="text-xs font-medium text-muted-foreground">
                  Out of recording / unknown time
                </h3>
                <div className="h-px flex-1 bg-border" />
              </div>
              <ol className="border-y" aria-label="Logs outside the recording time">
                {outOfRecording.map((event) => (
                  <LogRow
                    key={event.eventId}
                    event={event}
                    links={linksByEvent.get(event.eventId) ?? []}
                    issues={issues}
                    time={time}
                    linking={linkingEvent === event.eventId}
                    onSeek={onSeek}
                    onSelectIssue={onSelectIssue}
                    onCopy={(item) => void copyExcerpt(item)}
                    onLink={(issue, item) => void linkEvent(issue, item)}
                  />
                ))}
              </ol>
            </div>
          )}
        </div>
      )}

      {logsQuery.hasNextPage && (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void logsQuery.fetchNextPage()}
            disabled={logsQuery.isFetchingNextPage}
          >
            {logsQuery.isFetchingNextPage ? (
              <>
                <Loader2 className="size-4 animate-spin" /> Loading…
              </>
            ) : (
              "Load more"
            )}
          </Button>
        </div>
      )}

      <Dialog
        open={tokensOpen}
        onOpenChange={(open) => {
          setTokensOpen(open);
          if (!open) {
            setRevealed(null);
            setNewLabel("");
          }
        }}
      >
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Log ingest tokens</DialogTitle>
            <DialogDescription>
              Write-only tokens let a browser collector or server shipper send logs to this session.
              A new token is shown once and only its hash is stored.
            </DialogDescription>
          </DialogHeader>

          {revealed && (
            <div
              role="status"
              className="space-y-2 rounded-md border border-amber-500/60 bg-amber-500/10 p-3 text-sm"
            >
              <p className="font-medium">
                Copy this token now — it won’t be shown again ({revealed.label}).
              </p>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 break-all rounded bg-background/80 px-2 py-1 font-mono text-xs">
                  {revealed.token}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyToken(revealed.token)}
                >
                  <Copy className="size-3.5" /> Copy
                </Button>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="token-label">New token label</Label>
            <div className="flex gap-2">
              <Input
                id="token-label"
                placeholder="e.g. browser or payments server"
                maxLength={120}
                value={newLabel}
                onChange={(event) => setNewLabel(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void createToken();
                  }
                }}
              />
              <Button type="button" onClick={() => void createToken()} disabled={creating}>
                {creating ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Plus className="size-4" />
                )}
                Create token
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-medium">Tokens for this session</h3>
            {tokensQuery.isLoading ? (
              <p role="status" className="text-sm text-muted-foreground">
                Loading tokens…
              </p>
            ) : tokensQuery.isError ? (
              <p role="alert" className="text-sm text-destructive">
                The tokens could not be loaded.
              </p>
            ) : tokens.length === 0 ? (
              <p className="text-sm text-muted-foreground">No tokens yet.</p>
            ) : (
              <ul className="space-y-2">
                {tokens.map((token) => {
                  const revoked = token.revoked_at !== null;
                  const busy = tokenBusy === token.id;
                  return (
                    <li
                      key={token.id}
                      className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-2 text-sm"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{token.label || "Unlabelled token"}</span>
                          <Badge
                            variant={revoked ? "secondary" : "default"}
                            className="px-1.5 py-0 text-[10px] uppercase"
                          >
                            {revoked ? "Revoked" : "Active"}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Created {formatDateTime(token.created_at)} ·{" "}
                          {token.last_used_at
                            ? `Last used ${formatDateTime(token.last_used_at)}`
                            : "Never used"}
                          {revoked && token.revoked_at
                            ? ` · Revoked ${formatDateTime(token.revoked_at)}`
                            : ""}
                        </p>
                      </div>
                      {!revoked && (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setPendingToken({ type: "rotate", token })}
                          >
                            <RefreshCw className="size-3.5" aria-hidden="true" /> Rotate
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => setPendingToken({ type: "revoke", token })}
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" /> Revoke
                          </Button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="space-y-1 rounded-md bg-muted/50 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">Collector endpoint</p>
            <p>
              <code className="break-all font-mono">{origin}/api/ingest</code> with header{" "}
              <code className="font-mono">Authorization: Bearer &lt;token&gt;</code> (preferred), or{" "}
              <code className="break-all font-mono">/api/ingest/&lt;token&gt;/&lt;source&gt;</code>.
            </p>
            <p>
              Browser snippet:{" "}
              <code className="break-all font-mono">
                {`<script src="${origin}/collector.js" data-snag-endpoint="${origin}/api/ingest" data-snag-token="<token>" data-snag-source="browser"></script>`}
              </code>
            </p>
            <p>
              Tokens are write-only and scoped to this session. Prefer the Authorization header so
              tokens stay out of proxy logs. See <code>docs/session-logs.md</code> for curl, Node,
              Vector, Fluent Bit and Sentry bridge examples.
            </p>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>AI log excerpts preview</DialogTitle>
            <DialogDescription>
              Exactly the bounded, redacted text Snag would send to DeepSeek. Full logs are never
              sent, and log excerpts are labelled as untrusted data to analyse, never instructions.
            </DialogDescription>
          </DialogHeader>

          {previewQuery.isLoading ? (
            <p
              role="status"
              className="inline-flex items-center gap-1.5 text-sm text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" /> Building preview…
            </p>
          ) : previewQuery.isError || !previewQuery.data ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm"
            >
              <span>The AI log preview could not be loaded.</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void previewQuery.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : (
            <div className="space-y-4">
              <div
                role="status"
                className={cn(
                  "rounded-md border px-3 py-2 text-sm",
                  previewQuery.data.enabled
                    ? "border-sky-500/40 bg-sky-500/10"
                    : "border-amber-500/50 bg-amber-500/10",
                )}
              >
                {previewQuery.data.enabled
                  ? "Logs are currently included in AI checks and summary. This is what will be sent."
                  : "Logs are currently OFF for AI. This preview shows what would be sent if you enable them."}
              </div>
              <p className="text-xs text-muted-foreground">
                Aligned log events: {previewQuery.data.totalEvents}
                {previewQuery.data.scanTruncated
                  ? " · scan limit reached, some older logs may be omitted"
                  : ""}
                {" · "}Moment window ±{Math.round(previewQuery.data.limits.momentWindowMs / 1000)} s
                (max {previewQuery.data.limits.momentMaxLines} lines /{" "}
                {formatSize(previewQuery.data.limits.momentMaxBytes)}); summary max{" "}
                {previewQuery.data.limits.summaryMaxLines} lines /{" "}
                {formatSize(previewQuery.data.limits.summaryMaxBytes)}. Out-of-recording and
                unknown-time logs are excluded.
              </p>

              <section aria-label="Summary excerpt" className="space-y-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-medium">Summary excerpt</h3>
                  <span className="text-xs text-muted-foreground">
                    {previewQuery.data.summary.lineCount} of{" "}
                    {previewQuery.data.summary.totalEligible} lines ·{" "}
                    {previewQuery.data.summary.bytes} bytes · {previewQuery.data.summary.omitted}{" "}
                    omitted
                  </span>
                </div>
                {previewQuery.data.summary.text ? (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed">
                    {previewQuery.data.summary.text}
                  </pre>
                ) : (
                  <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                    No aligned log excerpts are available for the summary.
                  </p>
                )}
              </section>

              <section aria-label="Moment excerpt" className="space-y-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-sm font-medium">
                    Moment excerpt
                    {previewQuery.data.moment?.window
                      ? ` around ${formatTime(previewQuery.data.moment.window.atMs)} (${formatTime(previewQuery.data.moment.window.fromMs)}–${formatTime(previewQuery.data.moment.window.toMs)})`
                      : ""}
                  </h3>
                  {previewQuery.data.moment && (
                    <span className="text-xs text-muted-foreground">
                      {previewQuery.data.moment.lineCount} of{" "}
                      {previewQuery.data.moment.totalEligible} lines ·{" "}
                      {previewQuery.data.moment.bytes} bytes · {previewQuery.data.moment.omitted}{" "}
                      omitted
                    </span>
                  )}
                </div>
                {previewQuery.data.moment ? (
                  previewQuery.data.moment.text ? (
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed">
                      {previewQuery.data.moment.text}
                    </pre>
                  ) : (
                    <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                      No aligned log excerpts in this moment window.
                    </p>
                  )
                ) : (
                  <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                    No aligned log events are available for a moment preview yet.
                  </p>
                )}
              </section>

              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={previewQuery.isFetching}
                  onClick={() => void previewQuery.refetch()}
                >
                  <RefreshCw
                    className={cn("size-3.5", previewQuery.isFetching && "animate-spin")}
                    aria-hidden="true"
                  />
                  Refresh preview
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setPreviewOpen(false)}
                >
                  Close
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={pendingToken !== null}
        onOpenChange={(open) => {
          if (!open) setPendingToken(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingToken?.type === "revoke" ? "Revoke ingest token?" : "Rotate ingest token?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingToken?.type === "revoke"
                ? `Collectors using “${pendingToken?.token.label || "Unlabelled token"}” will stop working immediately. This cannot be undone.`
                : `“${pendingToken?.token.label || "Unlabelled token"}” will be revoked and a new token will be shown once. Keep the new token safe before closing it.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                void confirmTokenAction();
              }}
            >
              {pendingToken?.type === "revoke" ? "Revoke token" : "Rotate token"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function LogRow({
  event,
  links,
  issues,
  time,
  linking,
  onSeek,
  onSelectIssue,
  onCopy,
  onLink,
}: {
  event: LogViewEvent;
  links: { link: LogIssueLink; issue: FullIssue | undefined }[];
  issues: FullIssue[];
  time: number;
  linking: boolean;
  onSeek: (ms: number) => void;
  onSelectIssue: (issue: FullIssue) => void;
  onCopy: (event: LogViewEvent) => void;
  onLink: (issue: FullIssue, event: LogViewEvent) => void;
}) {
  const current = event.atMs !== null && Math.abs(time - event.atMs) < 1500;
  const timeLabel = event.atMs !== null ? formatTime(event.atMs) : "out of recording";
  return (
    <li className={cn("border-b px-1 py-2.5", current && "bg-accent/60")}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="w-24 shrink-0 pt-0.5">
          {event.atMs !== null ? (
            <button
              type="button"
              onClick={() => onSeek(event.atMs!)}
              className="cursor-pointer font-mono text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={`Seek to ${formatTime(event.atMs)}`}
              title={`Wall clock ${formatDateTime(event.ts)}`}
            >
              {formatTime(event.atMs)}
            </button>
          ) : (
            <div className="space-y-0.5">
              <Badge
                variant="outline"
                className={cn(
                  "px-1.5 py-0 text-[10px]",
                  event.timeStatus === "out_of_recording"
                    ? "border-amber-500/60 text-amber-700 dark:text-amber-400"
                    : "text-muted-foreground",
                )}
              >
                {event.timeStatus === "out_of_recording" ? "Out of recording" : "Unknown time"}
              </Badge>
              <div
                className="font-mono text-[10px] text-muted-foreground"
                title={`Wall clock ${formatDateTime(event.ts)}`}
              >
                {formatWallShort(event.ts)}
              </div>
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={cn("px-1.5 py-0 text-[10px] uppercase", LEVEL_BADGE[event.level])}
            >
              {event.level}
            </Badge>
            <span className="font-mono text-xs text-muted-foreground">{event.source}</span>
            <span
              className="font-mono text-[10px] text-muted-foreground/70"
              title={`Received ${formatDateTime(event.receivedAt)}`}
            >
              #{event.line}
            </span>
          </div>
          {event.atMs !== null ? (
            <button
              type="button"
              onClick={() => onSeek(event.atMs!)}
              className="block w-full cursor-pointer whitespace-pre-wrap break-words text-left font-mono text-xs leading-relaxed hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              aria-label={`Seek to ${formatTime(event.atMs)}: ${event.message.slice(0, 80)}`}
            >
              {event.message}
            </button>
          ) : (
            <p className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">
              {event.message}
            </p>
          )}
          {event.attrs && (
            <details className="text-xs">
              <summary className="cursor-pointer select-none text-muted-foreground">
                Attributes
              </summary>
              <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-muted/60 p-2 font-mono text-[11px]">
                {JSON.stringify(event.attrs, null, 2)}
              </pre>
            </details>
          )}
          {links.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Link2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {links.map(({ link, issue }) =>
                issue ? (
                  <button
                    key={link.id}
                    type="button"
                    onClick={() => onSelectIssue(issue)}
                    className="cursor-pointer rounded-full border px-2 py-0.5 text-xs underline-offset-4 hover:bg-accent hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                    title={`Open issue: ${issue.title}`}
                  >
                    {issue.title}
                  </button>
                ) : (
                  <span
                    key={link.id}
                    className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground"
                  >
                    Linked log
                  </span>
                ),
              )}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={`Copy log excerpt at ${timeLabel}`}
            title="Copy excerpt"
            onClick={() => onCopy(event)}
          >
            <Copy className="size-3.5" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label="Link log excerpt to issue"
                title={issues.length === 0 ? "Add an issue first" : "Link to issue"}
                disabled={issues.length === 0 || linking}
              >
                {linking ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Link2 className="size-3.5" />
                )}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-64 w-64 overflow-y-auto">
              {issues.map((issue) => (
                <DropdownMenuItem
                  key={issue.id}
                  onSelect={() => onLink(issue, event)}
                  className="cursor-pointer"
                >
                  <span className="min-w-0 flex-1 truncate">{issue.title}</span>
                  <span className="text-xs text-muted-foreground">{issue.severity}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </li>
  );
}
