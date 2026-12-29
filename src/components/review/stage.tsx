import { useRef, useState, type RefObject } from "react";
import { RegionBox } from "@/components/shot-image";
import type { Region } from "@/lib/domain";

/** The video, with an optional marked spot that can be drawn while adding an issue. */
export function Stage({
  video,
  src,
  region,
  drawing,
  onDraw,
  onTime,
  onReady,
  onExpired,
}: {
  video: RefObject<HTMLVideoElement | null>;
  src: string;
  region: Region | null;
  drawing: boolean;
  onDraw: (region: Region | null) => void;
  onTime: (ms: number) => void;
  onReady: () => void;
  onExpired: () => void;
}) {
  const [ratio, setRatio] = useState(16 / 9);
  const start = useRef<{ x: number; y: number } | null>(null);

  function point(event: React.PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return {
      x: clamp((event.clientX - box.left) / box.width),
      y: clamp((event.clientY - box.top) / box.height),
    };
  }

  return (
    <div className="rounded-lg bg-stage p-2">
      <div
        className="relative mx-auto"
        style={{ aspectRatio: ratio, width: `min(100%, calc(68vh * ${ratio}))` }}
      >
        <video
          ref={video}
          src={src}
          crossOrigin="anonymous"
          playsInline
          preload="metadata"
          controls={!drawing}
          aria-label="Recording"
          className="size-full"
          onLoadedMetadata={(event) => {
            const { videoWidth, videoHeight } = event.currentTarget;
            if (videoWidth && videoHeight) setRatio(videoWidth / videoHeight);
            onReady();
          }}
          onTimeUpdate={(event) => onTime(event.currentTarget.currentTime * 1000)}
          onSeeking={(event) => onTime(event.currentTarget.currentTime * 1000)}
          onError={onExpired}
        />
        {drawing && (
          <div
            className="absolute inset-0 cursor-crosshair touch-none"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              start.current = point(event);
              onDraw(null);
            }}
            onPointerMove={(event) => {
              if (!start.current) return;
              const end = point(event);
              const from = start.current;
              onDraw({
                x: Math.min(from.x, end.x),
                y: Math.min(from.y, end.y),
                w: Math.abs(end.x - from.x),
                h: Math.abs(end.y - from.y),
              });
            }}
            onPointerUp={() => {
              start.current = null;
            }}
          />
        )}
        {region && <RegionBox region={region} />}
      </div>
    </div>
  );
}
