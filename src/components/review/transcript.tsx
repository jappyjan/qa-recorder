import { Search } from "lucide-react";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { formatTime, type Segment } from "@/lib/domain";
import { cn } from "@/lib/utils";

export function Transcript({
  segments,
  time,
  onSeek,
}: {
  segments: Segment[];
  time: number;
  onSeek: (ms: number) => void;
}) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const shown = needle
    ? segments.filter((segment) => segment.text.toLowerCase().includes(needle))
    : segments;
  return (
    <section aria-label="Transcript" className="space-y-3">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-lg font-semibold tracking-tight">What you said</h2>
        <div className="relative w-56">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            type="search"
            aria-label="Search the transcript"
            placeholder="Search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="pl-8"
          />
        </div>
      </div>
      {shown.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">
          {needle ? "Nothing you said matches that." : "No speech was transcribed in this session."}
        </p>
      ) : (
        <ol className="max-h-96 overflow-y-auto border-y">
          {shown.map((segment) => (
            <li key={segment.id}>
              <button
                type="button"
                onClick={() => onSeek(segment.start_ms)}
                className={cn(
                  "grid w-full cursor-pointer grid-cols-[4rem_minmax(0,1fr)] gap-2 px-2 py-2 text-left hover:bg-accent",
                  time >= segment.start_ms && time < segment.end_ms && "bg-accent",
                )}
              >
                <span className="font-mono text-xs leading-6 text-muted-foreground">
                  {formatTime(segment.start_ms)}
                </span>
                <span>{segment.text}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
