import { describe, expect, it } from "vitest";
import { deviceTrackId, safeTrackId } from "@/lib/recorder/track-id";
import { parseRecordingPath } from "@/lib/storage.server";

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

describe("recording track ids", () => {
  it("turns arbitrary device ids into stable storage-safe track ids", () => {
    for (const deviceId of ["", "default", "micro phone/../üñîcode:??", "a".repeat(500)]) {
      const id = deviceTrackId(deviceId);
      expect(id).toMatch(/^input-[0-9a-f]{8}$/);
      expect(id).toMatch(SAFE);
      expect(deviceTrackId(deviceId)).toBe(id);
    }
    expect(deviceTrackId("device-a")).not.toBe(deviceTrackId("device-b"));
  });

  it("sanitises existing track ids used as media file names", () => {
    for (const raw of ["input-1", "voice", "../../etc/passwd", "a b/c", "ü", "---"]) {
      const id = safeTrackId(raw);
      expect(id).toMatch(SAFE);
      expect(
        parseRecordingPath(`11111111-2222-4333-8444-555555555555/media/${id}.webm`),
      ).not.toBeNull();
    }
    expect(safeTrackId("input-1")).toBe("input-1");
    expect(safeTrackId("voice")).toBe("voice");
  });
});
