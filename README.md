# ai-assistant-template

A [Hono](https://hono.dev) app on Node.js and a Trigger.dev Telegram chat agent.
The bot answers through the [AI SDK](https://ai-sdk.dev) and
[Vercel AI Gateway](https://vercel.com/docs/ai-gateway), and can look up live web
data with [Firecrawl](https://www.firecrawl.dev) when a question needs current
information. It can also work with files in a per-user
[Daytona](https://www.daytona.com) sandbox: users can upload documents, images,
audio or video, and the agent can inspect, edit, generate, and return files
through Telegram.

## Run

```bash
pnpm install
pnpm dev
```

Open http://localhost:3000.

## Telegram AI bot

The bot is a durable Trigger.dev `chat.agent` declared in
`src/trigger/telegram-agent.ts`. Telegram posts to the Hono route
`POST /telegram/webhook` (`src/routes/telegram.ts`), which verifies Telegram's
secret token and serves private chats only. The route looks up the sender's
Telegram ID (`message.from.id`) in the `channel_identifiers` table:

- **Linked sender without Pro:** Hono checks the linked Clerk user's active
  billing plan slug through the Clerk Backend API and replies with a link to
  the hosted Account Portal billing tab so they can upgrade. The update never
  reaches Trigger.dev.
- **Linked sender with Pro:** Hono forwards the update to the Trigger.dev
  hosted `telegram` endpoint (`src/trigger/telegram.ts`) with the linked
  `clerkUserId` attached. The Trigger endpoint authenticates the forward with
  its own signing secret.
- **Unlinked sender:** Hono starts Clerk's Device Authorization Grant for the
  public OAuth application, triggers the `telegram-link-account` task
  (`src/trigger/telegram-link.ts`), and replies with a Clerk verification link
  and short user code. The task polls Clerk, resolves the Clerk user from
  `/oauth/userinfo`, and upserts the Telegram user -> Clerk user row. Until that
  row exists, no message reaches the agent.
- **Group/channel messages:** ignored by Hono and filtered out again at the
  Trigger endpoint.

- Linked Telegram users share one durable session per Clerk user
  (`telegram:{event.clerkUserId}`), so a user's conversation history in Trigger.dev
  storage and Daytona sandbox follow the Clerk account, not a Telegram chat.
- A message's text, caption, or attachment becomes a turn of the agent. Text
  replies are posted as plain text, quoting the triggering message
  (`src/telegram/api.ts`, `src/telegram/reply.ts`). Private-chat messages with
  neither text nor a supported attachment get a short notice instead of a model
  call.
- Telegram documents, photos, audio, voice, video, video notes, and animations
  are accepted. The channel's `download` hook fetches them with the bot token
  (`getFile` + file URL) and stages them in the chat's sandbox workspace under
  `uploads/`; native formats (images, PDF, audio, video, text) also reach the
  model as file parts. Office documents are converted to text before the model
  call. Telegram's cloud Bot API limits bot downloads to 20 MB per file.
- To return a file, the agent calls `sandbox_send_file`; the channel egress
  uploads each queued file with `sendDocument` after the reply text (up to 50 MB
  per file). The original chat message is quoted on the first text message, or
  on the first file when there is no text.
- The agent has Firecrawl-backed live lookup tools (`src/tools/firecrawl.ts`).
  `web_search` returns web results plus matching structured-data tools,
  `run_data_tool` runs one of those tools, and `read_page` reads a web page. The
  instructions in `src/trigger/telegram-agent.ts` tell the model to reach for
  them for current, local, or live questions even when the customer does not
  mention a tool, and never to expose Firecrawl or Alexandria in chat.
- The agent also has Daytona-backed sandbox tools (`src/tools/daytona.ts`):
  `sandbox_list_files`, `sandbox_read_file`, `sandbox_write_file`,
  `sandbox_run` (Python or shell), and `sandbox_send_file`. The sandbox is
  created lazily per Clerk-scoped session with Python 3, pypdf/Pillow, and
  pymupdf/reportlab/python-docx/openpyxl/python-pptx installed for document
  work. It auto-stops after 15 minutes idle and is deleted a day after staying
  stopped. The workspace is persistent across turns while the sandbox exists,
  at `/home/daytona/workspace`, with uploads under `uploads/`.
- Optional desktop computer-use tools (`computer_start`, `computer_screenshot`,
  `computer_action`) let the agent drive a virtual Linux desktop when a task
  truly needs a GUI. Screenshots are returned to the model as images and
  actions use the screenshot's pixel grid (default 1024x768).

### Environment

**Railway (the Hono app)**

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | Neon pooled connection string for the Telegram -> Clerk lookup |
| `TELEGRAM_BOT_TOKEN` | yes | Token from [@BotFather](https://t.me/BotFather), used to send onboarding replies |
| `TELEGRAM_WEBHOOK_SECRET` | yes | Secret Telegram sends to Hono; also the `secret_token` passed to `setWebhook` |
| `TRIGGER_TELEGRAM_WEBHOOK_URL` | yes | Hosted Trigger.dev `telegram` endpoint's **Webhook URL** |
| `TRIGGER_TELEGRAM_WEBHOOK_SECRET` | yes | The endpoint's signing secret; Hono sends it when forwarding |
| `TRIGGER_SECRET_KEY` | yes | Production Trigger.dev **Trigger only** API key for starting `telegram-link-account`; never copy the local `tr_dev_...` key |
| `CLERK_FRONTEND_API_URL` | yes | Clerk Frontend API URL / issuer, e.g. `https://your-app.clerk.accounts.dev` |
| `CLERK_OAUTH_CLIENT_ID` | yes | Client ID of the public OAuth app with Device Authorization Grant enabled |
| `CLERK_SECRET_KEY` | yes | Clerk Backend API secret key; Hono reads the linked user's billing subscription and plan slug with it |
| `CLERK_ACCOUNT_PORTAL_URL` | no | Hosted Account Portal base URL for the upgrade link. When omitted, Hono reads the portal's user profile URL from `CLERK_FRONTEND_API_URL`'s `/v1/environment`; set it to skip that lookup |
| `TELEGRAM_API_BASE_URL` | no | Defaults to `https://api.telegram.org` |
| `SENTRY_DSN` | yes | Sentry project DSN for the Hono app |
| `SENTRY_ENVIRONMENT` | no | `production` in production; defaults to `development` |
| `SENTRY_TRACES_SAMPLE_RATE` | no | Defaults to 1 locally and 0.1 when `SENTRY_ENVIRONMENT=production` |
| `SENTRY_ORG` | no | `torciv`; needed to upload source maps from the Railway build |
| `SENTRY_PROJECT` | no | `ai-assistant`; needed to upload source maps from the Railway build |
| `SENTRY_AUTH_TOKEN` | no | Sentry org auth token (`org:ci` scope) for build-time source map uploads; never commit it |

**Trigger.dev worker (production environment)**

| Variable | Required | Description |
| --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | yes | Bot API token for replies, files, and the link confirmation |
| `DATABASE_URL` | yes | Neon pooled connection string for `channel_identifiers` |
| `CLERK_FRONTEND_API_URL` | yes | Same Clerk Frontend API URL as Railway |
| `CLERK_OAUTH_CLIENT_ID` | yes | Same public OAuth client ID as Railway |
| `AI_GATEWAY_API_KEY` | yes | AI Gateway API key, from the [Vercel dashboard](https://vercel.com/d?to=%2F%5Bteam%5D%2F~%2Fai-gateway%2Fapi-keys) |
| `FIRECRAWL_API_KEY` | yes | Firecrawl API key for the agent's live lookup tools ([get a key](https://www.firecrawl.dev/app/api-keys)) |
| `DAYTONA_API_KEY` | yes | Daytona API key for the agent's per-user sandbox ([get a key](https://app.daytona.com/dashboard/keys)) |
| `AI_MODEL` | no | Gateway model slug, default `openai/gpt-5.4-nano` |
| `TELEGRAM_API_BASE_URL` | no | Defaults to `https://api.telegram.org` |
| `FIRECRAWL_API_URL` | no | Defaults to `https://api.firecrawl.dev`; set only for a custom deployment |
| `TELEGRAM_REQUIRE_CLERK_ID` | no | Defaults to `true`; set to `false` only for the cutover deployment described below |
| `SENTRY_DSN` | yes | Sentry project DSN for task failure reporting |
| `SENTRY_ENVIRONMENT` | no | Set `production` on the production worker; defaults to `development` |
| `SENTRY_TRACES_SAMPLE_RATE` | no | Defaults to 1 locally and 0.1 when `SENTRY_ENVIRONMENT=production`; applies to Sentry AI spans from the worker |
| `SENTRY_AUTH_TOKEN` | no | Sentry org auth token (`org:ci` scope) as a secret for deploy-time source map uploads |

The Trigger.dev `telegram` endpoint's signing secret is a setting on its
**Webhooks** page (it must equal Railway's `TRIGGER_TELEGRAM_WEBHOOK_SECRET`),
not a worker environment variable. The device flow uses a **public** OAuth app;
no Clerk client secret is needed on Railway or in the worker.

`.env` is loaded automatically. Existing process environment variables win over
the file.

Local tooling also needs `DATABASE_URL_UNPOOLED` for Drizzle migrations;
`pnpm telegram:webhook set` reads `TELEGRAM_BOT_TOKEN` and
`TELEGRAM_WEBHOOK_SECRET` from `.env`. Local `.env` can use a dev
`TRIGGER_SECRET_KEY` for `npx trigger.dev@latest dev`; that dev key must never
be copied to Railway.

The default model is available on the Gateway free tier and costs about $0.20
per million input tokens and $1.25 per million output tokens; pick another
`provider/model` slug from https://ai-gateway.vercel.sh/v1/models to change it.
Some models in the catalog require paid Gateway credits even on a free-tier
account, so verify free-tier access before switching.

The lookup tools are bounded (at most four web pages and four data-tool
contracts per search, and clipped page/data payloads) so a chat turn stays
within Telegram's length and the run's timeout. They require
`FIRECRAWL_API_KEY`; without it, lookups fail gracefully with a server-side log
and the customer gets a brief reply that the latest details could not be
confirmed rather than an internal error.

### Register the webhook

Telegram needs a public HTTPS URL on port 443, 80, 88 or 8443. Register the
Hono app's `/telegram/webhook` route, not the Trigger.dev endpoint URL. Then:

```bash
pnpm telegram:webhook set https://your-railway-domain/telegram/webhook
pnpm telegram:webhook info
pnpm telegram:webhook delete
```

`set` passes `TELEGRAM_WEBHOOK_SECRET` to Telegram as `secret_token`. Hono
checks that header (constant-time comparison), rejects groups and unlinked
senders, and forwards linked private updates to `TRIGGER_TELEGRAM_WEBHOOK_URL`
using `TRIGGER_TELEGRAM_WEBHOOK_SECRET`. The Trigger endpoint verifies that
secret before routing the update to the agent.

The value used by `setWebhook` must be the same value stored as
`TELEGRAM_WEBHOOK_SECRET` on Railway. The local `.env` value is not
automatically synced to Railway, so set the environment variable explicitly
before running the switch if the two differ.

### Update an existing bot without downtime

1. Apply Drizzle migrations against the direct Neon URL (`pnpm db:migrate`).
2. On the Trigger.dev production environment, set the new Clerk variables and
   `TELEGRAM_REQUIRE_CLERK_ID=false`, then deploy this worker. The `false` value
   keeps direct Telegram deliveries (which do not carry `clerkUserId` yet)
   working and also registers the new `telegram-link-account` task.
3. Set Railway's new variables and deploy the Hono app. Leave Telegram pointing
   at Trigger for now.
4. Switch Telegram's webhook to the Hono URL (step 1 above). Telegram now sends
   `TELEGRAM_WEBHOOK_SECRET`; Hono forwards linked users with `clerkUserId`.
5. Verify onboarding, approval, a linked reply, the database row, and isolation
   between two Telegram accounts.
6. On Trigger.dev, set `TELEGRAM_REQUIRE_CLERK_ID=true` (or remove it) and
   redeploy the worker. The endpoint now drops any update that lacks a Clerk
   user id.

Never overwrite Railway's `TRIGGER_SECRET_KEY` with the local `tr_dev_...` key;
keep the production Trigger-only key that is already there.

Send the bot any message on Telegram and it answers with a generated reply.
You can also send a document (for example a PDF) with an instruction such as
"add mock signatures to this lease and return the PDF"; the bot edits it in the
sandbox and sends the resulting file back. No extra Telegram update types are
needed: the webhook already registers `message`, which covers text, photos, and
documents.

## Sentry

The Hono app and the Trigger.dev worker report to Sentry project
`torciv/ai-assistant`. The Hono server loads `instrument.mjs` before the app
(`pnpm dev` and `pnpm start`), which captures errors, traces, and
`console.warn`/`console.error` logs. Trigger.dev auto-loads
`src/trigger/init.ts`, which reports exhausted task failures with task, run,
and environment context, and captures AI SDK `gen_ai` spans for the Telegram
agent. The agent's Sentry conversation is keyed by the chat session ID, with the
Clerk user ID attached when available. It leaves Sentry's default integrations
off because Trigger.dev has its own OpenTelemetry tracing, adding only Sentry's
Vercel AI and conversation-ID integrations. Request bodies, headers, cookies,
query parameters, generative AI inputs/outputs, database query data, and stack
locals are disabled in Sentry's data collection; automatic user info collection
is also disabled, with the explicit Clerk user ID used for AI conversations.

Sentry uses `SENTRY_DSN` and `SENTRY_ENVIRONMENT` (`production` on deployed
services). Trace sampling is 100% locally and 10% when
`SENTRY_ENVIRONMENT=production`; set `SENTRY_TRACES_SAMPLE_RATE` to override it.
Railway's commit SHA is picked up as the release, and Trigger.dev uses its
deployment version.

Source maps are generated by `tsconfig.build.json`. `pnpm build` runs
`scripts/sentry-sourcemaps.mjs`, which injects debug IDs and uploads them when
`SENTRY_AUTH_TOKEN` is set. Trigger.dev uploads maps at deploy time through the
Sentry esbuild plugin in `trigger.config.ts`. The token is a Sentry org auth
token with the `org:ci` scope; keep it in `.env` or a platform secret store and
never commit it. `SENTRY_ORG` and `SENTRY_PROJECT` identify the project for the
Railway build.

## API

| Method | Path                     | Description                       |
| ------ | ------------------------ | --------------------------------- |
| GET    | `/`                      | Service info                      |
| GET    | `/api/health`            | Health check                      |
| GET    | `/api/models`            | Available models                  |
| GET    | `/api/conversations`     | List conversations                |
| POST   | `/api/conversations`     | Create a conversation             |
| GET    | `/api/conversations/:id` | Get a conversation                |
| DELETE | `/api/conversations/:id` | Delete a conversation             |
| GET    | `/api/conversations/:id/messages` | List messages            |
| POST   | `/api/conversations/:id/messages` | Append a message         |

## Tests

```bash
pnpm test:api       # route regression suite (in-process, no server)
pnpm test:telegram  # webhook unit tests with a fake Bot API
pnpm test:telegram-link # Hono ingress, Clerk device flow, and link-task tests
pnpm test:clerk-billing # Clerk billing lookup and plan-slug tests (fake Clerk API)
pnpm test:daytona   # sandbox tool and attachment unit tests with a fake workspace
pnpm test:firecrawl # lookup tool and agent-instruction tests (fake Firecrawl client, no network)
pnpm typecheck
```
