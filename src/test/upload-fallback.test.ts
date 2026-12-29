// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  interface Options {
    onProgress?: (sent: number, total: number) => void;
    onSuccess?: (payload: unknown) => void;
    onError?: (error: unknown) => void;
  }
  class MockUpload {
    file: Blob;
    options: Options;
    start: ReturnType<typeof vi.fn>;
    findPreviousUploads: ReturnType<typeof vi.fn>;
    resumeFromPreviousUpload: ReturnType<typeof vi.fn>;
    constructor(file: Blob, options: Options) {
      this.file = file;
      this.options = options;
      this.start = vi.fn(() => onStart(this));
      this.findPreviousUploads = vi.fn(async () => previousUploads);
      this.resumeFromPreviousUpload = vi.fn();
      instances.push(this);
    }
  }
  const instances: MockUpload[] = [];
  let previousUploads: unknown[] = [];
  let onStart: (upload: MockUpload) => void = () => undefined;
  return {
    MockUpload,
    instances,
    setPreviousUploads(value: unknown[]) {
      previousUploads = value;
    },
    setOnStart(handler: (upload: MockUpload) => void) {
      onStart = handler;
    },
  };
});

vi.mock("tus-js-client", () => ({ Upload: mocks.MockUpload }));

import { uploadResumable } from "@/lib/recorder/upload";

const PATH = "11111111-2222-4333-8444-555555555555/media/video.webm";
const file = new Blob(["hello world"], { type: "video/webm" });
const fingerprint = `snag:${PATH}:${file.size}`;
const storageKey = `tus::${fingerprint}::1`;

const previous = (uploadUrl: string | null) => ({
  urlStorageKey: storageKey,
  uploadUrl,
  size: file.size,
  metadata: {},
  creationTime: new Date().toISOString(),
  parallelUploadUrls: null,
});

const tusError = (status: number) =>
  Object.assign(new Error(`tus: upload failed with ${status}`), {
    originalResponse: { getStatus: () => status },
  });

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      get length() {
        return map.size;
      },
      key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
      clear: () => map.clear(),
    },
  };
}

function headFetch() {
  let calls = 0;
  return vi.fn(async () => {
    calls++;
    if (calls === 1) return new Response(null, { status: 404 });
    return new Response(null, {
      status: 200,
      headers: { "content-length": String(file.size) },
    });
  });
}

let storage: ReturnType<typeof memoryStorage>;

beforeEach(() => {
  storage = memoryStorage();
  vi.stubGlobal("localStorage", storage.storage);
  vi.stubGlobal("window", { location: { origin: "https://snag.test" } });
  mocks.instances.length = 0;
  mocks.setPreviousUploads([]);
  mocks.setOnStart(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resumable upload stale TUS fallback", () => {
  it("clears a stored fingerprint and starts a fresh upload after a 404 resume", async () => {
    storage.map.set(storageKey, JSON.stringify(previous("https://snag.test/files/stale")));
    mocks.setPreviousUploads([previous("https://snag.test/files/stale")]);
    const fetchMock = headFetch();
    vi.stubGlobal("fetch", fetchMock);
    const onStart = vi.fn((upload: (typeof mocks.instances)[number]) => {
      if (upload.resumeFromPreviousUpload.mock.calls.length > 0) {
        upload.options.onError?.(tusError(404));
        return;
      }
      upload.options.onProgress?.(file.size, file.size);
      upload.options.onSuccess?.({});
    });
    mocks.setOnStart(onStart);

    const progress: number[] = [];
    await uploadResumable(file, PATH, "video/webm", (fraction) => progress.push(fraction));

    expect(mocks.instances).toHaveLength(2);
    expect(mocks.instances[0]?.resumeFromPreviousUpload).toHaveBeenCalledTimes(1);
    expect(mocks.instances[1]?.resumeFromPreviousUpload).not.toHaveBeenCalled();
    expect(mocks.instances[1]?.findPreviousUploads).not.toHaveBeenCalled();
    expect(storage.map.size).toBe(0);
    expect(progress).toContain(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("restarts once when a fresh upload returns 410, and succeeds", async () => {
    mocks.setPreviousUploads([]);
    vi.stubGlobal("fetch", headFetch());
    mocks.setOnStart((upload) => {
      if (mocks.instances[0] === upload) {
        upload.options.onError?.(tusError(410));
        return;
      }
      upload.options.onSuccess?.({});
    });

    await uploadResumable(file, PATH, "video/webm", () => undefined);
    expect(mocks.instances).toHaveLength(2);
    expect(mocks.instances[0]?.resumeFromPreviousUpload).not.toHaveBeenCalled();
  });

  it("does not loop when the fresh upload also fails with 410", async () => {
    mocks.setPreviousUploads([]);
    vi.stubGlobal("fetch", headFetch());
    mocks.setOnStart((upload) => upload.options.onError?.(tusError(410)));

    await expect(uploadResumable(file, PATH, "video/webm", () => undefined)).rejects.toThrow();
    expect(mocks.instances).toHaveLength(2);
  });

  it("ignores a stored entry without an upload URL and starts fresh", async () => {
    storage.map.set(storageKey, JSON.stringify(previous(null)));
    mocks.setPreviousUploads([previous(null)]);
    vi.stubGlobal("fetch", headFetch());
    mocks.setOnStart((upload) => upload.options.onSuccess?.({}));

    await uploadResumable(file, PATH, "video/webm", () => undefined);
    expect(mocks.instances).toHaveLength(1);
    expect(mocks.instances[0]?.resumeFromPreviousUpload).not.toHaveBeenCalled();
    expect(storage.map.size).toBe(0);
  });

  it("surfaces a 401 on the stored-size check as an auth error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await expect(uploadResumable(file, PATH, "video/webm", () => undefined)).rejects.toMatchObject({
      status: 401,
      message: "Sign in again to sync.",
    });
  });
});
