import type { Region } from "@/lib/domain";
import { cn } from "@/lib/utils";

/** Direct app URL for a private screenshot; the session cookie authorises it. */
export function fileUrl(path: string): string {
  return `/api/files/${path}`;
}

/** A private screenshot with the spot marked; `zoom` shows only the area around that spot. */
export function ShotImage({
  path,
  region,
  zoom = false,
  className,
}: {
  path: string;
  region: Region | null;
  zoom?: boolean;
  className?: string;
}) {
  const focus = zoom && region ? around(region) : { x: 0, y: 0, scale: 1 };
  return (
    <div className={cn("relative overflow-hidden rounded-md border bg-stage", className)}>
      <div
        className="relative origin-top-left"
        style={{
          transform: `scale(${focus.scale}) translate(${-focus.x * 100}%, ${-focus.y * 100}%)`,
        }}
      >
        <img
          src={fileUrl(path)}
          alt={region ? "Screen with the reported spot marked" : "Screen at this moment"}
          className="block w-full"
        />
        {region && <RegionBox region={region} />}
      </div>
    </div>
  );
}

function around(region: Region) {
  const size = Math.min(1, Math.max(region.w, region.h, 0.18) * 2);
  const limit = (value: number) => Math.max(0, Math.min(1 - size, value));
  return {
    x: limit(region.x + region.w / 2 - size / 2),
    y: limit(region.y + region.h / 2 - size / 2),
    scale: 1 / size,
  };
}

export function RegionBox({ region }: { region: Region }) {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute outline-2 outline-offset-2 outline-speech"
      style={{
        left: `${region.x * 100}%`,
        top: `${region.y * 100}%`,
        width: `${region.w * 100}%`,
        height: `${region.h * 100}%`,
      }}
    />
  );
}
