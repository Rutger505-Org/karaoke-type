# karaoke-type

Type along to song lyrics in sync with the music (inspired by memetrollsXD/karaoketype, with permission). Based on Rutger505-Org/nextjs-template: same stack, CI/K3s deploy, general recipes and pitfalls, see that repo's AGENTS.md. This file = where and how to change what is specific here.

## Commands

```bash
bun run --silent lint          # 0 warnings allowed (CI)
bun run --silent typecheck     # tsc (CI); the build ignores type errors
bun test --only-failures       # CI; unit tests in src/lib/*.test.ts, no DB/network
bun test --only-failures src/lib/game.test.ts -t skip   # one file / name
bun db:generate -- --name "<name>" && bun db:migrate
cp .env.example .env && docker compose up -d db && bun db:migrate && bun dev       # songs come from the live CDN
```

## Map

- `src/lib/` (pure, tested):
  - `lyrics.ts`: `KaraokeLine`/`KaraokeWord`, `buildKaraokeLines` (timing, grace period), `normalizeText`/`normalizeChars`, `compareChars` (case-sensitive), `activeWordIndex`.
  - `game.ts`: `createGame`, `gameReducer` (`GameState`, `GameAction`), `currentLine`, `isLineActive`, `skipTargetMs` + `SKIP_*`.
  - `scoring.ts`: `scoreLine`, `comboMultiplier`, `computeStats` + the point constants.
  - `catalog.ts`: zod `indexSchema`/`songSchema` of the CDN catalog (schema 1), `toSong`.
  - `error-report.ts`: `trpcErrorReport`, `authErrorReport` (which browser errors are unexpected), `rootCause`.
  - `display-name.ts`: `displayNameSchema`, `publicDisplayName`, `hasDisplayName`. `callback-url.ts`: `safeCallbackUrl`, `postSignInUrl`.
- `src/server/catalog.ts`: `getSongIndex`, `getSong`, `isPublishedSong`; fetches `SONGS_BASE_URL`, revalidates every 60 s.
- `src/server/admin.ts`: `isAdmin`, `isAdminEmail`. `src/server/auth.ts`: magic-link rules, `databaseHooks` for names.
- `src/server/discord.ts`: `sendDiscordMessage`, server-only. `src/server/report-client-error.ts`: `reportClientError`, public server action, called through `src/client/report-error.ts`.
- `src/server/api/trpc.ts`: template procedures + `adminProcedure`. Routers: `account.ts` (`setName`), `score.ts` (`submit`, `top`), `song-request.ts` (`create` public, the rest admin).
- `src/server/db/schema.ts`: auth tables + `score`, `songRequest` (open/added/rejected), `adminEmail`.
- `src/app/`: `page.tsx` song list; `play/[slug]/_components/game.tsx` (`Game`, `TypingArea`, `StatsBar`, `EndScreen`, `ScoreSubmission`, hooks `useUnpausable`, `useAudioStatus`) and `leaderboard.tsx`; `request/`, `admin/`, `account/`, `auth/continue/`, `api/health/` (readiness probe: env + database), `sign-in/`, `sign-up/`.
- `deploy/main.tf`: as the template, plus `BETTER_AUTH_URL` (without it auth POSTs fail with "Invalid origin" behind the ingress).
- `.github/workflows/ci.yaml`: production deploys only after lint, typecheck and tests pass; PR previews don't wait.

## Data flow

- Song: karaoke-type-songs publishes to the CDN → `server/catalog.ts` (zod) → `toSong` → `play/[slug]/page.tsx` → `Game`.
- Game: `audio.currentTime` is the clock → `requestAnimationFrame` tick and key input → `gameReducer` → `computeStats` → `EndScreen` → `score.submit` (checks the song is published) → invalidate `score.top`.
- Sign-in → `/auth/continue` → `/account` if nameless → callback url.
- Song request: `/request` → `songRequest.create` → table + Discord ping → `/admin`.

## Recipes

- **Game rule** (typing, skipping, line end): `lib/game.ts` or `lib/lyrics.ts` + test, then `game.tsx` only for input/drawing.
- **Points/combo**: constants and `scoreLine` in `lib/scoring.ts` + test. Existing scores are not recomputed; `score.submit` caps the values.
- **Catalog format**: change the schema in `lib/catalog.ts` and the songs repo together; the live CDN data must keep parsing during the switch.
- **Play screen look**: components in `game.tsx`; theme tokens in `src/app/globals.css`.
- **Leaderboard**: `score.top` → `leaderboard.tsx`; names only through `publicDisplayName`.
- **Admin action**: `adminProcedure` in `song-request.ts` → `admin/_components/admin-panel.tsx`.
- **Account/sign-in**: `server/auth.ts`, `callback-url.ts`, `auth/continue/page.tsx`; name rules in `display-name.ts` + test.
- **Adding a song**: not in this repo; compile + publish in karaoke-type-songs, then mark the request added on `/admin`.

## Rules

- **Merge to main** (Rutger): no PRs, never commit on `main` itself: branch in a worktree `../karaoke-type-<name>`, commit there, then in the main checkout `git pull --ff-only && git merge --no-ff <branch> && git push`. Overrides the template's branch/PR rules. Every merge redeploys prod once the checks pass.
- Nothing copyrighted (lyrics, audio) and no song pipeline/download tooling in this public repo; README/docs stay high level about where songs come from.
- Song pipeline + data live in the private repo Rutger505-Org/karaoke-type-songs (its `docs/songs.md`), published to `cdn.rutgerpronk.com/karaoke/`.
- Display names are public on leaderboards, never show emails there.
- Admin = whitelisted in `admin_email` (seeded in migration 0005, managed on `/admin`) AND `emailVerified` (magic link), so a password sign-up with someone else's address never gets admin.
- Files or symbols moved/renamed: update Map/Recipes here in the same change.

## Pitfalls

- Prod `https://karaoke-type.rutgerpronk.com`, previews (only when a PR is opened) `https://pr-<N>.karaoke-type.rutgerpronk.com`.
- Magic-link sign-up only for whitelisted emails (check in `sendMagicLink`); other unknown emails silently get no mail.
- Magic-link sign-ups have no name: every sign-in must land on `/auth/continue`. Better Auth's own endpoints can also set names, hence the `databaseHooks` validation.
- Discord (`DISCORD_WEBHOOK_URL`): only unexpected errors, never input or error messages. The tRPC route handler reports internal errors; browser errors go through `reportClientError`, which any visitor can call, so it only accepts known paths and codes.
- Deploy times out on the Deployment (`/api/health` never ready): usually a missing env var; check pod logs. The previous pod keeps serving.

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
