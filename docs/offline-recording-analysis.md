# Offline recording and reload resilience — current behaviour and options

Read-only investigation of Snag (`/Users/jappy/code/jappyjan/snag`) as of 2026-12-29.
Question from the owner: what happens on reload or loss of internet today, and how far
can we go toward "keep everything in the browser until upload is feasible, record fully
offline, and let upload + AI analysis catch up automatically"?

All file references are relative to the repo root.

---

## 1. Current client persistence

### 1.1 IndexedDB (`src/lib/recorder/local-store.ts`)

One database, `snag`, schema version 1, opened lazily (`local-store.ts:44-63`):

| Store | Key | Indexes | Contents |
| --- | --- | --- | --- |
| `recordings` | `sessionId` | — | `LocalRecording`: `sessionId`, `title`, `startedAt`, `tracks[]` (`id`, `kind: video|audio`, `label`) (`local-store.ts:9-14`, written at `local-store.ts:85-86`) |
| `pieces` | `[sessionId, track, seq]` | — | `{ sessionId, track, seq, data: Blob }` — raw `MediaRecorder` chunks (`local-store.ts:16-21`, `local-store.ts:80-83`, `local-store.ts:94-101`) |
| `jobs` | autoIncrement `id` | `sessionId` | Failed/unfinished AI jobs: picture (`atMs`, `full`, `crop`, `cropRegion`) or speech (`startMs`, `endMs`, `audio`, `full`, `transcribed`) (`local-store.ts:23-42`, `local-store.ts:108-120`) |

There is no outbox/mutation queue, no session-details/brief/language storage, no
"last uploaded" / status field, no upload URL persistence in IndexedDB, and no
cache of session bundles for offline review. `listRecordings()` exists
(`local-store.ts:91-92`) but is **never called anywhere in the app** — no code
scans IndexedDB on load to recover unfinished recordings.

### 1.2 localStorage / sessionStorage

- `localStorage["snag-recorder"]` only remembers setup preferences: `{ language, spoken, voice }` (`src/components/recorder/setup-form.tsx:22`, `:32-39`, `:125-136`).
- `tus-js-client` stores its resumable-upload URL in `localStorage` under keys `tus::<fingerprint>::<id>` (default browser URL storage in `node_modules/tus-js-client/lib/browser/urlStorage.js`). Fingerprint is `snag:${path}:${file.size}` (`src/lib/recorder/upload.ts:40`), so it quietly survives reloads in the same browser profile — unless `removeFingerprintOnSuccess` removed it (`upload.ts:35`) or the user cleared site data.
- No `sessionStorage` usage anywhere.

### 1.3 Capture / MediaRecorder lifecycle (`src/lib/recorder/controller.ts`)

- Capture needs Chromium-only APIs: `MediaStreamTrackProcessor` + `getDisplayMedia` (`controller.ts:67-72`). The setup UI explicitly says "Use Chrome or Edge on a computer" (`src/routes/_authenticated/record.tsx:157-166`).
- Screen video + system/app audio from `getDisplayMedia` (`controller.ts:124-156`); microphone / extra inputs through `getUserMedia` and an `AudioContext` mixing graph (`controller.ts:165-180`, `:365-395`).
- Speech detection runs locally in the page (AudioWorklet `public/pcm-tap.js`, `SpeechDetector` in `src/lib/recorder/speech.ts`, wired at `controller.ts:486-521`). Picture change detection runs in a Web Worker (`src/lib/recorder/frame-worker.ts`, started at `controller.ts:451-475`).
- On `start()` (`controller.ts:198-242`):
  1. Requires online: awaits `createSession` server function **before** anything is recorded (`controller.ts:203-210`, `src/lib/session.functions.ts:123-144`).
  2. Builds tracks: `video` (picture + mixed audio) plus one audio track per source (`controller.ts:212-221`).
  3. Writes `LocalRecording` metadata to IndexedDB (`controller.ts:222-227`).
  4. Creates one `MediaRecorder` per track (`controller.ts:401-445`): WebM VP9/opus video at 2.5 Mbps with 3 s keyframe interval, or WebM opus audio at 96 kbps; `recorder.start(PIECE_MS)` with `PIECE_MS = 5000` (`controller.ts:14`, `:232-234`).
  5. Every `dataavailable` (nominally every 5 s, plus final chunk on stop) becomes an IndexedDB `savePiece` queued sequentially on `this.writes` (`controller.ts:415-427`). Non-zero chunks only; if `savePiece` rejects, a one-off infinite toast warns "This browser is running out of space…" and recording **continues** (`controller.ts:419-426`).
  6. For the **video** track only, each piece is also PUT to `/api/files/<sessionId>/parts/<seq padded 6>.webm` as a server-side backup, queued on `this.backups`; failures are only `console.warn`ed and never retried (`controller.ts:430-442`). Audio tracks are **not** backed up to the server.
  7. Pause/resume pauses/resumes the same `MediaRecorder` instances and the in-memory `RecordingClock` (`controller.ts:244-259`, `src/lib/recorder/clock.ts`).
- Stop (`controller.ts:278-307`): flushes speech, stops all recorders and waits for their final `stop` event (final piece written to IndexedDB), releases devices/worker (`controller.ts:343-358`), awaits local piece writes, best-effort sets server status `processing`, then calls `save()`.
- `save()` (`controller.ts:310-327`): awaits the (already settling) backup PUTs, then `finaliseRecording()`. On failure the phase becomes `save-failed` with the message "It is still safe in this browser" (`record.tsx:107-116`). On success it finishes AI jobs/summary and navigates to review.
- In-memory only (lost on reload/crash): `RecorderController` state, `RecordingClock`, live `MediaRecorder`s/streams, `SpeechDetector` buffer, `AiPipeline` queue/backoff timers, frame worker, grabbed frames, controller `marks`/`issues`/`questions` live state.
- Server-side file backup route: cookie-authenticated `PUT` for `shots` and `parts` only (`src/lib/files.server.ts:161-207`); `media` is upload-only through TUS.

