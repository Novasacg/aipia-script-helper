# AGENTS.md

Compact operational guide for agents. Deep architecture context lives in `CLAUDE.md` — read it before non-trivial work.

## Commands

```bash
npm run dev        # node --watch + --env-file-if-exists=.env, auto-restart (dev)
npm start          # production
npm test           # node --test "test/*.test.ts"
npm run typecheck  # tsc --noEmit — run after EVERY change
node --test "test/parser.test.ts"  # single test file
```

Run `npm run typecheck && npm test` after every change. Both must pass.

## Critical gotchas (each has bitten this repo before)

- **No build step.** Node native TS type stripping (need Node ≥ 22.6, prod uses 24). Do not run `tsc` to emit, do not add a build script.
- **`--env-file-if-exists=.env` does NOT override shell env vars** that already exist. If local dev acts weird, check your shell for stale `ANTHROPIC_*` / `OPENAI_*` exports.
- **Frontend cache: bump `?v=N` on every JS/HTML/CSS change** in `public/index.html` / `public/admin.html` and in every intra-module `import "./x.js?v=N"` line. Static js/css is cached 5 min (`max-age=300`); missing a bump serves stale scripts. All intra-imports in `main.js`/`admin.js`/`api.js`/`reader.js`/`annotations.js`/`print-export.js` are versioned — when you edit a module, bump its `?v=` at every import site.
- **CSP IIFE hash: `server-node.ts` defines `THEME_IIFE_HASH`** allowlisting the inline theme-flash-prevention `<script>` in both HTML pages. If you change that IIFE, recompute the sha256-base64 and update the constant or dark-mode first-paint breaks.
- **Font template file: `public/css/fonts-noto-serif-sc.css` is `readFileSync`'d at startup** (`server-node.ts`). Deleting it breaks startup. `/css/font-assets.css` is a dynamic route, NOT a static file — never create a static file with that name. Fonts are local `/fonts/noto-serif-sc/` (101 woff2 slices); deploy must carry them.

## Architecture constraints

- **Platform-agnostic core.** `src/app.ts` `createApp({store, config})` must not touch `process.env`, `fs`, or Node-only APIs. Only `server-node.ts` injects `FsStore` + `process.env`. In `src/core/*` and `src/routes/*`, use the injected `store` (`KVStore`) and `config` only. Crypto/hash → WebCrypto (`core/hash.ts`, `core/users.ts`), never Node `crypto`.
- **All persistence goes through `KVStore`** (`storage/types.ts`). `FsStore` writes `.data/{namespace}/{key}.json`. `.data/` is all runtime data (gitignored).
- **Three-layer cache + version invalidation.** `article:` (raw HTML, permanent) → `script:` (parsed) → `ann:` / `an:` (annotations + one complete analysis). Annotation keys validate `PROMPT_VERSION` + config/pipeline fingerprint. Analysis keys contain `contentHash.slice(0,8)` + `ANALYSIS_PROMPT_VERSION` + config fingerprint + full input fingerprint. When parser or prompts change, bump the matching version.
- **`contentHash` is derived from paragraph `{id,type,role,text}`.** Parser changes that alter this hash will "lose" existing annotations/analysis (cache miss → recompute, costs LLM money).
- **Cache namespaces:** `article:` `script:` `ann:{id}:{hash8}` `an:{id}:{hash8}:{fingerprint}` `user:` `session:` `lib:{slug}:{id}` (personal bookshelf) `quota:{slug}:{date}` `config:settings` `bmtoken:{slug}` / `bmtoken-hash:{sha256}` (bookmarklet token v2: one per user, 90 days, hashed only; plaintext returned once by `POST /api/me/bookmarklet-token/rotate`). Legacy `bookmarklet-session*` keys are purged at startup. Old `an-score:` / `an-aiprob:` / `an-ovw:` / `ann-guide:` / `ann-rag:` data is only cleaned during hard deletion.

## LLM client quirks (`core/llm.ts`)

