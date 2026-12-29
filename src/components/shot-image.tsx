import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { BUCKET, type Region } from "@/lib/domain";
import { cn } from "@/lib/utils";

const HOUR = 3600;

export async function signedUrl(path: string, seconds = 6 * HOUR): Promise<string> {
  const { data, error } = await supabase.storage.from(BUCKET).createSignedUrl(path, seconds);
  if (error) throw error;
  return data.signedUrl;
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
  const { data: url, isError } = useQuery({
    queryKey: ["shot", path],
    queryFn: () => signedUrl(path),
    staleTime: 5 * HOUR * 1000,
  });
  const focus = zoom && region ? around(region) : { x: 0, y: 0, scale: 1 };
  return (
    <div className={cn("relative overflow-hidden rounded-md border bg-stage", className)}>
      {isError && (
        <p className="p-3 text-xs text-stage-foreground">The screenshot could not be loaded.</p>
      )}
      {!url && !isError && <div className="aspect-video" />}
      {url && (
        <div
          className="relative origin-top-left"
          style={{
            transform: `scale(${focus.scale}) translate(${-focus.x * 100}%, ${-focus.y * 100}%)`,
          }}
        >
          <img
            src={url}
            alt={region ? "Screen with the reported spot marked" : "Screen at this moment"}
            className="block w-full"
          />
          {region && <RegionBox region={region} />}
        </div>
      )}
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