### 1.4 Finalise pipeline (`src/lib/recorder/finalise.ts`)

`finaliseRecording(sessionId, onProgress)` is explicitly designed to be rerunnable (`finalise.ts:55-105`):

1. Reads local metadata (`getRecording`) and server media rows (`getSessionMedia`). Tracks already in `media_files` are skipped (`finalise.ts:60-68`). If local metadata is missing it falls back to one `VIDEO_TRACK` (`finalise.ts:65`).
2. For each remaining track: reads its pieces from IndexedDB via `readPieces(sessionId, track)` (key-range order → seq ascending). If there are no local pieces and the track is video, it downloads server `parts/*` via `listFiles`/`GET /api/files/...` as fallback (`finalise.ts:43-51`, `:71-72`). No local pieces for an audio track silently skips it (`finalise.ts:73-76`); no pieces at all for video throws "No recording was found for this session".
3. Concatenates pieces into one Blob and runs `makeSeekable()`, which rewrites it with `mediabunny` into Origin Private File System (OPFS) under `${sessionId}-${trackId}.webm`, computes duration, and later deletes the OPFS file (`finalise.ts:21-41`, `:78-81`, `:99`). `makeSeekable` only removes its OPFS entry on success; errors leave the file behind.
4. Uploads via `uploadResumable()`: pre-check `HEAD /api/files/<path>`; if server size equals local size, skip (`upload.ts:5-15`, `:24-28`). Otherwise TUS upload to `/files`, 6 MB chunks, `retryDelays: [0, 2, 5, 10, 20, 30] s`, fingerprint `snag:<path>:<size>`, resume previous upload from localStorage (`upload.ts:29-52`). After success it verifies `HEAD` content-length equals local size (`upload.ts:54-56`).
5. Upserts `media_files` row (`upsertMediaFile`, idempotent per `(session_id, track)`, `src/lib/session.functions.ts:186-218`, `src/lib/data.server.ts:370-399`).
6. After all tracks: `markSessionReady`, then `clearRecording(sessionId)` (deletes IDB pieces + metadata), then deletes server `parts` files (`finalise.ts:102-104`).

### 1.5 AI pipeline (`src/lib/recorder/ai-pipeline.ts`)

- During recording, every detected speech clip and changed screen picture is added to `AiPipeline` (`controller.ts:461-470`, `:506-521`). Jobs are processed **one at a time in memory** (`ai-pipeline.ts:45-79`). A job is written to IndexedDB (`saveJob`) **only** when it fails, or when the backoff timer has not expired (`ai-pipeline.ts:69-77`). A job currently running or queued in memory at reload/crash is lost.
- `runJob` calls `transcribeSpeech` (speech, until transcribed) then `checkMoment`; any thrown error (including network/fetch failures) is converted to problem `"failed"` (`ai-pipeline.ts:5-33`).
- Retry/backoff is in-memory only: 3 s doubling to max 30 s (60 s for `key`/`balance`) and a `setTimeout` (`ai-pipeline.ts:35-39`, `:81-98`). No `online`/`offline` listeners anywhere.
- At stop, `save()` calls `pipeline.finish()` (waits current queue, clears timers), then `finishWaitingJobs(sessionId)` once, up to 5 attempts with the same retry delays (`controller.ts:329-336`, `ai-pipeline.ts:133-146`). If jobs remain, it does **not** summarise during save.
- Review page `WaitingChecks` counts IndexedDB jobs for the session (`countJobs`), auto-runs `finishWaitingJobs` **once on mount**, then `summarise` if none left; manual "Try again" button afterwards (`src/routes/_authenticated/sessions.$sessionId.tsx:416-458`). There is no automatic retry on the `online` event or on a timer after mount.

---

## 2. Exact behaviour per scenario

### A. Internet drops during recording

**Still works locally:**

- `MediaRecorder` keeps capturing; every 5 s pieces are written to IndexedDB (`controller.ts:415-427`). Local timestamp clock, pause/resume, speech detection, frame worker, level meters, wake-lock all continue (`controller.ts:236-241`, `:561-573`).
- Local finalisation/seekable conversion (`makeSeekable`) works offline once stop is pressed (mediabunny runs in the browser). Upload is what fails.

**Fails / degrades:**

- **Video part backups** to `/api/files/.../parts/...` fail with only a `console.warn` per piece (`controller.ts:430-442`). There is no UI signal and failed pieces are never re-sent. If the tab/crash later loses local IndexedDB, server recovery via parts will be incomplete (and audio was never backed up).
- **Mark moment** calls `addMarker` server function and awaits it; offline it throws, decrements the counter, and shows a toast "The moment could not be marked. Please try again." (`controller.ts:261-271`, `recording-panel.tsx:40-48`). The mark is not queued.
- **Answer question** calls `answerQuestion` server function; offline it throws and shows "Your answer could not be saved. Please try again." (`controller.ts:273-276`, `recording-panel.tsx:158-167`, `sessions.$sessionId.tsx:220-224`). Not queued.
- **Live issue/question refresh** (`getLiveState`) fails and only logs; the panel keeps the last loaded list (`controller.ts:523-533`).
- **Spoken questions** (`speakQuestion`) fail and log; no new questions arrive because AI checks fail.
- **AI jobs**: every speech/picture job fails at the network call → `runJob` returns `"failed"` → job is saved to IndexedDB `jobs` (`ai-pipeline.ts:29-32`, `:68-77`) → shown in recording panel as "A check didn't go through. Recording continues and it is tried again shortly." (`PROBLEM_TEXT.failed`, `ai-pipeline.ts:152`, panel `recording-panel.tsx:89-93`). The pipeline retries with backoff (3→30 s) while the tab stays open (`ai-pipeline.ts:81-98`). Jobs queued behind a failed one get saved without attempting while `restUntil` holds (`ai-pipeline.ts:69-72`). **Lost on reload/crash:** the currently running job and any jobs not yet persisted (still in the promise chain before reaching `process`), plus in-memory speech detector buffer.
- **Stop offline**: local recorders stop cleanly and final pieces are written. `setSessionStatus('processing')` fails but is caught and logged (`controller.ts:299-305`). `save()` waits backups (they resolve due to catch), then `finaliseRecording` fails at `HEAD` fetch (network error propagates from `storedSize`, `upload.ts:6-15`) → phase `save-failed`, UI offers "Try again" and says it is safe in this browser (`controller.ts:317-320`, `record.tsx:107-116`). Server session remains at its previous status (usually `recording`). Local IDB pieces/metadata are **not** deleted because `clearRecording` is only reached after successful upload+markReady (`finalise.ts:102-104`).
- **Retry after connection returns while still on the save-failed screen**: "Try again" calls `controller.save()` again; local pieces still there; upload resumes (TUS fingerprint or fresh). It does not automatically retry when network returns.