- Two protocols via `createLlmClient(config)`: `anthropic` or `openai` (`LlmProvider` type is strictly those two).
- **Anthropic / Opus 4.8: NEVER send `temperature` or `budget_tokens`.** Only `thinking:{type:"adaptive"}`. Violation → 400. All param handling集中 in `core/llm.ts`.
- **OpenAI baseUrl must point at `/v1`**, not the website domain (returns HTML; there's a guard that errors out). Sub-protocol via `openaiCompatFormat` / admin「协议」下拉: `responses` (`/responses` + `text.format`) / `chat` (`/chat/completions`) / `gemini`. `sub2api.piaxi.fun` auto-inferred as `responses` when unset.
- Default model: `gpt-5.5` via `https://sub2api.piaxi.fun/v1`, auto-adds `service_tier:"fast"` + `reasoning:{effort:"high"}` (default; `.env` `OPENAI_REASONING_EFFORT`, admin可改).
- `codex` / ChatGPT OAuth channel is removed. `core/settings.ts:191,244` still defensively filters `codex` from legacy `config:settings` — **keep those filters**, production may hold historical codex presets.

## Admin / task routing

- **4 LLM tasks** each pick a preset: `annotate` / `analysis` / `moderate` / `structure`. Legacy `score` / `aiProb` / `overview` assignments normalize into `analysis`. Resolve chain: task assignment → default preset → `.env` fallback.
- Model config endpoints: `/api/admin/presets` (POST/DELETE), `/api/admin/assignments` (PUT), `/api/admin/default-preset` (PUT). `/api/admin/settings` PUT only handles limits + moderation/bookmarklet toggles — it does NOT accept model fields.
- Analysis is one request and one cache: `POST /api/analysis/:id` generates the complete result; `GET /api/analysis/:id` returns the cached result or `null`.

## Auth

- Session token (from `/api/login`, 90d) → `ACCESS_TOKEN` (shared identity, `.env`). No token = reject. No anonymous admin, no static admin password. `app.ts` middleware sets `c.get("identity")`; `/api/admin/*` additionally requires `isAdmin`. Password = PBKDF2 + salt; disabling/resetting a user revokes all their sessions.
- Secrets live only in the server `.env` (systemd `--env-file`): LLM keys, `AIPIAXI_API_AUTH_KEY` (upstream detail API, injected via `createApp` → `setAipiaxiAuthKey`). Never hard-code them.
- Limits: `/api/*` JSON bodies ≤ 1MB (`/api/import` 40MB, `/api/import-file` own limit); model-spending POSTs (annotate, analysis, ai-style, upload) are rate-limited per user (6/min) and per IP (15/min), admins exempt (`src/http/rate-limit.ts`).
- Tags: `tags:{id}` / `tagsug:{id}:{slug}` are outside contentHash; changing them never invalidates caches. Backfill: `node --env-file=.env src/cli/backfill-tags.ts [--generate]` (dry-run by default). New scripts are tagged in the background on save (`AutoTagger`, wired in `server-node.ts` via `script-events.ts`); the `pia-tag-backfill.timer` (04:00 Asia/Shanghai, `scripts/systemd/`) is the safety net, max 30/run.
- Deploy: `scripts/deploy.sh --smoke-script <id>` (backup → upload → restart → smoke → auto-rollback).

## Deploy (production = piaxi.fun)

- Server: piaxi.fun. Code at `/opt/pia`, service user `ubuntu`, `systemctl restart pia`, logs `journalctl -u pia`. Node 24 + Caddy reverse proxy. SSH login stays in local ops notes, not in this file.
- Upload changed `src/` + `public/` via rsync (exclude `.data/`, `node_modules`, `*.bak`, `.DS_Store`), then `chown -R ubuntu:ubuntu /opt/pia/src /opt/pia/public && systemctl restart pia`. macOS tar/rsync may scatter `._*` AppleDouble files — clean them.
- Local DNS may be hijacked by proxy tools → use `curl --resolve piaxi.fun:443:192.0.2.1 https://piaxi.fun/` to verify HTTPS, or test on the server with `curl -I http://127.0.0.1:4173/`.
- After deploy: verify `/api/health`, check `journalctl -u pia` for startup errors, confirm CSP header present on `/` and `/admin.html`.
- **First-deploy of the bookshelf isolation feature**: run `POST /api/admin/migrate-library` once (idempotent) or existing users' lists will be empty.
