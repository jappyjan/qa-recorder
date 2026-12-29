import { SEVERITIES } from "@/lib/domain";
import { cn } from "@/lib/utils";

/** Severity as signal bars, readable without relying on color. */
export function SeverityBars({ severity }: { severity: string }) {
  const filled = SEVERITIES.length - SEVERITIES.findIndex((item) => item === severity);
  return (
    <span
      className="inline-flex h-3.5 items-end gap-0.5"
      role="img"
      aria-label={`${severity} severity`}
    >
      {[1, 2, 3, 4].map((bar) => (
        <span
          key={bar}
          className={cn("w-1 rounded-[1px]", bar <= filled ? "bg-foreground" : "bg-foreground/20")}
          style={{ height: `${bar * 25}%` }}
        />
      ))}
    </span>
  );
}