### B. Page reload / crash during recording

- While active/saving, `record.tsx` registers `useBlocker` + `enableBeforeUnload` with a confirm prompt (`record.tsx:31-39`). This is only a browser confirm; a crash, force-close, or user accepting "leave" proceeds.
- On unmount `controller.release()` stops screen/mic tracks, terminates the frame worker, closes AudioContext, releases wake-lock (`record.tsx:41`, `controller.ts:343-358`). The `MediaRecorder`s die with the page; **the current in-flight ≤5 s chunk and speech buffer are lost**. Already stored IndexedDB pieces remain; video pieces already uploaded as server `parts` remain.
- On next load there is **no automatic recovery**: nothing calls `listRecordings()`/`getRecording()` and there is no "unfinished recording" banner on `/record`. IndexedDB data just sits there.
- Manual recovery path: `/sessions` lists server sessions whose `status !== 'ready'` with a **"Finish saving"** button (`sessions.index.tsx:162`, `:176-210`). It calls `finaliseRecording(session.id, …)`:
  - Same browser/profile: local metadata + all saved pieces (video + audio) are used; finalises and uploads. The last ≤5 s before crash is missing (and the WebM may end mid-cluster; `makeSeekable`/mediabunny may still recover or throw "The recording could not be read").
  - Different browser/device or after clearing site data: `local` is undefined; falls back to server `parts` (video only) via `backupPieces` (`finalise.ts:65-72`, `:43-51`). Audio tracks are lost. Any video backup PUT that failed while offline is also missing; there is no gap detection, just concatenation of whatever files exist.
- If recovery fails, toast says "The recording could not be recovered. Try the browser you recorded with." (`sessions.index.tsx:194-196`). Local data is kept unless the user deletes the session (`deleteSession` deletes server session then clears local recording/jobs, `sessions.index.tsx:37-40`).
- The session exists server-side because `createSession` succeeded before capture started (`controller.ts:203-210`), but if the user is offline at reload time the sessions list itself cannot load (server function loader, `sessions.index.tsx:27-33`) and no local recovery UI exists.
- One subtle loss window: `finaliseRecording` calls `markSessionReady` **before** `clearRecording` (`finalise.ts:102-103`). A crash/reload in between leaves server `ready` (so no Finish saving button) and orphaned local IDB pieces/metadata that nothing ever cleans up. Similarly an error after `markSessionReady` before `removeFiles` leaves orphan server `parts` (`finalise.ts:104`).

### C. Reload/offline after recording stops but before upload/finalise completes

- **Local data preserved** in IndexedDB until `clearRecording` at the very end of `finaliseRecording` (`finalise.ts:103`). Partial progress is preserved: already-uploaded media tracks are recorded in `media_files` and skipped on rerun (`finalise.ts:60-68`); TUS URL/fingerprint for an in-progress media upload is in `localStorage` (`upload.ts:29-52`); already-uploaded server files are size-checked by `uploadResumable` pre-check (`upload.ts:24-28`).
- **Does it resume automatically?** No. After reload:
  - `/sessions` shows "Finish saving" on non-ready sessions (manual click). It requires being online to load the list.
  - Nothing listens for `online`, nothing scans IndexedDB, nothing auto-calls `finaliseRecording`.
  - If the user stays on the `save-failed` screen without reloading, "Try again" is manual too.
- **TUS resume caveats**: server expires partial uploads after **24 h** (`TUS_EXPIRATION_MS`, `src/lib/files.server.ts:20`, cleanup `:119-138`). If a partial expired, `findPreviousUploads()` still returns the stale URL from localStorage and `resumeFromPreviousUpload` will fail against a 404/410 rather than falling back to a fresh upload. Changing file bytes/size changes fingerprint → new upload. `uploadResumable` treats any non-ok `HEAD` as "not present" (fine) but a network error on `HEAD` throws immediately (`upload.ts:6-15`), surfacing as save-failed.
- **Part backups**: only video pieces are PUT live to server `parts` (`controller.ts:430-442`), unauthenticated-failure tolerant, never retried; used only when local pieces are absent (`finalise.ts:71-72`), never merged with local pieces. Server part files survive reload; removed only after successful finalise (`finalise.ts:104`) or session deletion (`sessions.functions.ts:108-119`).
- After successful finalise but before AI jobs finish: failed jobs live in IndexedDB `jobs`; review page auto-attempts them once on mount (`sessions.$sessionId.tsx:434-441`). The summary is only auto-generated when no jobs remain; otherwise manual "Write a summary" (`sessions.$sessionId.tsx:460-495`).

### D. Full offline reload (app shell)

- **No service worker, no web app manifest, no PWA plugin, no offline cache**:
  - `vite.config.ts` has only TanStack Start, Nitro, React, Tailwind, tsconfig plugins — no PWA/workbox plugin.
  - `public/` contains only `favicon.svg`, `pcm-tap.js`, `robots.txt` (plus hidden files); no `sw.js`, no `manifest.webmanifest`.
  - `__root.tsx:96-108` loads Google Fonts from the network (degrades, non-blocking) and has no manifest link.
