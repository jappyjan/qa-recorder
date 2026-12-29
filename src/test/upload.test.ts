// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadResumable } from "@/lib/recorder/upload";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resumable upload retry", () => {
  it("skips a fresh TUS upload when the finished file is already in place after a lost response", async () => {
    const file = new Blob(["hello world"], { type: "video/webm" });
    const fetchMock = vi.fn(
      async () =>
        new Response(null, { status: 200, headers: { "content-length": String(file.size) } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const progress: number[] = [];
    await uploadResumable(
      file,
      "11111111-2222-4333-8444-555555555555/media/video.webm",
      "video/webm",
      (fraction) => progress.push(fraction),
    );
    expect(progress).toEqual([1]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/files/11111111-2222-4333-8444-555555555555/media/video.webm");
    expect(init.method).toBe("HEAD");
  });

  it("does not treat a different-sized existing file as complete", async () => {
    const file = new Blob(["hello world"], { type: "video/webm" });
    const fetchMock = vi.fn(
      async () => new Response(null, { status: 200, headers: { "content-length": "3" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    // Without a browser Upload target this proceeds to construct tus-js-client, which
    // needs a window/location; the pre-check mismatch is what we assert here.
    await expect(
      uploadResumable(
        file,
        "11111111-2222-4333-8444-555555555555/media/video.webm",
        "video/webm",
        () => undefined,
      ),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
