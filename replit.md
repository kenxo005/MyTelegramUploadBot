# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server + Telegram bot locally

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.

## Telegram URL → Telegram Bot

The `api-server` artifact also runs a Telegram bot that downloads any direct
URL and sends the file back to the user.

- Entry point: `artifacts/api-server/src/bot/index.ts` (started from `src/index.ts`)
- Modules:
  - `bot/handlers.ts` — message routing and the download → upload pipeline
  - `bot/download.ts` — `aria2c -x16` for max throughput, `got` stream fallback
  - `bot/progress.ts` — progress-bar formatter and edit-message throttle
- Required secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`
- Uses `gramjs` (MTProto) so the bot can upload files up to ~2 GB (the regular
  Bot API caps uploads at 50 MB).
- System dep: `aria2` (multi-connection downloader) — installed via Nix.
- Session is persisted to `.telegram-bot-session` (gitignored).
- Files are downloaded into `os.tmpdir()` and removed after upload.