- **Architecture is server-dependent**: TanStack Start with Nitro `node-server` (`Dockerfile`, `vite.config.ts`). `_authenticated` route is `ssr: false` but its `beforeLoad` calls the `getViewer` server function over HTTP and redirects to `/auth` if null (`src/routes/_authenticated/route.tsx:4-10`, `src/lib/auth.functions.ts:10-17`). `/` likewise calls `getViewer` (`src/routes/index.tsx`). `/sessions` and `/sessions/$sessionId` have server loaders fetching via server functions (`sessions.index.tsx:27-33`, `sessions.$sessionId.tsx:54-58`).
- Therefore a full reload while offline shows the browser's network error page (unless the browser happens to serve a cached document, which is not controlled) or, even with cached JS/CSS, the auth/session server-function calls reject/fail and the router error boundary renders "This page didn't load" (`__root.tsx:39-72`). You cannot open `/record` or `/sessions` offline today, so local IndexedDB data cannot even be reached to trigger recovery without a connection.
- Floating recorder window (`src/components/recorder/floating-window.tsx`) uses Document Picture-in-Picture or `window.open`; it is a portal from the same page, so it dies with the page/reload too.

### E. Offline during AI analysis / transcription / questions / trackers

- During recording:
  - Speech transcription and picture checks: each fails → saved as `jobs` in IndexedDB and retried in-memory with backoff while the tab stays open (`ai-pipeline.ts:5-33`, `:68-98`). No data lost once a job reached `saveJob`, but the job currently executing and queued-but-not-yet-persisted jobs are lost on reload (see §2B).
  - Questions: existing open questions from last refresh remain visible if already loaded; answers are **not** persisted locally and fail with toast (`controller.ts:273-276`). New questions cannot be generated. Spoken questions can't be fetched (`speakQuestion`, `controller.ts:535-558`).
  - Trackers (GitHub/Linear): all server-side; send dialog fails with toast and can be retried later; no local queue (`sessions.$sessionId.tsx`, `send-dialog.tsx`).
- After recording / on review page:
  - Waiting AI jobs persist in IndexedDB and are visible as "N AI checks couldn't be done yet"; `WaitingChecks` tries once on mount, can retry 5 times internally (≈45 s of delays if network errors), then stops with a toast; user can click "Try again"; no `online` listener (`sessions.$sessionId.tsx:416-458`, `ai-pipeline.ts:133-146`). Leaving and re-entering the review page retries automatically again.
  - **Retry is not idempotent server-side.** `transcribeSpeech` always calls DeepSeek, adds usage, and does a plain `INSERT` into `transcript_segments` (`ai.functions.ts:36-70`, `data.server.ts:641-654`) — a lost response followed by a retry duplicates the transcript row and double-charges usage. `checkMoment` re-runs the whole analysis on every retry (`ai.functions.ts:72-99`, `ai.server.ts:345-505`), adds usage again, and while picture triggers usually dedupe through `planFinding` (drops picture sightings already present, `ai-rules.ts:89-105`), speech-triggered findings can append duplicate sightings/issues and duplicate questions; `storeScreenshot` creates a fresh random shot file per run (`ai.server.ts:507-520`). `claimQuestion` makes answering the same question twice safe-ish (`data.server.ts:672`, `ai.server.ts:124`), but `addMarker` has no idempotency key (`data.server.ts:308-322`), and creating user issues/screenshots is also non-idempotent (`sessions.functions.ts:35-66`, `sessions.$sessionId.tsx:167-191`).
  - Summary (`summarise`) requires DeepSeek access; on failure it shows a toast and the "Write a summary" button remains (`sessions.$sessionId.tsx:460-477`). Summary merges issues and overwrites `sessions.summary`; repeated runs cost tokens but are mostly convergent.
- Trackers/settings pages need server functions; no offline cache.

### F. Multiple tabs / duplicate recovery

There is **no cross-tab coordination** today (no `BroadcastChannel`, Web Locks, or tab heartbeat):

- Two tabs can both open `/record` and record concurrently (independent controllers/sessions). Nothing prevents a second recording tab.
- Two tabs can click "Finish saving" on the same unfinished session simultaneously (`sessions.index.tsx:188-199`). Both run `makeSeekable` writing the same OPFS filename `${sessionId}-${trackId}.webm` (`finalise.ts:25-27`, `create: true` truncates), both upload to the same TUS object/path, and both can call `clearRecording`/`removeFiles` while the other is reading local pieces or server parts (`finalise.ts:71-72`, `:103-104`). Race outcomes: failed recovery, truncated/corrupted upload, duplicated TUS uploads, `upsertMediaFile`/`markSessionReady` (idempotent) may mask it.
- Recovery can even be started from `/sessions` while the original `/record` tab is still recording that session: it reads partial pieces, marks the session ready, deletes all local pieces/metadata; the recording tab keeps writing new pieces (`savePiece` recreates `pieces` rows) but metadata is gone, so later finalisation falls back to server video parts only and audio is lost.
- Review page AI retry is also uncoordinated: two tabs reviewing the same session can both run `finishWaitingJobs` on the same IndexedDB job ids (each tab has its own IDB `jobs` connected; both `listJobs` then `runJob` then `deleteJob`), causing duplicate DeepSeek calls/transcripts and double usage.
- Session deletion in one tab while another tab recovers/records that session also races (`deleteSessionFn` removes server dir + TUS uploads + row; local IDB cleared, `sessions.functions.ts:108-119`, `sessions.index.tsx:37-40`).

---

## 3. What the server already supports (and what is missing)

### Already helpful

