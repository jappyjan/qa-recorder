import { Button } from "@/components/ui/button";
import { formatTime, type FullIssue, type Sighting } from "@/lib/domain";
import { occasionLabel, occasions } from "@/lib/report/issue-text";

/** Every moment an issue was said or seen; each one jumps to its place in the recording. */
export function Occasions({
  issue,
  onSeek,
  onSeparate,
}: {
  issue: FullIssue;
  onSeek: (ms: number) => void;
  onSeparate: (sighting: Sighting) => void;
}) {
  const items = occasions(issue);
  if (items.length === 1 && !items[0]?.text) return null;
  return (
    <section aria-label="In the recording" className="border-y">
      <ol>
        {items.map((item) => {
          const sighting = issue.sightings.find((other) => other.id === item.id);
          return (
            <li key={item.id} className="flex items-start border-b last:border-0">
              <button
                type="button"
                onClick={() => onSeek(item.atMs)}
                className="grid min-w-0 flex-1 cursor-pointer grid-cols-[3.5rem_minmax(0,1fr)] gap-2 px-1 py-2 text-left text-sm hover:bg-accent"
              >
                <span className="font-mono text-xs leading-5 text-muted-foreground">
                  {formatTime(item.atMs)}
                </span>
                <span className="whitespace-pre-line">
                  <span className="font-medium">{occasionLabel(item.source)}</span>
                  {item.text && <span className="block text-muted-foreground">{item.text}</span>}
                </span>
              </button>
              {sighting && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="mt-0.5"
                  title="Make this its own issue"
                  onClick={() => onSeparate(sighting)}
                >
                  Separate
                </Button>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
