import { formatTime, type FullIssue, type Marker, type Question } from "@/lib/domain";
import type { LogTick } from "@/lib/log-query";
import { occasions } from "@/lib/report/issue-text";
import { cn } from "@/lib/utils";

const PIN_COLORS: Record<string, string> = {
  picture: "bg-picture",
  speech: "bg-speech",
  user: "bg-manual",
};

export function Timeline({
  duration,
  time,
  issues,
  markers,
  questions,
  selectedId,
  onSeek,
  onSelectIssue,
  logTicks = [],
  showLogTicks = true,
  onToggleLogTicks,
}: {
  duration: number;
  time: number;
  issues: FullIssue[];
  markers: Marker[];
  questions: Question[];
  selectedId: string | undefined;
  onSeek: (ms: number) => void;
  onSelectIssue: (issue: FullIssue, atMs: number) => void;
  logTicks?: LogTick[];
  showLogTicks?: boolean;
  onToggleLogTicks?: () => void;
}) {
  const place = (ms: number) => ({
    left: `${Math.min(100, (ms / Math.max(1, duration)) * 100)}%`,
  });
  const visibleTicks = logTicks.filter((tick) => tick.atMs <= Math.max(1, duration));
  const errorTicks = visibleTicks.filter((tick) => tick.level === "error").length;
  const warnTicks = visibleTicks.filter((tick) => tick.level === "warn").length;
  const shortMessage = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
  };
  return (
    <div className="space-y-2">
      <div className="relative h-14">
        <div className="absolute inset-x-0 top-7 h-1.5 rounded-full bg-secondary">
          <div
            className="h-full rounded-full bg-foreground"
            style={{ width: `${Math.min(100, (time / Math.max(1, duration)) * 100)}%` }}
          />
        </div>
        <input
          type="range"
          aria-label="Position in the recording"
          aria-valuetext={formatTime(time)}
          min={0}
          max={duration}
          step={100}
          value={Math.min(time, duration)}
          onChange={(event) => onSeek(Number(event.target.value))}
          className="absolute inset-x-0 top-5 h-6 w-full cursor-pointer appearance-none bg-transparent focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-card [&::-webkit-slider-thumb]:bg-foreground"
        />
        {markers.map((marker) => (
          <button
            key={marker.id}
            type="button"
            aria-label={`Marked moment at ${formatTime(marker.at_ms)}`}
            title={`Marked moment, ${formatTime(marker.at_ms)}`}
            onClick={() => onSeek(marker.at_ms)}
            style={place(marker.at_ms)}
            className="absolute top-0 h-5 w-2 -translate-x-1/2 cursor-pointer bg-foreground/70 [clip-path:polygon(0_0,100%_0,100%_100%,50%_70%,0_100%)]"
          />
        ))}
        {questions.map((question) => (
          <button
            key={question.id}
            type="button"
            aria-label={`Open question at ${formatTime(question.at_ms)}`}
            title={question.question}
            onClick={() => onSeek(question.at_ms)}
            style={place(question.at_ms)}
            className="absolute top-0.5 size-4 -translate-x-1/2 cursor-pointer rounded-full border bg-card text-[10px] font-semibold leading-none"
          >
            ?
          </button>
        ))}
        {issues.flatMap((issue) =>
          occasions(issue).map((item) => (
            <button
              key={item.id}
              type="button"
              aria-label={`Issue at ${formatTime(item.atMs)}: ${issue.title}`}
              title={issue.title}
              onClick={() => onSelectIssue(issue, item.atMs)}
              style={place(item.atMs)}
              className={cn(
                "absolute top-1 size-3.5 -translate-x-1/2 cursor-pointer rounded-full ring-2 ring-card",
                PIN_COLORS[item.source] ?? "bg-foreground",
                issue.id === selectedId && "z-10 scale-140 ring-foreground",
              )}
            />
          )),
        )}
        {showLogTicks &&
          visibleTicks.map((tick) => (
            <button
              key={tick.eventId}
              type="button"
              tabIndex={-1}
              aria-label={`${tick.level === "error" ? "Error" : "Warning"} log at ${formatTime(tick.atMs)}: ${shortMessage(tick.message)}`}
              title={`${tick.level === "error" ? "Error" : "Warning"} log at ${formatTime(tick.atMs)} — ${shortMessage(tick.message)}`}
              onClick={() => onSeek(tick.atMs)}
              style={place(tick.atMs)}
              className="absolute top-11 flex h-3 w-3 -translate-x-1/2 cursor-pointer items-center justify-center focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span
                className={cn(
                  "block h-3 w-1 rounded-full transition-transform hover:scale-y-125",
                  tick.level === "error" ? "bg-destructive" : "bg-amber-500",
                )}
              />
            </button>
          ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground">
        <span className="font-mono text-foreground tabular-nums">
          {formatTime(time)} / {formatTime(duration)}
        </span>
        <Legend color="bg-picture" label="Spotted by AI" />
        <Legend color="bg-speech" label="From what you said" />
        <Legend color="bg-manual" label="Added by you" />
        {visibleTicks.length > 0 && onToggleLogTicks && (
          <button
            type="button"
            onClick={onToggleLogTicks}
            aria-pressed={showLogTicks}
            title={
              showLogTicks ? "Hide log error and warning ticks" : "Show log error and warning ticks"
            }
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            <span className={cn("inline-flex items-center gap-1", !showLogTicks && "opacity-30")}>
              {errorTicks > 0 && <span className="size-2 rounded-full bg-destructive" />}
              {warnTicks > 0 && (
                <span
                  className={cn("size-2 rounded-full bg-amber-500", errorTicks === 0 && "ml-0")}
                />
              )}
              {errorTicks === 0 && warnTicks === 0 && (
                <span className="size-2 rounded-full bg-muted-foreground/40" />
              )}
            </span>
            <span className={cn(!showLogTicks && "line-through")}>
              Logs ({errorTicks} {errorTicks === 1 ? "error" : "errors"}
              {warnTicks > 0 ? `, ${warnTicks} warn` : ""})
            </span>
          </button>
        )}
      </div>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn("size-2 rounded-full", color)} />
      {label}
    </span>
  );
}