- **TUS resumable uploads**: `@tus/server` + `@tus/file-store` mounted at `/files` alongside raw `/api/files` (`src/server.ts:92-99`, `src/lib/files.server.ts:50-116`). Cookie auth on every request (`files.server.ts:31-35`, `:74-78`), session ownership check (`:37-48`, `:79-89`), target folder restricted to `media`/`parts` (`:79-89`), `maxSize` 2.5 GB (`:18`, `:63`), atomic move into `RECORDINGS_DIR` on finish (`:90-114`), 24 h expiration sweep (`:20`, `:119-138`), cleanup of session's partial uploads on delete (`:209-233`).
- **Upload pre-check / verification**: `uploadResumable` skips finished same-size files via `HEAD` and verifies size after TUS (`upload.ts:5-15`, `:24-28`, `:54-56`). `HEAD`/`Range` serving supports seeking (`storage.server.ts:226-274`).
- **Part backups**: `PUT /api/files/<sessionId>/parts/<seq>.webm` (video only, live during recording) and listing/removal server functions (`session.functions.ts:230-256`), used as recovery fallback.
- **Idempotent bits**: `upsertMediaRecord` is `ON CONFLICT (session_id, track) DO UPDATE` (`data.server.ts:370-399`, unique constraint in `migrations.server.ts:45-57`); `markSessionReady` and `setSessionStatus` are idempotent UPDATEs (`data.server.ts:276-301`); `finaliseRecording` skips already-finished tracks (`finalise.ts:60-68`, `getSessionMedia`); TUS finish overwrites target path atomically; `resumeFromPreviousUpload` works with persisted TUS URL; `claimQuestion` is atomic for question verdicts (`data.server.ts:672`).
- **Session statuses exist**: `recording | processing | ready` (`migrations.server.ts:29`, `domain.ts:5-11`); `/sessions` shows "Finish saving" for non-ready sessions (`sessions.index.tsx:162`). Session row is created before recording, so server knows about the session even if upload never happens.
- **Failed AI jobs are persisted client-side** (`jobs` store) and already retried on the review page; problem text distinguishes key/balance/busy/failed (`ai-pipeline.ts:148-153`).
- **Server-side storage** on volume for parts/media/shots with path validation/no-symlink checks (`storage.server.ts`).

### Missing / would need server changes for deferred + automatic sync

1. **Client-generated session IDs / offline session creation**: `createSession` currently inserts with DB-generated UUID and must be called online before recording (`session.functions.ts:123-144`, `data.server.ts:261-273`). For starting offline, accept a client UUID (validated) with `ON CONFLICT DO NOTHING` / idempotency key, or add a sync endpoint.
2. **Idempotency for queued mutations and AI jobs**: add client idempotency keys (with unique constraints) for markers, question answers, user-created issues/screenshots, transcript segments, and AI checks; make `transcribeSpeech`/`checkMoment` deduplicate by job key and avoid double `addUsageRecord` on retries. Without this, automatic offline retries amplify duplicates/cost.
3. **Status model for deferred states**: `recording|processing|ready` cannot distinguish "recorded locally, never uploaded" vs "uploaded, analysis pending" vs "analysis partly failed". Either add statuses/columns (e.g. `analysis_pending` counter, `synced_at`) or keep details local and only use server statuses for review. Migration in `src/lib/migrations.server.ts`.
4. **Batch/sync API (optional but useful for SW/background)**: current server functions are TanStack RPC endpoints (not trivial to call from a service worker). A small raw `/api/sync` (JSON/FormData, cookie auth, same ownership checks) could accept session metadata + markers + answers + AI jobs; alternatively keep sync in the page and let Background Sync only wake the page. Media upload already has plain HTTP TUS + `/api/files`.
5. **TUS expiry / stale fingerprint handling**: server deletes partials after 24 h; client should restart upload on 404/410/423. If offline recording may stay queued for days, either extend expiration, stop expiring uploads for known sessions, or accept fresh upload after local data survives, plus cleanup once uploaded. Possibly add `GET /files/<id>` HEAD statuses (TUS already supports HEAD offset).
6. **AI ordering / server-side analysis**: jobs must preserve chronological order per session (speech transcript before dependent check, markers ordering only matters for display). Current `runWaitingJobs` iterates IndexedDB index order by `sessionId` (autoIncrement id, roughly insertion order; `listJobs` via index `getAll` is ordered by key = id? IndexedDB index `sessionId` getAll returns records ordered by index key then primary key, so within same sessionId ordered by autoIncrement id — insertion order). For client-generated UUIDs/outbox, store explicit `seq`. Optionally move AI processing server-side (job table + worker) if automatic analysis should continue after browser closes.
7. **Atomic finalise** (nice-to-have): `markSessionReady` + cleanup ordering; a single finalise endpoint/transaction or statuses that tolerate half-finished recovery.

---

## 4. Minimal, non-overengineered offline-first design options

### Option A (smallest): durable local recording + manual/auto resume on app open, no offline app-shell

Goal: "reload the app while online and it picks up everything that was interrupted; losing internet mid-recording loses nothing locally and upload/AI resumes when connection is back; offline reload of the shell still needs network."

#### Components / files

- **`src/lib/recorder/local-store.ts`** (DB v2 migration): extend `LocalRecording` with `details` (title, brief, language, spoken, surface), `durationMs`, `state` (`recording | stopped | uploading | analysis-pending | done`), `updatedAt`, `activeTabId`/heartbeat; add `outbox` store (or reuse `jobs` for AI and add `pending` for markers/answers); add `uploadState` optional (path → tus URL/fingerprint if not relying on localStorage; can keep tus localStorage for A but storing in IDB helps cleanup).
- **`src/lib/recorder/controller.ts`**:
  - Write `LocalRecording` before/at start with full details and persist state transitions (recording → saving → failed).
  - On `savePiece` failure: stop recording safely (`void this.stop()`/pause) and surface a blocking error instead of continuing to drop chunks silently (`controller.ts:419-426`).
  - Queue `mark()` and `answer()` locally: generate client UUID for marker, append to outbox in IDB before/optimistically updating UI; try server immediately when online; flush later. Store open questions snapshot if answers offline should survive reload.
  - Persist AI jobs **before** processing: change `AiPipeline.process`/`add` to `saveJob(job)` first (with `id`), then run, then `deleteJob` on success (`ai-pipeline.ts:56-79`). That makes in-flight AI work crash-safe. Move retry scheduling to `online`-aware helper.
