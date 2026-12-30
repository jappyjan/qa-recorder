# 03 — DeepSeek AI integration (self-hosted)

The app uses DeepSeek for every AI feature: picture/speech analysis, issue writing, duplicate
comparison, final summary, speech-to-text (ASR), text-to-speech (TTS) and the balance check.
All calls go directly from the app's own server (TanStack Start server functions) to DeepSeek's
API with a single server-side key. No gateway, connector, edge function or extra service is
involved. Implementation notes for the Supabase-free rewrite live in
[`08-rewrite-notes.md`](08-rewrite-notes.md).

## How it works

- One client module: `src/lib/deepseek.server.ts`. It calls DeepSeek at `https://api.deepseek.com`
  (or `DEEPSEEK_BASE_URL`) with `Authorization: Bearer <DEEPSEEK_API_KEY>`.
- **Only `DEEPSEEK_API_KEY` is read.** There is no legacy or fallback key: the old Lovable gateway
  key (`LOVABLE_API_KEY`) and the old Lovable connector key are not read by any code path.
- **Server-only.** The browser calls TanStack Start server functions (`src/lib/ai.functions.ts`:
  `getAiStatus`, `transcribeSpeech`, `checkMoment`, `answerQuestion`, `speakQuestion`, `summarise`),
  each behind the session-cookie auth middleware (`requireUser` in `src/lib/auth-middleware.ts`).
  Handlers dynamically import `src/lib/deepseek.server.ts` and `src/lib/ai.server.ts`; the key never
  reaches client code and nothing is read at build time (no `VITE_*` variables).
- **Same process, no extra service.** The Node server (Nitro `node-server` in the Coolify stack)
  handles the AI server functions next to SSR, auth and file routes. No new port, process, queue,
  cron or volume. The container needs outbound HTTPS (443) to `api.deepseek.com` (or the host in
  `DEEPSEEK_BASE_URL`).
