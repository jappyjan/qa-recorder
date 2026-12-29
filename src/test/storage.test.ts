// @vitest-environment node
import { access, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSessionCookieForTest } from "./test-helpers";
import { handleFileApi, sweepExpiredTusUploads } from "@/lib/files.server";
import {
  listRecordingFolder,
  parseRecordingPath,
  receiveRecordingFile,
  recordingsDir,
  removeRecordingFile,
  removeSessionDirectory,
  resolveRecordingPath,
  serveRecordingFile,
  statRecordingFile,
  writeRecordingFile,
} from "@/lib/storage.server";

const SESSION = "11111111-2222-4333-8444-555555555555";
let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "snag-storage-test-"));
  process.env["RECORDINGS_DIR"] = root;
  process.env["SESSION_SECRET"] = "storage-test-secret-0123456789abcdef";
  process.env["APP_URL"] = "http://localhost:3000";
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  delete process.env["RECORDINGS_DIR"];
});

describe("recording paths", () => {
  it("accepts only <uuid>/(parts|media|shots)/<safe name>", () => {
    expect(parseRecordingPath(`${SESSION}/media/video.webm`)).toEqual({
      sessionId: SESSION,
      folder: "media",
      name: "video.webm",
    });
    expect(parseRecordingPath(`${SESSION}/shots/${"a".repeat(36)}.jpg`)).not.toBeNull();
    for (const bad of [
      "",
      "not-a-session/media/a.webm",
      `${SESSION}/other/a.webm`,
      `${SESSION}/media/../a.webm`,
      `${SESSION}/media/../../etc/passwd`,
      `${SESSION}/media/.hidden`,
      `${SESSION}/media/a/b.webm`,
      `/etc/passwd`,
      `${SESSION}/media/`,
      `${SESSION}/media/a.webm/`,
      `${SESSION}/media/a b.webm`,
      `ABCDEFAB-2222-4333-8444-555555555555/media/a.webm`,
    ]) {
      expect(parseRecordingPath(bad), bad).toBeNull();
    }
  });

  it("resolves files inside RECORDINGS_DIR and refuses escapes", () => {
    const resolved = resolveRecordingPath(`${SESSION}/media/video.webm`);
    expect(resolved?.file).toBe(join(recordingsDir(), SESSION, "media", "video.webm"));
    expect(resolveRecordingPath(`${SESSION}/media/../../x`)).toBeNull();
  });
});