- **`src/lib/recorder/finalise.ts` / new `src/lib/recorder/recovery.ts`**: a small `resumePending()` coordinator: scan `listRecordings()` + `countJobs`/outbox; if online, for unfinished sessions with local pieces call `finaliseRecording` (existing rerunnable logic); flush outbox; retry waiting AI jobs; guard with Web Locks; emit state for UI. Ensure `finaliseRecording` handles TUS 404/410 from expired fingerprint by starting a fresh upload (`upload.ts`).
- **`src/routes/_authenticated/record.tsx`**: on mount call `resumePending()`/show a local "Unfinished recording from <time> — Finish saving / Discard / Recover" card even before server session list; lock the recorder tab (`navigator.locks` or IDB heartbeat) so two tabs cannot record/recover the same session; show offline indicator (`navigator.onLine`, `online`/`offline` events).
- **`src/routes/_authenticated/sessions.index.tsx`**: replace/augment manual `Recover` with auto-retry on `online` and local pending list; show clear waiting state. **`sessions.$sessionId.tsx`**: `WaitingChecks` listens for `online`, uses single-flight lock so two tabs don't run same jobs; show "Analysis pending — will run when online" state; summary auto-run when connection returns if desired.
- **`src/lib/recorder/upload.ts`**: treat expired/missing previous TUS upload as fresh start; optionally add jittered retry/backoff helper shared with outbox; verify size after upload already exists.
- **Offline start (optional within A)**: if owner wants pressing "Start recording" with no internet, create local session draft with `crypto.randomUUID()` and defer `createSession` into outbox; requires server `createSession` accepting optional client id (migration + Zod schema + `ON CONFLICT`), and TUS upload waits until session sync succeeds. Without this, recording requires sign-in + online start, then works offline.
- **Idempotency (required before automatic retries)**: migration adding `client_key uuid/text UNIQUE` on `markers`, `issues`, `transcript_segments`, plus an idempotency key on AI job table or fields; server functions accept `clientKey` and `ON CONFLICT DO NOTHING` / return prior result; `checkMoment`/`transcribeSpeech` skip duplicate work/usage for already-processed key. User-created issue/screenshot via review can keep manual retry (no queue) for minimal scope.
- **Tests**: unit tests for IDB recovery/outbox ordering (depending on fake-indexeddb or browser test), upload expired-fingerprint fallback, idempotent server endpoints; small integration test for finalise rerun.

#### Data model sketch (Option A)

```
recordings (key sessionId)
  sessionId, details{title,brief,language,spoken,surface}, startedAt, durationMs,
  tracks[], state, lastSeqByTrack?, updatedAt, activeTabId, serverSynced: boolean
pieces (key [sessionId, track, seq])   // unchanged
jobs (key id, index sessionId)         // always persisted before run; add seq, idempotencyKey, transcribed flag
outbox (key id)                        // {id, kind: "session.create"|"marker"|"answer", sessionId,
                                       //  payload, createdAt, attempts, nextAttemptAt, lastError}
```

#### Effort / risk (Option A)

- Phase A1 (crash-safe AI jobs, details persistence, recovery scan + auto resume on app open/online, single-flight lock, safe stop on quota failure, TUS stale fallback): ~1–2 days, low–medium risk; mostly client code, no schema migrations except IDB version bump. Fixes the worst "silent loss" and duplicate-tab races.
- Phase A2 (server idempotency keys/migration + outbox for markers/answers + offline pending UI + online retry): ~1–2 days, medium risk (touches data model and AI functions; needs careful tests to keep costs/dedupe correct).
- Phase A3 (offline session creation with client UUID + deferred session create): ~0.5–1 day, medium risk (migration/API change, ordering with TUS ownership checks).
- Limitation: **offline reload still fails** (no shell), and recording cannot start offline unless A3 is done.

### Option B (fuller): PWA app shell + IndexedDB outbox/sync queue + Background Sync with fallbacks

Goal: fully offline recording including starting from an offline app open/reload, automatic upload + analysis when connectivity returns, optionally continuing while the app is closed (where browser supports it).

#### Components / files

- **PWA shell**:
  - Add `public/manifest.webmanifest` + icons, link in `__root.tsx`.
  - Add service worker (`public/sw.js` or `src/service-worker.ts` built through Vite/Nitro static output) or `vite-plugin-pwa`/Workbox: precache versioned JS/CSS/HTML shell + `pcm-tap.js` + favicon/fonts (self-host fonts instead of Google Fonts for true offline). Navigation requests: network-first with cached app-shell fallback. Do **not** cache `/files`, `/api/files`, server-function RPC responses (or cache read-only session bundles explicitly in IndexedDB if offline review is wanted). Careful with Nitro/TanStack Start hashed asset filenames and `index.html` shell; verify `npm run build`/`bun run build` emits a precacheable manifest.
  - Offline auth guard: cache last `ViewerInfo` in IndexedDB/localStorage. `getViewer()` (or `_authenticated` `beforeLoad`) must fall back to cached viewer when offline/fetch fails, instead of redirecting to `/auth` or erroring. On reconnect and 401/expired session, keep local data, prompt re-login, then resume sync. `signOut` decision: keep or clear local outbox (probably warn/preserve until synced).
- **Outbox / sync engine** (`src/lib/offline/db.ts` new IndexedDB database or migrate `snag` v2/v3, `src/lib/offline/sync.ts`):
  - Stores: `sessions` (local client-UUID session incl. details, status), `pieces`, `outbox` (ordered mutations & AI jobs with payload Blobs), `uploadState`, `meta` (viewer, deviceId, lastSync), optionally `sessionCache` for offline review.
  - Ordering/dependencies: `session.create` → `upload.finalise` (TUS) → `ai.jobs` (in chronological `seq`) → `summary`. Outbox processing single-leader via Web Locks + BroadcastChannel; exponential backoff on `online`/app open/timer; retryable vs permanent errors (401 → stop & prompt login; 4xx validation → mark failed visible; 5xx/network/DeepSeek busy/balance → keep pending).
  - AI jobs all persisted first; transcription precedes check; `finishWaitingJobs` becomes a worker on the queue rather than ad-hoc mount effect.
  - TUS in outbox: store fingerprint + upload URL in IndexedDB (custom `urlStorage` for tus-js-client) so SW/another tab can resume; handle 24 h server expiry by restarting upload; keep size verification.
