import { cn } from "@/lib/utils";

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={cn("size-7", className)}>
      <rect width="32" height="32" rx="7" className="fill-primary" />
      <path
        d="M8 13V8h5M24 19v5h-5"
        fill="none"
        className="stroke-primary-foreground"
        strokeWidth="2.6"
        strokeLinecap="square"
      />
      <circle cx="16" cy="16" r="5" className="fill-record" />
    </svg>
  );
}

/** `compact` leaves only the mark on phones, for headers that hold more buttons. */
export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="inline-flex items-center gap-2.5 text-lg font-semibold tracking-tight">
      <BrandMark />
      <span className={cn(compact && "max-sm:hidden")}>Snag</span>
    </span>
  );
}