describe("local session files", () => {
  it("writes, stats, lists and reads a file with Range support", async () => {
    const path = `${SESSION}/shots/shot.jpg`;
    await writeRecordingFile(path, new TextEncoder().encode("0123456789"));
    expect(await statRecordingFile(path)).toBe(10);
    expect(await listRecordingFolder(SESSION, "shots")).toEqual([path]);
    expect(await listRecordingFolder(SESSION, "media")).toEqual([]);

    const base = "http://localhost:3000/api/files/";
    const full = await serveRecordingFile(new Request(base + path), path, null);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("image/jpeg");
    expect(full.headers.get("accept-ranges")).toBe("bytes");
    expect(full.headers.get("content-disposition")).toBe("inline");
    expect(await full.text()).toBe("0123456789");

    const range = await serveRecordingFile(
      new Request(base + path, { headers: { range: "bytes=2-5" } }),
      path,
      null,
    );
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(range.headers.get("content-length")).toBe("4");
    expect(await range.text()).toBe("2345");

    const suffix = await serveRecordingFile(
      new Request(base + path, { headers: { range: "bytes=-3" } }),
      path,
      null,
    );
    expect(suffix.status).toBe(206);
    expect(await suffix.text()).toBe("789");

    const badRange = await serveRecordingFile(
      new Request(base + path, { headers: { range: "bytes=50-60" } }),
      path,
      null,
    );
    expect(badRange.status).toBe(416);
    expect(badRange.headers.get("content-range")).toBe("bytes */10");

    const head = await serveRecordingFile(new Request(base + path, { method: "HEAD" }), path, null);
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("10");
    expect(await head.text()).toBe("");

    const download = await serveRecordingFile(
      new Request(base + path + "?download=my%20shot.jpg"),
      path,
      "my shot.jpg",
    );
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(download.headers.get("content-disposition")).toContain("my%20shot.jpg");

    const missing = await serveRecordingFile(new Request(base), `${SESSION}/shots/nope.jpg`, null);
    expect(missing.status).toBe(404);
  });

  it("answers 416 for any Range on an empty file and serves the empty file without Range", async () => {
    const path = `${SESSION}/shots/empty.jpg`;
    await writeRecordingFile(path, new Uint8Array());
    const base = "http://localhost:3000/api/files/";
    const ranged = await serveRecordingFile(
      new Request(base + path, { headers: { range: "bytes=0-0" } }),
      path,
      null,
    );
    expect(ranged.status).toBe(416);
    expect(ranged.headers.get("content-range")).toBe("bytes */0");
    const suffix = await serveRecordingFile(
      new Request(base + path, { headers: { range: "bytes=-1" } }),
      path,
      null,
    );
    expect(suffix.status).toBe(416);
    const full = await serveRecordingFile(new Request(base + path), path, null);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("0");
    expect(await full.text()).toBe("");
  });

  it("refuses symlinks under RECORDINGS_DIR for reads and writes", async () => {
    const outside = join(root, "..", `snag-outside-${Date.now()}.txt`);
    await writeFile(outside, "outside secret");
    const path = `${SESSION}/shots/link.jpg`;
    const linkPath = join(root, SESSION, "shots", "link.jpg");
    await mkdir(join(root, SESSION, "shots"), { recursive: true });
    await symlink(outside, linkPath);
    try {
      expect(await statRecordingFile(path)).toBeNull();
      expect(await listRecordingFolder(SESSION, "shots")).not.toContain(path);
      const served = await serveRecordingFile(
        new Request(`http://localhost:3000/api/files/${path}`),
        path,
        null,
      );
      expect(served.status).toBe(404);
      await expect(writeRecordingFile(path, "overwrite")).rejects.toThrow(/Symbolic links/);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("payload"));
          controller.close();
        },
      });
      await expect(receiveRecordingFile(path, body)).rejects.toMatchObject({ status: 403 });
      expect(await (await import("node:fs/promises")).readFile(outside, "utf8")).toBe(
        "outside secret",
      );
    } finally {
      await unlink(linkPath).catch(() => undefined);
      await unlink(outside).catch(() => undefined);
    }
  });

  it("expires abandoned TUS uploads after the expiration period and keeps fresh ones", async () => {
    const dir = join(root, ".tus");
    await mkdir(dir, { recursive: true });
    const meta = (id: string, created: Date) =>
      JSON.stringify({
        id,
        size: 100,
        offset: 0,
        metadata: { objectName: `${SESSION}/media/${id}.webm` },
        creation_date: created.toISOString(),
      });
    const oldId = "expired-upload";
    const freshId = "fresh-upload";
    await writeFile(join(dir, oldId), "abc");
    await writeFile(
      join(dir, `${oldId}.json`),
      meta(oldId, new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)),
    );
    await writeFile(join(dir, freshId), "xyz");
    await writeFile(join(dir, `${freshId}.json`), meta(freshId, new Date()));

    const removed = await sweepExpiredTusUploads();
    expect(removed).toBeGreaterThanOrEqual(1);
    await expect(access(join(dir, oldId))).rejects.toThrow();
    await expect(access(join(dir, `${oldId}.json`))).rejects.toThrow();
    await expect(access(join(dir, freshId))).resolves.toBeUndefined();
    await expect(access(join(dir, `${freshId}.json`))).resolves.toBeUndefined();
    await unlink(join(dir, freshId));
    await unlink(join(dir, `${freshId}.json`));
  });

  it("streams a request body into a file and removes files/folders", async () => {
    const path = `${SESSION}/parts/000001.webm`;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("piece-one-"));
        controller.enqueue(new TextEncoder().encode("piece-two"));
        controller.close();
      },
    });
    const size = await receiveRecordingFile(path, body);
    expect(size).toBe(19);
    expect(await statRecordingFile(path)).toBe(19);

    await removeRecordingFile(path);
    expect(await statRecordingFile(path)).toBeNull();

    await writeRecordingFile(`${SESSION}/media/a.webm`, "abc");
    await removeSessionDirectory(SESSION);
    expect(await listRecordingFolder(SESSION, "media")).toEqual([]);
  });
});

describe("file API authorisation", () => {
  it("rejects unauthenticated requests and malformed paths", async () => {
    const url = new URL(`http://localhost:3000/api/files/${SESSION}/shots/a.jpg`);
    const unauth = await handleFileApi(new Request(url), url);
    expect(unauth.status).toBe(401);

    const cookie = await createSessionCookieForTest("user-a", "a@example.com");
    const badUrl = new URL(`http://localhost:3000/api/files/${SESSION}/shots/..%2Fescape`);
    const bad = await handleFileApi(new Request(badUrl, { headers: { cookie } }), badUrl);
    expect(bad.status).toBe(400);

    const badSession = new URL("http://localhost:3000/api/files/nope/shots/a.jpg");
    const rejected = await handleFileApi(
      new Request(badSession, { headers: { cookie } }),
      badSession,
    );
    expect(rejected.status).toBe(400);
  });
});