- **Offline start**: client-generated UUID sessions accepted by server `createSession`/sync endpoint. Screen/mic capture awaits user gesture; if offline, create local session + outbox `session.create`; `sessionId` known upfront so pieces/parts/media paths are valid as soon as connectivity returns.
- **Background Sync / Periodic Sync**:
  - Register one-off `self.registration.sync.register("snag-sync")` from the page when outbox/pending upload exists (Chromium). SW `sync` event wakes, checks auth cookie (same-origin fetch sends cookie), and either performs upload/AI sync or posts `sync-now` to open clients. Since TanStack server functions are awkward to call from SW, add plain HTTP endpoints (e.g. `POST /api/sync/outbox` or per-resource routes) or have SW only wake open tabs/perform TUS media uploads via a SW-compatible TUS client (no localStorage in SW — supply IDB-backed URL storage) while AI/mutations run in the page. Be explicit in design which path SW uses.
  - `periodicsync` optional best-effort for installed PWA on supported platforms; never rely on it.
  - Fallback strategy (all browsers): run sync on app open, `online` event, `visibilitychange` to visible, interval while open, and manual "Sync now" button; `navigator.serviceWorker.ready` message. On iOS/Safari/Firefox, Background Sync unavailable; also Snag's recorder itself doesn't run there (`MediaStreamTrackProcessor` requirement, `controller.ts:67-72`), so primary recording target is Chromium where one-off Background Sync works; review/queueing on other browsers still relies on open-page fallback.
- **Storage & quota**:
  - Request `navigator.storage.persist()` properly (after user gesture, check return; expose status), monitor `estimate()` during recording and before finalise (makeSeekable + OPFS copy roughly doubles peak usage); stop gracefully and warn before quota failure; handle `QuotaExceededError` on every IDB write/Blob save; clean orphan OPFS files (`${sessionId}-*`) on startup; clean pieces only after media verified (`clearRecording` ordering) and clean server parts after ready; consider deleting local media after upload unless offline review cache is chosen.
  - Chrome/Edge desktop allows persistent storage by heuristics/engagement; Chromium evicts non-persistent storage under pressure; Safari has 7-day script-storage eviction for non-installed sites; incognito/private storage is ephemeral. Recordings are tied to one browser profile/origin; no cross-device recovery without upload.
- **Multiple tabs**: Web Locks single sync leader; block second recorder while a recording lock exists; recovery only when no live recording lease/heartbeat; BroadcastChannel informs UI of queue state; server idempotency keys still required as final safety.
- **Offline review cache (optional, separate phase)**: cache `SessionBundle` + media blobs in IDB/Cache Storage for read-only review offline; otherwise review stays online-only. Don't overbuild unless owner asks for offline review.

#### Effort / risk (Option B)

- B1 PWA shell + offline boot/auth fallback: ~1–2 days, medium–high risk (Nitro/TanStack Start build integration, cache invalidation on deploy, auth guard behavior, testing offline).
- B2 Outbox/sync engine + offline start + server synchronisation endpoints/idempotency: ~2–3 days, medium–high (concurrency, ordering, retries, cost safety).
- B3 Background Sync/SW upload support (custom TUS in SW + HTTP sync endpoints, optional periodic sync): ~1–2 days, high risk/complexity for marginal benefit; Background Sync is opportunistic and Chromium-only; may be easier to keep uploads/AI in the page and only wake it when possible.
- Total Option B on top of A: roughly 3–6 additional working days; more moving parts (SW lifecycle, cache versioning, auth refresh, server idempotency).

---

## 5. Can recording continue after reload? Can new segments append to the same session?

- **Capture cannot survive reload.** `MediaStream`, `MediaRecorder`, `AudioContext`, workers and the wake-lock are page-bound (`controller.ts:78-95`, `:232-241`, `:451-475`). Chromium provides no way to reattach to a MediaRecorder after navigation/crash. After reload the user must click to grant `getDisplayMedia`/`getUserMedia` again (browser requirement), reselect the screen/window and microphone; the floating window must be reopened (needs user gesture, `record.tsx:53-64`). At most, a resumed UI can prefill title/brief/language and ask the user to share again. The final ≤5 s MediaRecorder buffer and in-memory speech clip before unload are unrecoverable.
- **Appending a new recording to the same session is technically awkward with current finalise semantics.**
  - `finaliseRecording` concatenates pieces byte-for-byte (`new Blob(pieces)`, `finalise.ts:78-81`) and assumes all pieces come from one continuous WebM MediaRecorder stream (same init segment/EBML header, continuous cluster timestamps). Pause/resume works because it is the same `MediaRecorder` instance (`controller.ts:244-259`). After reload a new `MediaRecorder` starts a **new WebM stream with its own header and timestamps starting at 0**; simply appending pieces would produce a concatenated WebM that is generally invalid/only first segment decodable; mediabunny `Conversion` would likely fail or drop the second stream.
  - `RecordingClock` starts from 0 on reload (`clock.ts:6-9`); AI `atMs`, markers and review timeline are all relative to single-session duration. Continuing would need a time offset (previous `durationMs`) for markers/speech/checks and duration summation.
  - Server data model allows only one `media_files` row per `(session_id, track)` (`migrations.server.ts:45-57`), and review plays the first `kind === "video"` file (`sessions.$sessionId.tsx:112-113`). Multiple segments would need separate track ids and player changes, or server/client remux concat.
  - Server `parts` backup uses seq filenames; a new recording segment would collide with seq numbering unless offset or a segment id is added.
