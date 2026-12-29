# 03 — DeepSeek AI integration (self-hosted)

The app uses DeepSeek for every AI feature: picture/speech analysis, issue writing, duplicate
comparison, final summary, speech-to-text (ASR), text-to-speech (TTS) and the balance check.
This document describes how the integration was detached from Lovable's connector gateway and
how to run it self-hosted.

## Before / after

### Before

- All DeepSeek calls went through one module: `src/lib/deepseek.server.ts`.
- It called `https://connector-gateway.lovable.dev/udc_deepseek/...` (Lovable's connector
  gateway for DeepSeek) with two secrets:
  - `Authorization: Bearer $LOVABLE_API_KEY` (Lovable project key)
  - `X-Connection-Api-Key: $UDC_DEEPSEEK_API_KEY` (the DeepSeek connection's key stored in Lovable)
- Paths, bodies and responses were already DeepSeek's native API shapes. The Lovable gateway
  only proxied them:
  - `POST /chat/completions` with `model: "deepseek-flash"` or `"deepseek-v4-pro"`,
    `thinking: { type: "disabled" }`, `response_format: { type: "json_object" }`
  - `POST /v1/tools/asr` (multipart `file`, 16-bit mono WAV)
  - `POST /v1/tools/tts` (`{ text, format: "wav" }`)
  - `GET /user/balance`
- No other file referenced the Lovable AI gateway, `LOVABLE_API_KEY`, or `UDC_DEEPSEEK_API_KEY`
  (the other `@lovable.dev/*` usages are auth, Vite config and error reporting, outside this
  change). `AGENTS.md` and `.lovable/plan/...` mention them but are documentation/instructions.
- Calls are **server-only** already: the browser only calls TanStack Start server functions
  (`src/lib/ai.functions.ts`: `getAiStatus`, `transcribeSpeech`, `checkMoment`,
  `answerQuestion`, `speakQuestion`, `summarise`), each guarded by `requireSupabaseAuth`.
  Those handlers dynamically import `src/lib/deepseek.server.ts` and `src/lib/ai.server.ts`.
  The DeepSeek key never reaches client code.

### After

- `src/lib/deepseek.server.ts` calls DeepSeek's API directly at `https://api.deepseek.com`
  (or `DEEPSEEK_BASE_URL`) with a single server-side key, `DEEPSEEK_API_KEY`, sent as
  `Authorization: Bearer <key>`. No Lovable key or headers are used.
- Request/response shapes are unchanged (same paths, `thinking: disabled`, JSON mode, ASR/TTS
  formats, token-usage fields, error mapping and busy-retry policy).
- New env overrides (all optional except the key):
  - `DEEPSEEK_API_KEY` — DeepSeek API key (required for AI features; server-only, never `VITE_*`).
  - `DEEPSEEK_BASE_URL` — default `https://api.deepseek.com`. Trailing slashes and a trailing
    `/v1` are stripped so `https://api.deepseek.com/v1` also works. Must be a DeepSeek-compatible
    root (it must serve `/chat/completions`, `/v1/tools/asr`, `/v1/tools/tts`, `/user/balance`).
  - `DEEPSEEK_MODEL_FLASH` — model name sent for the app's logical `deepseek-flash` model
    (default `deepseek-flash`; e.g. `deepseek-chat`).
  - `DEEPSEEK_MODEL_PRO` — model name sent for the app's logical `deepseek-v4-pro` model
    (default `deepseek-v4-pro`).
  - `UDC_DEEPSEEK_API_KEY` — read **only as a fallback** if `DEEPSEEK_API_KEY` is unset, so an
    existing Lovable deployment's DeepSeek connection key can be reused during migration. Remove
    it once `DEEPSEEK_API_KEY` is set.
- `LOVABLE_API_KEY` is no longer read anywhere in `src/`.
- No new server process, port, or edge function was added. The existing TanStack Start server
  handles the AI server functions in the same process as the website. The code uses only
  standard `fetch`/`Headers`/`FormData`/`Blob` APIs and `process.env`, so it works in Node 18+
  and in the current Nitro build target.

### DeepSeek API verification (docs checked 2026-12-29)

Official docs (`https://api-docs.deepseek.com`) confirm the exact contract the app uses:

| App call | DeepSeek endpoint | Notes |
| --- | --- | --- |
| picture/speech checks (vision) | `POST /chat/completions` | model `deepseek-flash` (V4.1-Flash, vision supported), `thinking: {type:"disabled"}`, `response_format: {type:"json_object"}`, usage has `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` / `completion_tokens` |
| final summary / merge | `POST /chat/completions` | model `deepseek-v4-pro` (text only, no vision — matches usage) |
| duplicate comparison | `POST /chat/completions` | model `deepseek-flash` |
| speech to text | `POST /v1/tools/asr` | multipart `file` (16-bit PCM WAV or Ogg Opus) → `{text, duration_ms}` |
| text to speech | `POST /v1/tools/tts` | JSON `{text, format:"wav"}` → `audio/wav`; default voice `stella` |
| status/balance check | `GET /user/balance` | `{is_available, balance_infos:[{currency,total_balance}]}` |

Auth is `Authorization: Bearer <DEEPSEEK_API_KEY>`. `deepseek-flash` and `deepseek-v4-pro` are
the current documented model names; `deepseek-chat`/`deepseek-reasoner` are not needed by
default (the overrides exist if you want them).

## Files changed

- `src/lib/deepseek.server.ts` — replaced the Lovable connector gateway URL/auth with direct
  DeepSeek calls via `DEEPSEEK_API_KEY`, added `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL_FLASH`,
  `DEEPSEEK_MODEL_PRO`, exported `baseUrl()` and `apiModel()`, kept error mapping
  (401/403→`key`, 402→`balance`, 429/5xx→`busy` with 800 ms / 2500 ms retries, otherwise
  `failed`), token parsing, JSON parsing, ASR/TTS/balance parsing unchanged.
- `src/test/deepseek.test.ts` — new unit tests (mocked `fetch`) covering URLs/headers/body,
  env overrides, ASR/TTS/balance shapes, error mapping, busy retries, missing key and the
  `UDC_DEEPSEEK_API_KEY` fallback.

Unchanged (but relevant): `src/lib/ai.server.ts`, `src/lib/ai.functions.ts`,
`src/lib/ai-rules.ts` (model names and prices), `src/lib/recorder/ai-pipeline.ts`,
`src/routes/_authenticated/record.tsx`, `src/lib/ai-prompts.ts`.

## Environment variables

Required in the **app server runtime** environment (not browser-exposed, do not prefix `VITE_`):

```env
DEEPSEEK_API_KEY=<your DeepSeek API key from https://platform.deepseek.com/api_keys>
```

Optional:

```env
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL_FLASH=deepseek-flash
DEEPSEEK_MODEL_PRO=deepseek-v4-pro
```

Notes for whoever writes `.env.example` / Coolify env docs (this subagent did not edit those):

- The key must be present when `vite build`/runtime serves requests, but it is only read at
  request time via `process.env` in server code. Do **not** put it in `.env` as `VITE_*`.
- Existing app env vars still needed by the rest of the app: `SUPABASE_URL`,
  `SUPABASE_PUBLISHABLE_KEY` (plus `VITE_SUPABASE_*` for the client), `APP_ENCRYPTION_KEY`
  (GitHub/Linear keys), and whatever auth/cron setup another agent documents.
- `LOVABLE_API_KEY` and `UDC_DEEPSEEK_API_KEY` are no longer required for AI.

## Running / deploying self-hosted

No extra service is needed:

- Dev: `bun install` (or npm), set `DEEPSEEK_API_KEY` in the server environment, then `bun run dev`
  (or `npm run dev`). Open the app, sign in, and the record page's "New recording" screen calls
  `getAiStatus` → `GET /user/balance`; a valid key shows no AI notice, an empty balance shows
  the balance notice, an unreachable/invalid key shows the "can't be reached" notice.
- Production: build and start the app as documented by the main self-hosting/Coolify guide.
  Give the app container `DEEPSEEK_API_KEY` (and any optional overrides) at runtime. It needs
  outbound HTTPS (443) to `api.deepseek.com` (or the host set in `DEEPSEEK_BASE_URL`). No new
  port, process, or volume.
- Supabase edge functions: none are involved. All AI server functions run in the TanStack Start
  server; the database/storage side is `add_session_usage` (RPC) and normal table/storage calls
  from `ai.server.ts`/`ai.functions.ts`, unchanged.
- If the deployment still has the Lovable connector configured, it is now unused by the code and
  can be disconnected in Lovable once `DEEPSEEK_API_KEY` is set.

## Verification run

All run on 2026-12-29 in `/Users/jappy/code/jappyjan/qa-recorder` (node_modules installed with
`bun install --frozen-lockfile`; no lockfile changes):

- `bunx vitest run src/test/deepseek.test.ts` → 1 file, 9 tests passed.
- `bun run test` → 4 files, 28 tests passed.
- `bunx tsc --noEmit` → passed (no output).
- `bun run build` → succeeded (Nitro build, `.output/` generated).
- `bunx eslint src/lib/deepseek.server.ts src/test/deepseek.test.ts` → no issues.
- Bundle check:
  - `.output/public` (client) has **no** matches for `DEEPSEEK`, `api.deepseek.com`,
    `connector-gateway`, or `UDC_DEEPSEEK` — key logic is absent from browser code.
  - `.output` has no `connector-gateway` references.
  - `.output/server/_ssr/deepseek.server-*.mjs` contains `api.deepseek.com` and
    `DEEPSEEK_API_KEY` only in the server bundle.

Not verified with a live DeepSeek key (none was available/used): the shapes above were checked
against DeepSeek's official docs and mocked-fetch unit tests, not by spending real credits.
A real-key smoke test (open the record page to hit `/user/balance`, run a short recording with
speech and one frame) is still recommended.

## Remaining risks / notes

- **No live-key test**: if DeepSeek changes model access or the account lacks ASR/TTS, the
  relevant calls return DeepSeek's error status; app maps it to `key`/`balance`/`busy`/`failed`
  exactly as before. Check `GET /user/balance` first with a new key.
- **Cost estimates with model overrides**: `modelCost()` in `src/lib/ai-rules.ts` prices the
  logical models `deepseek-flash`/`deepseek-v4-pro`. If you override
  `DEEPSEEK_MODEL_FLASH`/`DEEPSEEK_MODEL_PRO` to other models, usage cost shown in the app still
  uses those two price tables; update `USD_PER_MILLION` if that matters.
- **Base URL path**: `DEEPSEEK_BASE_URL` is expected to be a DeepSeek API root. A trailing `/v1`
  is stripped; a custom proxy that expects `/v1/chat/completions` on a non-DeepSeek path layout
  may need adjustment. Official DeepSeek accepts `/chat/completions` at the root.
- **Timeouts**: unchanged from before — there is no explicit request timeout; busy/5xx responses
  are retried at 800 ms and 2500 ms inside `deepseek.server.ts`, and the client-side AI pipeline
  keeps its own retry/backoff. Network failures still surface as a generic `failed` problem and
  are queued for later by the recording pipeline.
- **Runtime dependency**: the server process must expose env vars via `process.env` (Node/Nitro
  style). If the build target changes, keep `DEEPSEEK_API_KEY` available to server handlers and
  outbound `fetch` allowed.
- **Migration fallback**: `UDC_DEEPSEEK_API_KEY` remains as a fallback only; remove it after
  setting `DEEPSEEK_API_KEY` so there is a single source of truth. Do not set either with a
  `VITE_` prefix.
- **`ai.functions.ts` error messages**: the UI messages ("DeepSeek refused the key…",
  "Your DeepSeek balance is used up…") are unchanged and still accurate for direct DeepSeek.
- **Lovable connector cleanup**: `bunfig.toml` still contains `@lovable.dev/*` package entries
  and `AGENTS.md` still instructs keeping calls on Lovable's gateway; both are outside this
  change's scope (AGENTS.md is Lovable-managed and must not be hand-edited per its own rules).
