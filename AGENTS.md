# AGENTS.md

A [Hono](https://hono.dev) app running on Node.js. The Hono app is `src/app.ts` (default export); `src/index.ts` serves it with `@hono/node-server` on port 3000.

## Run

The commands below are written for npm. If the project has a `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`, use that package manager instead.

- `npm install`
- `npm run dev` starts the server with tsx in watch mode. It is for humans; do not start it to check your work.
- `npm run build` compiles with tsc to `dist/`, then injects/uploads Sentry
  source maps when `SENTRY_AUTH_TOKEN` is set; `npm start` runs it.

`tsconfig.json` typechecks every source file, including the root-level
`trigger.config.ts`, so it cannot pin `rootDir`/`outDir`. `tsconfig.build.json`
adds those back and limits the emit to `src/`, which is what `npm run build` uses.

## Sentry

Sentry project `torciv/ai-assistant` watches the Hono app and the Trigger.dev
worker. Both need `SENTRY_DSN`; deployed services need
`SENTRY_ENVIRONMENT=production`. Trace sampling defaults to 1.0 locally and 0.1
when `SENTRY_ENVIRONMENT=production`, otherwise use
`SENTRY_TRACES_SAMPLE_RATE`. The Node SDK auto-detects
`RAILWAY_GIT_COMMIT_SHA` as the release on Railway.

- `instrument.mjs` is loaded before the app by `--import` in the `dev` and
  `start` scripts. It loads `.env`, initializes Sentry, sends `console.warn` and
  `console.error` messages as Sentry logs, and leaves Hono and Vercel AI
  instrumentation to the SDK defaults. Request bodies, headers, cookies, user
  info, query params, GenAI content, database query data, and stack locals are
  disabled in `dataCollection`.
- `src/trigger/init.ts` is auto-loaded by Trigger.dev. It initializes Sentry
  with `defaultIntegrations: false`, because Trigger.dev runs its own
  OpenTelemetry, and registers `tasks.onFailure` to capture exhausted task
  failures with task, run, attempt, environment, and deployment metadata.
  `beforeSend` fills Sentry's environment and release from the Trigger.dev
  context. It also enables Sentry's Vercel AI integration plus the
  `ConversationId` integration so AI SDK `gen_ai` spans from the Telegram agent
  reach Sentry. Trace sampling uses `SENTRY_TRACES_SAMPLE_RATE` (default 0.1 in
  production and 1 elsewhere). The agent run sets Sentry's conversation ID from
  the chat session ID and attaches the Clerk user ID when available.
- Source maps: `tsconfig.build.json` emits them, and
  `scripts/sentry-sourcemaps.mjs` injects debug IDs and uploads `dist/` after
  `tsc` when a token is present. Trigger.dev deploy uploads use the Sentry
  esbuild plugin in `trigger.config.ts`. Set `SENTRY_AUTH_TOKEN` to a Sentry
  org auth token with the `org:ci` scope; keep it in `.env` or platform secrets
  and never commit it. `SENTRY_ORG=torciv` and `SENTRY_PROJECT=ai-assistant` are
  needed for the Railway build.

## Background tasks (Trigger.dev)

Background tasks live in `src/trigger/` and are configured by `trigger.config.ts`
(project `proj_jvabspvrxoemofjssgpr`, `dirs: ["./src/trigger"]`, `maxDuration: 300`).
The CLI is not a project dependency, so run it from the project root:

- `npx trigger.dev@latest login` — authenticate once (opens a browser).
- `npx trigger.dev@latest dev` — run the development worker; it needs
  `TRIGGER_SECRET_KEY` (dev key, `tr_dev_...`) in `.env`. That key is local only;
  never sync it to Railway (see "Railway deployment" below).

Import everything from `@trigger.dev/sdk` (never `@trigger.dev/sdk/v3`), export
every task including subtasks, use the built-in `fetch`, and never wrap `wait.*`,
`triggerAndWait` or `batchTriggerAndWait` in `Promise.all`. Keep
`@trigger.dev/sdk` and `@trigger.dev/build` pinned to the same exact version, or
the CLI refuses to start.

The Trigger.dev MCP server is wired into this Harness profile by the local bundle
in `.dsh-bundles/trigger-mcp/`: its tools appear as `mcp__trigger__*` and load on
demand via `mcp__trigger__load_tools`. It pins the CLI to 4.9.7 and points at
this project; environment-scoped calls default to `dev` but can target
`staging`, `preview` or `prod`, so name the environment you mean. The Trigger.dev
agent skills live in `.agents/skills/trigger-*` and are announced by the marked
block at the end of this file; load one before changing task code.

## Telegram AI bot

The bot is a Trigger.dev `chat.agent` behind a Hono ingress at
`POST /telegram/webhook` and a Trigger.dev hosted webhook. Hono verifies
Telegram's secret (`TELEGRAM_WEBHOOK_SECRET`), accepts private chats only, and
looks up `message.from.id` in `channel_identifiers` (`src/schema.ts`).
Unlinked senders get a Clerk device-authorization link and short code, and the
`telegram-link-account` task polls Clerk until approval and saves the Telegram
user -> Clerk user row. Linked senders are gated in Hono by their Clerk Billing
plan slug (`pro`): non-Pro users get a reply linking to the hosted Account
Portal billing tab (`/user/billing`), while active Pro users are forwarded to
the Trigger.dev `telegram` endpoint with `clerkUserId` attached. Group messages,
unlinked senders, and non-Pro users never start the agent.

- `src/trigger/telegram.ts` declares the `telegram` webhook endpoint
  (`webhooks.custom` with a `shared-secret` header check on
  `X-Telegram-Bot-Api-Secret-Token`, deduplicated on `update_id`), plus its two
  subscribers: a `chat.channels.custom` connector (`createTelegramChatChannel`,
  exported as `telegramChatChannel`) that turns each message into a turn of the
  agent (`TEXT_UPDATE_FILTER`, which accepts text, captions and file messages:
  document, photo, audio, voice, video, video_note and animation), and a
  `webhook()` task that answers a private chat's messages with no text and no
  file (`NO_TEXT_UPDATE_FILTER`, which leaves groups alone so service messages
  stay silent). Both filters require a private chat and, by default,
  `event.clerkUserId != null`; `TELEGRAM_REQUIRE_CLERK_ID=false` is only for
  the cutover deploy that runs before Telegram points at Hono. One endpoint
  means Telegram needs one URL, and that URL is now Hono's `/telegram/webhook`.
  The webhook registers `allowed_updates: ["message"]`, which already covers
  files.
- `src/routes/telegram.ts` is the Hono ingress. `defaultForward` posts to
  `TRIGGER_TELEGRAM_WEBHOOK_URL` with `TRIGGER_TELEGRAM_WEBHOOK_SECRET` as the
  endpoint's shared-secret header. Unlinked senders start a Clerk public-client
  device authorization (`src/clerk/device-auth.ts`, issuer
  `CLERK_FRONTEND_API_URL`, client id `CLERK_OAUTH_CLIENT_ID`), trigger
  `telegram-link-account` via `tasks.trigger`, and receive a connect reply.
  Linked senders are checked with `ClerkBilling.hasActivePlan(userId, 'pro')`
  (`src/clerk/billing.ts`, Clerk Backend API `GET /v1/users/{id}/billing/subscription`
  with `CLERK_SECRET_KEY`); only an active subscription item whose plan slug is
  `pro` is forwarded. Non-Pro users receive the hosted Account Portal billing
  link (`src/clerk/account-portal.ts`): `CLERK_ACCOUNT_PORTAL_URL` when set,
  otherwise `display_config.user_profile_url` from the Frontend API environment
  plus `/billing`.
- `src/trigger/telegram-link.ts` waits for approval with durable `wait.for`,
  resolves the Clerk user via `/oauth/userinfo`, and upserts
  `channel_identifiers` via `src/channel-identifiers.ts`; `runTelegramLink`
  in `src/telegram/link-flow.ts` holds the testable polling flow.
- Inbound files become `UIMessage` parts on the channel turn
  (`src/telegram/inbound.ts`, `src/telegram/files.ts`). Their synthetic
  `https://telegram-files.invalid/...` URLs are resolved by the channel's
  `download` hook via `getFile` + the Bot API file URL; the hook also stages the
  bytes in the Clerk-scoped Daytona workspace under `uploads/` (20 MB download
  limit). The synthetic URL carries the Clerk user id (or the legacy chat id
  during cutover), not the session's bound chat handle.
  Natively readable images/PDF/audio/video/text reach the model as file parts;
  `src/telegram/attachments.ts` extracts office-document text in the sandbox
  before the model call.
- `src/trigger/telegram-agent.ts` is the agent (`telegram-bot`). Each linked
  Clerk user maps to one durable session through
  `telegram:{event.clerkUserId || event.message.chat.id}` (the fallback is only
  for the cutover window),
  and the conversation lives in the transcript storage: `storage` is set to
  `defaultStorage`, the platform's per-`chatId` snapshot, so memory survives run
  boundaries without a database and without history in the webhook payload.
  Its `tools` is a per-turn function spreading `firecrawlTools` and
  `createDaytonaTools({ chatId })`; `run` preprocesses attachments and passes the
  resolved tool set to the managed `streamText` with `stepCountIs(12)`.
- Replies are posted from the worker through the Bot API:
  `src/telegram/api.ts` and `src/telegram/reply.ts` (plain text, quoting the
  original message). `src/telegram/outbound.ts` extracts files from
  `sandbox_send_file` tool outputs; `send` uploads the reply text with
  `sendMessage` and each queued file with multipart `sendDocument` (50 MB upload
  limit). Tool output is `{ ok, message, attachments }`; `planTelegramOutbound`
  maps `ChannelReply` to `{ text, files }`. Bot tokens never go into error
  messages. `TELEGRAM_BOT_TOKEN`, `DATABASE_URL`, `CLERK_FRONTEND_API_URL`,
  `CLERK_OAUTH_CLIENT_ID`, `AI_GATEWAY_API_KEY`, `FIRECRAWL_API_KEY` and
  `DAYTONA_API_KEY` therefore have to exist in the Trigger.dev environment —
  `npx trigger.dev@latest dev` reads `.env`, deployed environments need them on
  the Environment Variables page. The endpoint's signing secret is set in
  Trigger.dev and matches Railway's `TRIGGER_TELEGRAM_WEBHOOK_SECRET`.
  `src/config.ts` still loads `.env` (existing environment variables win) and
  validates each variable lazily.
- Live web lookups come from the Firecrawl SDK (`src/firecrawl/client.ts`, direct
  dependency `firecrawl`). `src/tools/firecrawl.ts` exposes `web_search`
  (Firecrawl search over `sources: ['web', 'alexandria']`, returning compact web
  results plus full structured-data tool contracts), `read_page` (scrape one
  URL) and `run_data_tool` (execute a discovered provider/capability via
  `scrape({ alexandria })`). The tools are registered in `telegram-agent.ts` on
  both `chat.agent({ tools })` and the managed `streamText`, with
  `stopWhen: stepCountIs(12)`. Tool calls have per-operation timeouts, clip
  oversized results, catch failures (logging them server-side and returning a
  safe recovery hint), and never surface Firecrawl/Alexandria names in
  customer-facing replies. `FIRECRAWL_API_KEY` is required for lookups.
  The agent's `TELEGRAM_AGENT_INSTRUCTIONS` tell the model to use the tools for
  live/local/structured questions without the customer naming a service; keep
  those instructions and the tool descriptions aligned when changing tools.
- Daytona sandboxes live in `src/daytona/workspace.ts` (`daytonaWorkspace`,
  `DaytonaWorkspaces`) and are created lazily per linked Clerk user (v0 SDK namespace
  because the configured `DAYTONA_API_KEY` authenticates against the v0 API;
  v2 returns 401). Sandboxes carry the labels `ai-assistant-telegram=1` and
  `telegram-chat-id=<clerkUserId>` (the session id's `telegram:` prefix is stripped
  by `sandboxChatId`), auto-stop after 15 minutes idle, archive after
  3 hours stopped, and auto-delete after 24 hours stopped. The workspace is
  `/home/daytona/workspace` with `uploads/` and `outputs/`; `#getSandbox`
  refreshes/restarts a stopped sandbox before each operation. Python runs from
  the workspace through a base64 shell command so relative paths work; the
  first Python call waits for a background prewarm of pymupdf/reportlab/
  python-docx/openpyxl/python-pptx. `sandbox_send_file` stat-checks the file and
  emits attachment metadata containing the sandbox id and absolute path; the
  channel send downloads those bytes with `downloadArtifact` before uploading.
- `src/tools/daytona.ts` exposes `sandbox_list_files`, `sandbox_read_file`,
  `sandbox_write_file`, `sandbox_run`, `sandbox_send_file`, and optional desktop
  tools `computer_start`, `computer_screenshot` (returns a JPEG tool content
  part via `toModelOutput`) and `computer_action` (click/double_click/move/drag/
  scroll/type/press/hotkey). All sandbox paths are confined to the workspace;
  tool failures are logged server-side and return a safe recovery hint.

`AI_MODEL` selects the Gateway model slug (default
`openai/gpt-5.4-nano`); any `provider/model` from
https://ai-gateway.vercel.sh/v1/models works.

- `npm run telegram:webhook set <hono-webhook-url>` registers the Hono URL with
  `setWebhook` (passing `TELEGRAM_WEBHOOK_SECRET` as `secret_token`); `info`,
  `delete` and `me` are also available.
- `npm run test:telegram` runs `test/telegram.test.ts`: message mapping, session
  keys/filters, inbound file parts, the download hook, reply planning and the
  channel egress (including `sendDocument` multipart uploads), with a fake Bot
  API and no network, real token or Gateway credits.
- `pnpm test:daytona` runs `test/daytona.test.ts`: workspace path confinement,
  the sandbox tools, queued file delivery, computer-use output shaping, and
  attachment text extraction, with a fake workspace and no network.
- `pnpm test:firecrawl` runs `test/firecrawl.test.ts`: lookup-tool input/output
  shaping, truncation, error sanitization, and the agent instructions, with a
  fake Firecrawl client and no network, API key or credits.
- `pnpm test:telegram-link` runs `test/telegram-link.test.ts`: Hono ingress
  verification, linking decisions, device-flow polling, and the connect reply.
- `pnpm test:clerk-billing` runs `test/clerk-billing.test.ts`: Clerk Billing
  subscription lookup and plan-slug gating with a fake Clerk API.
- `npm run test:api` covers the Hono app, including that `/telegram/webhook`
  rejects a request without Telegram's secret.

## Railway deployment

Railway's service environment holds the production values; `.env` is a
development file. Its `TRIGGER_SECRET_KEY` is a dev key (`tr_dev_...`) and must
never overwrite Railway's production Trigger-only key.

- Whenever environment variables are synced to Railway — the `use-railway`
  skill's env sync, `mcp__railway__set_variables`, or
  `railway variables --set` — exclude `TRIGGER_SECRET_KEY`. Read the keys from
  `.env`, drop that one, and push the rest.
- Never include it "to be safe", in a dumped `.env`, or in any bulk set: Railway
  already has the production key there, and setting variables triggers a
  redeploy, so an overwrite breaks production tasks. Changing it is a separate,
  explicit action a human asks for by name.
- After a sync, confirm `TRIGGER_SECRET_KEY` is still present and was not
  replaced (`list_variables` reports sealed variables by name only, so its value
  cannot be read back).

## Hono CLI

Run `npx hono --help` first, and use the CLI instead of a dev server.
The app is not at the default path, so pass `src/app.ts` to every command:

```
npx hono routes src/app.ts
npx hono batch test/api-regression.jsonl src/app.ts
```

## Docs

Fetch https://hono.dev/llms.txt to find the page, then fetch it with the `Accept: text/markdown` header, for example `curl -H "Accept: text/markdown" https://hono.dev/docs/guides/best-practices`.

<!-- TRIGGER.DEV SKILLS START -->
## Trigger.dev agent skills

This project has Trigger.dev agent skills installed in `.agents/skills/`. Before writing or changing Trigger.dev code (background tasks, scheduled tasks, realtime, or chat.agent AI agents), load the most relevant skill: `trigger-authoring-chat-agent`, `trigger-authoring-tasks`, `trigger-chat-agent-advanced`, `trigger-cost-savings`, `trigger-getting-started`, `trigger-realtime-and-frontend`.
<!-- TRIGGER.DEV SKILLS END -->