- **Clean approaches** (in increasing complexity):
  1. **Recover/finalise the interrupted recording, then start a new session** (simplest, recommended for Option A): on load, if an unfinished local recording exists, finalise it (pieces already saved), then let the user start a fresh recording if they want to continue. Optionally link the new session to the previous one in title/brief or a "continued from" note. No merge complexity; loses only the last ≤5 s and the time between crash and restart.
  2. **Multiple segments in one session with explicit segment metadata + player/timeline concat** (more work: new `segments` concept, `media_files` per segment or a remux/merge step using mediabunny to combine WebM files into one seekable output, offsets for annotations/AI). Only worthwhile if owner considers uninterrupted session continuity across reload essential.
  3. **Remux/concatenate on finalise**: load all segment Blobs as separate inputs (mediabunny `Input` per segment) and write one output with sequential timestamps; feasible but adds CPU/memory and edge cases, and still does not recover in-flight data.

---

## 6. Key gaps summary and recommended minimal phased plan

**Current state in one line:** Snag already keeps recording pieces and failed AI jobs in IndexedDB and has a resumable TUS upload plus a manual "Finish saving" recovery path, but recovery is not automatic, offline reload of the app is impossible (no service worker; server-auth/loaders required), markers/answers/live updates fail offline without queueing, in-flight AI jobs are lost on crash/reload, server retries are not idempotent, and multiple tabs can corrupt/duplicate recovery.

**Recommended plan (Option A first, then selectively B):**

1. **Phase A1 — make local capture truly crash-safe and self-recovering (no new offline shell):**
   - Persist AI jobs before running; persist session details/state; auto-scan local unfinished recordings on app open and on `online`; auto-resume `finaliseRecording` and waiting AI jobs; show pending/waiting UI with manual retry; stop recording safely on IDB quota write failure instead of silently dropping chunks; handle expired TUS uploads by starting fresh; add Web Locks/single-flight + tab lease to prevent concurrent recording/recovery and duplicate review retries.
   - Result: internet drop mid-recording or stop-before-upload is safe; reload while online recovers audio+video from same browser and resumes upload/AI automatically; reload while offline still needs connection to load the app.
2. **Phase A2 — queue offline mutations + server idempotency:**
   - Add idempotency keys/unique constraints for markers, answers, transcript segments, AI checks and user issues; make AI retries not double-charge/duplicate; add IndexedDB outbox for markers/answers (and optionally local-only recording UI for marks/questions); listen for `online` events in review page too.
   - Result: no lost marks/answers and safe automatic retries.
3. **Phase A3 — allow starting a recording offline (if owner wants it):**
   - Client-generated session UUID accepted by server idempotent `createSession`; local session draft + deferred creation in outbox; upload waits for session sync.
   - Result: can record fully offline once app is open; still no offline reload unless B1.
4. **Phase B1 — PWA app shell + offline boot (if offline reload/fully offline workflow is required):**
   - Manifest + service worker precaching shell; offline-tolerant auth guard using cached viewer; self-host fonts; versioned cache invalidation.
5. **Phase B2/B3 — background sync (optional):**
   - IndexedDB outbox + sync coordinator + Background Sync wake-up in Chromium (with open-page `online`/visibility/timer fallback everywhere); plain HTTP sync endpoints if SW must do uploads/AI itself. Treat as enhancement, not required for reliable offline recording.

**Decisions needed from the owner:**

1. Is **starting a recording while completely offline** required, or is "start online (sign-in + session create), then lose internet freely mid-recording" enough for Phase 1? (Determines whether A3/server session-id change is needed early.)
2. Is **full offline reload** (app shell/PWA) required, i.e., should reloading the page with no internet still let the user see and finish local recordings and start new ones? (Determines B1; there is extra complexity/risk around TanStack Start SSR/Nitro + auth.)
3. Is **same-browser/profile recovery** acceptable, or must unfinished recordings be recoverable from another device/browser? (Without server upload of audio parts/local metadata, other-device recovery only has video backups; full cross-device requires uploading parts/audio live or accepting loss.)
4. When connection returns, may the app **automatically spend DeepSeek money** on queued transcription/checks/summary without an explicit click (current behavior already auto-retries during recording and on review mount), or should automatic upload finish but AI run only on confirmation / configurable?
5. Should recordings be **deleted locally right after upload** (current behavior) or kept cached for offline review? And on sign-out/session-expiry, should local unsynced recordings be kept or cleared?
6. Is **continuing the same session across a reload** needed (requires segment/concatenation work), or is "finalise what was recorded, then start a new session" acceptable?
7. Should **Background Sync / uploads continue with the tab/app closed** (requires PWA + SW upload/sync endpoints, Chromium-only), or is "resumes while the app is open / next time it's opened" sufficient?

---

## Appendix — quick file/line index

- Persistence schema: `src/lib/recorder/local-store.ts:44-63`, helpers `:85-120`.
- Capture lifecycle: `src/lib/recorder/controller.ts:14`, `:198-242`, `:278-307`, `:401-445`, `:451-475`, `:486-521`.
- Save/finalise: `src/lib/recorder/controller.ts:310-336`, `src/lib/recorder/finalise.ts:21-105`, `src/lib/recorder/upload.ts:5-57`.
- AI retry: `src/lib/recorder/ai-pipeline.ts:5-146`; review pending UI `src/routes/_authenticated/sessions.$sessionId.tsx:416-458`.
- UI guards/state: `src/routes/_authenticated/record.tsx:25-51`, `:96-116`; `src/components/recorder/setup-form.tsx:22-50`, `:125-136`.
- Sessions list/recovery: `src/routes/_authenticated/sessions.index.tsx:27-40`, `:162`, `:176-210`.
- Server functions: `src/lib/session.functions.ts:108-256`; AI `src/lib/ai.functions.ts:27-138`; data `src/lib/data.server.ts:261-399`, `:617-654`, `:672`.
- TUS/files: `src/lib/files.server.ts:18-233`; `src/server.ts:82-100`; `src/lib/storage.server.ts:92-131`, `:145-159`, `:226-274`.
- Auth/offline boot: `src/routes/_authenticated/route.tsx:4-10`; `src/routes/index.tsx`; `src/lib/auth.functions.ts:10-17`; `src/routes/__root.tsx:96-108`; `vite.config.ts`; `Dockerfile`.
- Schema/statuses: `src/lib/migrations.server.ts:23-57`; `src/lib/domain.ts:5-11`.
