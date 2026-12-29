import { useEffect, useRef } from "react";

export function LevelMeter({ read, label }: { read: () => number; label: string }) {
  const bar = useRef<HTMLSpanElement>(null);
  const latestRead = useRef(read);
  useEffect(() => {
    latestRead.current = read;
  });
  useEffect(() => {
    let shown = 0;
    const timer = setInterval(() => {
      shown = Math.max(latestRead.current(), shown * 0.8);
      if (bar.current) bar.current.style.transform = `scaleX(${shown.toFixed(3)})`;
    }, 80);
    return () => clearInterval(timer);
  }, []);
  return (
    <span
      role="img"
      aria-label={`${label} level`}
      className="block h-1.5 w-full overflow-hidden rounded-full bg-secondary"
    >
      <span ref={bar} className="block h-full origin-left scale-x-0 bg-manual" />
    </span>
  );
}