- **Endpoints used** (DeepSeek's native API shapes, directly):
  - `POST /chat/completions` with `model: "deepseek-flash"` or `"deepseek-v4-pro"`,
    `thinking: { type: "disabled" }`, `response_format: { type: "json_object" }`
  - `POST /v1/tools/asr` (multipart `file`, 16-bit mono WAV)
  - `POST /v1/tools/tts` (`{ text, format: "wav" }`)
  - `GET /user/balance`
- **Error mapping:** 401/403 → `key`, 402 → `balance`, 429/5xx → `busy` (retries after 800 ms and
  2500 ms), anything else → `failed`. The UI shows the "key" / "balance" / "busy" notices from these
  problems; the rest of the app works without a key.
- **Triggers:** AI work is triggered synchronously by authenticated server functions. There is no
  server-side job queue or cron; the browser's AI pipeline
  (`src/lib/recorder/ai-pipeline.ts`, IndexedDB) retries and queues failed steps.
- **Data side:** usage counters and AI output are written through the app's own Postgres access
  (`src/lib/db.server.ts`) and storage helpers (`src/lib/storage.server.ts`, under `RECORDINGS_DIR`).
  No RPC, storage SDK or edge function is involved.

## Environment variables

All are read at **runtime** by the server container; none is a build-time variable and none is
prefixed `VITE_`. In the Coolify stack (`docker-compose.yml`) they are passed through from the
resource's Environment Variables; `.env.example` leaves the key blank.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | for AI features | — | DeepSeek API key from <https://platform.deepseek.com/api_keys>. Server-only. Without it AI steps fail with the `key` problem; the rest of the app works. This is the only DeepSeek variable you normally set. |
| `DEEPSEEK_BASE_URL` | no | `https://api.deepseek.com` | DeepSeek-compatible API root. Trailing slashes and a trailing `/v1` are stripped, so `https://api.deepseek.com/v1` also works. Must serve `/chat/completions`, `/v1/tools/asr`, `/v1/tools/tts`, `/user/balance`. |
| `DEEPSEEK_MODEL_FLASH` | no | `deepseek-flash` | Model sent for the app's logical `deepseek-flash` model (e.g. `deepseek-chat`). |
| `DEEPSEEK_MODEL_PRO` | no | `deepseek-v4-pro` | Model sent for the app's logical `deepseek-v4-pro` model. |

The old Lovable gateway key and Lovable connector key are not read anywhere; there is nothing to
"migrate" or fall back to — set `DEEPSEEK_API_KEY` and that is the single source of truth.

### DeepSeek API contract (docs checked 2026-12-29)

Official docs (`https://api-docs.deepseek.com`) confirm the exact contract the app uses:

| App call | DeepSeek endpoint | Notes |
| --- | --- | --- |
| picture/speech checks (vision) | `POST /chat/completions` | model `deepseek-flash` (V4.1-Flash, vision supported), `thinking: {type:"disabled"}`, `response_format: {type:"json_object"}`, usage has `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` / `completion_tokens`; checks include up to three earlier whole-screen frames (oldest first) so scrolling and other motion are visible |
| final summary / merge | `POST /chat/completions` | model `deepseek-v4-pro` (text only, no vision — matches usage) |
| duplicate comparison | `POST /chat/completions` | model `deepseek-flash` |
| speech to text | `POST /v1/tools/asr` | multipart `file` (16-bit PCM WAV or Ogg Opus) → `{text, duration_ms}` |
| text to speech | `POST /v1/tools/tts` | JSON `{text, format:"wav"}` → `audio/wav`; default voice `stella` |
| status/balance check | `GET /user/balance` | `{is_available, balance_infos:[{currency,total_balance}]}` |

Auth is `Authorization: Bearer <DEEPSEEK_API_KEY>`. `deepseek-flash` and `deepseek-v4-pro` are the
current documented model names; `deepseek-chat`/`deepseek-reasoner` are not needed by default (the
overrides exist if you want them).

## Files

- `src/lib/deepseek.server.ts` — direct DeepSeek client: chat JSON (with vision parts), ASR, TTS,
  balance; error mapping; busy retries; `baseUrl()` and `apiModel()` helpers.
- `src/lib/ai.functions.ts`, `src/lib/ai.server.ts` — the authenticated server functions and the
  prompt/usage logic that calls the client and saves results/usage to Postgres and the recordings
  directory.
- `src/test/deepseek.test.ts` — mocked-`fetch` unit tests for URLs, headers, body, env overrides,
  ASR/TTS/balance shapes, error mapping, busy retries and the missing-key case.
- Unchanged but relevant: `src/lib/ai-prompts.ts`, `src/lib/ai-rules.ts` (logical model names and
  price tables), `src/lib/recorder/ai-pipeline.ts`, `src/routes/_authenticated/record.tsx`.

## Running / deploying self-hosted

- **Coolify (production):** deploy the compose stack from [`02-coolify.md`](02-coolify.md) and set
  `DEEPSEEK_API_KEY` (plus optional `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL_*` overrides) in the
  resource's Environment Variables. Nothing else is needed for AI: no extra port, process, volume,
  edge function or connector configuration. The AI server functions post to `/_serverFn/`; keep
  request bodies ≥ 24 MB and timeouts ≥ ~120 s at any proxy in front (see `02-coolify.md`).
- **Local dev:** `bun install`, set `DEEPSEEK_API_KEY` in `.env` (see `.env.example`), then
  `bun run dev`. Open the record page's "New recording" screen: `getAiStatus` calls
  `GET /user/balance`; a valid key shows no AI notice, an empty balance shows the balance notice,
  and an unreachable/invalid key shows the "can't be reached" notice.

## Verification

- `bun run test` covers `src/test/deepseek.test.ts` with mocked `fetch` (no live network).
- The Docker image builds with `NITRO_PRESET=node-server`; the browser bundle contains no DeepSeek
  key logic or `api.deepseek.com` calls — only the server bundle does.
- **Not verified with a live DeepSeek key** (none was available/used): request/response shapes were
  checked against DeepSeek's official docs and mocked-fetch tests, not by spending real credits. A
  real-key smoke test is still recommended: open the record page to hit `/user/balance`, run a short
  recording with speech and one frame, then a summary.

## Notes / risks

- **No live-key test:** if DeepSeek changes model access or the account lacks ASR/TTS, the relevant
  calls return DeepSeek's error status; the app maps it to `key`/`balance`/`busy`/`failed` as
  described above. Check `GET /user/balance` first with a new key.
- **Cost estimates with model overrides:** `modelCost()` in `src/lib/ai-rules.ts` prices the logical
  models `deepseek-flash`/`deepseek-v4-pro`. If you override `DEEPSEEK_MODEL_FLASH` /
  `DEEPSEEK_MODEL_PRO` to other models, usage cost shown in the app still uses those two price
  tables; update `USD_PER_MILLION` if that matters.
- **Base URL path:** `DEEPSEEK_BASE_URL` must be a DeepSeek-compatible root. A trailing `/v1` is
  stripped; a custom proxy with a different path layout may need adjustment. Official DeepSeek
  accepts `/chat/completions` at the root.
- **Timeouts:** there is no explicit request timeout; busy/5xx responses are retried at 800 ms and
  2500 ms inside `deepseek.server.ts`, and the client-side AI pipeline keeps its own retry/backoff.
  Network failures surface as a generic `failed` problem and are queued for later by the pipeline.
- **Runtime dependency:** the server process must expose env vars via `process.env` (Node/Nitro
  style). If the build target changes, keep `DEEPSEEK_API_KEY` available to server handlers and
  outbound `fetch` allowed.
- **Single key:** only `DEEPSEEK_API_KEY` is read (no legacy fallback). Never expose it in browser
  code or a `VITE_*` variable.
