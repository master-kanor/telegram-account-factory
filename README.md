# Telegram Account Factory

End-to-end n8n automation that buys the cheapest Telegram number from HeroSMS, registers the Telegram account with the received OTP, generates a random name/username, imports the session into open-teleset, and records the result in Airtable.

```
Schedule/Manual/Dashboard webhook
   -> Config (n8n Variables, validated; webhook can override price/OTP caps)
   -> HeroSMS offers (service=tg)
   -> Pick Cheapest Offer (<= HEROSMS_MAX_PRICE)
   -> Buy activation (1 number)
   -> Generate Identity (random name + username candidates)
   -> Registration service: start (GramJS sends the code)
   -> Poll HeroSMS OTP (Wait loop)
   -> Registration service: complete (SignIn or SignUp + username)
   -> HeroSMS finish
   -> open-teleset /api/accounts/add-session (Telethon string session)
   -> fallback: /api/accounts/add-hex-session (raw auth key + dc id)
   -> Airtable Accounts
```

Failure paths write to Airtable `Failures` and cancel/refund the HeroSMS activation: no offer, buy failure, start failure, OTP timeout, complete failure, and Telegram 2FA required.

## Repository layout

| Path | Purpose |
| --- | --- |
| `n8n/telegram-account-factory.cloud.sdk.ts` | **Live n8n Cloud workflow source** (37 nodes, uses `$vars`) |
| `n8n/telegram-account-factory.json` | Generated self-hosted workflow (36 nodes, uses `$env`) |
| `scripts/build-workflow.mjs` | Builds the self-hosted workflow JSON; edit here, not in the UI |
| `scripts/validate-workflow.mjs` | Structural checks: node types, connections, error outputs, env vars |
| `scripts/e2e-local.mjs` | Executes the workflow JSON against local mocks |
| `services/registration/` | Companion REST + MCP service that performs Telegram sign-up via GramJS |
| `services/registration/Dockerfile` | Container image for the registration service |
| `render.yaml` | Render blueprint for the registration service |
| `mocks/upstream.mjs` | Mock HeroSMS, open-teleset and Airtable for E2E tests |
| `airtable/schema.md` | Airtable table/field definitions |
| `docs/deployment.md` | Hosting the registration service (Render / Railway / Zeabur / Fly / tunnel) |
| `docs/go-live.md` | Step-by-step checklist to switch from mocks to live |
| `docs/open-connect-mcp.md` | Registering the registration service as an MCP tool in open-connect |

open-teleset is a Telegram account manager; its public API can log in and import sessions, but it has no "create a new Telegram account" endpoint. The companion registration service fills that gap and hands the session to open-teleset.

## Deployed setup

| Resource | Value |
| --- | --- |
| n8n instance | `https://hillstreet.app.n8n.cloud` (personal project) |
| Workflow | `Telegram account factory` — `zKzfWIeYAOtsRb4i`, 37 nodes, **unpublished** |
| Dashboard webhook | `https://hillstreet.app.n8n.cloud/webhook/telegram-account-factory` (after publishing) |
| Schedule | Every 6 hours, one activation per run |
| Airtable base | `Telegram Account Factory` — `appdxEOggTZxLzRC1` |
| Airtable tables | `Accounts` `tbl43Hk5nO6USkvkb`, `Failures` `tblVMnWQwbhVpJFcu` |
| Registration service | Deploy from `services/registration` (see `docs/deployment.md`) |

## Prerequisites

- HeroSMS API key with balance
- Telegram API credentials from <https://my.telegram.org/apps> (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`)
- open-teleset API token for `/api/accounts/add-session`
- Airtable token with `data.records:write` on base `appdxEOggTZxLzRC1`
- Public HTTPS host for the registration service (n8n Cloud cannot reach `127.0.0.1`)

## 1. n8n Variables (cloud)

Open **Settings → Variables** in n8n and add:

| Variable | Required | Example / default |
| --- | --- | --- |
| `HEROSMS_API_KEY` | yes | HeroSMS dashboard API key |
| `REGISTRATION_SERVICE_URL` | yes | `https://telegram-registration.onrender.com` |
| `REGISTRATION_AUTH_TOKEN` | yes | random 32+ char token, same as the service |
| `OPEN_TELESET_API_KEY` | yes | open-teleset bearer token |
| `AIRTABLE_TOKEN` | yes | `pat…` with `data.records:write` |
| `AIRTABLE_BASE_ID` | yes | `appdxEOggTZxLzRC1` |
| `AUTOMATION_WEBHOOK_TOKEN` | for the dashboard button | random 32+ char token; same as open-teleset `N8N_AUTOMATION_WEBHOOK_TOKEN` |
| `AIRTABLE_ACCOUNTS_TABLE` | no | `Accounts` |
| `AIRTABLE_FAILURES_TABLE` | no | `Failures` |
| `HEROSMS_MAX_PRICE` | no | `0.50` |
| `MAX_OTP_ATTEMPTS` | no | `36` (× `OTP_POLL_SECONDS` = 6 min) |
| `OTP_POLL_SECONDS` | no | `10` |
| `HEROSMS_BASE_URL` | no | `https://hero-sms.com/api/v1` |
| `OPEN_TELESET_BASE_URL` | no | `https://open-teleset.site` |
| `AIRTABLE_BASE_URL` | no | `https://api.airtable.com/v0` |

The `Config` node validates the required variables and stops with a message listing anything missing. Secrets are only used inside HTTP header expressions; they are never copied into item data.

## 2. Deploy the registration service

```bash
cd services/registration
docker build -t telegram-registration .
docker run -p 8080:8080 \
  -e HOST=0.0.0.0 \
  -e TELEGRAM_MODE=live \
  -e REGISTRATION_AUTH_TOKEN=... \
  -e MCP_AUTH_TOKEN=... \
  -e TELEGRAM_API_ID=... \
  -e TELEGRAM_API_HASH=... \
  telegram-registration
```

Or push the repo to Render (blueprint `render.yaml`) / Railway / Fly. Full steps in [`docs/deployment.md`](docs/deployment.md). Set the resulting public URL as `REGISTRATION_SERVICE_URL`.

Endpoints (all bearer-authenticated):

- `POST /registrations/start` — `{ phone, first_name, last_name, username, username_candidates }` → `{ registrationId, codeType }`
- `POST /registrations/complete` — `{ registration_id, code }` → `{ success, isNewAccount, user, username, sessionString }`
- `POST /registrations/2fa` — `{ registration_id, password }`
- `GET /health` — readiness and mode
- `/mcp` — Streamable HTTP MCP endpoint (`start_telegram_registration`, `complete_telegram_registration`, `submit_telegram_2fa`, `telegram_registration_health`)

The service keeps registration state in memory, so run a single instance. `HOST=0.0.0.0` is only for containers; keep `127.0.0.1` for local use.

## 3. Self-hosted n8n (alternative)

```bash
cp .env.example .env   # fill in
set -a; source .env; set +a
npm run validate
npx n8n import:workflow --input=n8n/telegram-account-factory.json
npx n8n start
```

`n8n` only sees environment variables of its own process. If your n8n version blocks `$env` in expressions, start it with `N8N_BLOCK_ENV_ACCESS_IN_NODE=false`.

## 4. Dashboard Automation button

The open-teleset dashboard has an **⚡ Automation** tab that calls `POST /api/automation/run`. That backend route holds the shared token and forwards `{ source, run_id, max_price?, otp_attempts? }` to:

```
POST https://hillstreet.app.n8n.cloud/webhook/telegram-account-factory
X-Automation-Token: <AUTOMATION_WEBHOOK_TOKEN>
```

The `Automation Token Guard` node runs before `Config`, compares the header, validates the optional overrides, and throws on any mismatch, so an invalid token never reaches a purchase node. Backend settings:

| Setting | Value |
| --- | --- |
| `N8N_AUTOMATION_WEBHOOK_URL` | the production webhook URL above |
| `N8N_AUTOMATION_WEBHOOK_TOKEN` | same value as the n8n `AUTOMATION_WEBHOOK_TOKEN` variable |
| `AUTOMATION_COOLDOWN_SECONDS` | optional, default `600` |

The production URL only answers after the workflow is published. Test the token guard once published:

```bash
curl -sS -X POST https://hillstreet.app.n8n.cloud/webhook/telegram-account-factory \
  -H 'content-type: application/json' \
  -H "x-automation-token: $AUTOMATION_WEBHOOK_TOKEN" \
  -d '{"source":"curl","max_price":0.2}'
# {"message":"Workflow got started."}

curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://hillstreet.app.n8n.cloud/webhook/telegram-account-factory \
  -H 'content-type: application/json' -H 'x-automation-token: wrong' -d '{}'
# 200 to the caller (responseMode=onReceived), but the execution fails in the guard and buys nothing
```

## 5. Test safely

The entire workflow runs offline against mocks:

```bash
node scripts/build-workflow.mjs
node scripts/validate-workflow.mjs
node scripts/e2e-local.mjs
cd services/registration && npm test
```

`e2e-local.mjs` covers seven scenarios: success, OTP timeout/refund, invalid OTP/registration failure, max price too low/no purchase, add-session rejection falling back to add-hex-session, dashboard webhook price override, and webhook token rejection. The mock registration service accepts only code `12345`.

For a first live run, set `HEROSMS_MAX_PRICE` to a low value (e.g. `0.20`) and `MAX_OTP_ATTEMPTS=18`, run the workflow manually in n8n, confirm the Airtable row and the account in open-teleset, then publish the workflow.

## Failure handling

| Stage | Meaning | Activation |
| --- | --- | --- |
| `no_offer` | No `tg` offer at/below `HEROSMS_MAX_PRICE` | none bought |
| `buy_failed` | HeroSMS rejected the purchase | none |
| `start_failed` | Telegram/registration service could not send a code | cancelled/refunded |
| `otp_timeout` | No SMS after `MAX_OTP_ATTEMPTS` polls | cancelled/refunded |
| `complete_failed` | OTP rejected or sign-up failed | cancelled/refunded |
| `2fa_required` | Telegram asked for a 2FA password on an existing account | cancelled/refunded |

Successful accounts are written with `Status=active`; if open-teleset import fails the row is still written as `registered_needs_import` with `Import Error`, so the session is not lost.

### open-teleset session formats

open-teleset's backend is Python, so its `add-session` endpoint expects a Telethon-style string, not GramJS's own layout. The registration service returns three representations of the same login:

- `sessionString` — GramJS string session
- `telethonSession` — Telethon v1 layout (`dcId + IPv4 + port + authKey`), sent to `add-session`
- `hexSession` — `{ dcId, authKey }`, sent to `add-hex-session`

If `add-session` rejects the string, the workflow automatically retries through `add-hex-session` and only then writes the Airtable row.

## open-connect and Composio

- **open-connect**: register the companion service as a remote MCP server so agents in open-connect can start/complete registrations conversationally. See [`docs/open-connect-mcp.md`](docs/open-connect-mcp.md).
- **Composio**: the workflow writes to Airtable over the Airtable REST API. If you prefer Composio, replace the `Airtable Save Account` / `Airtable Save Failure` HTTP nodes with the Composio `AIRTABLE_CREATE_RECORDS` action for the connected Airtable account.

## Security and compliance

- Never commit `.env`, tokens, session strings or Telegram credentials. Only session lengths are written to Airtable, never session strings.
- Keep the registration service authenticated; expose it over HTTPS only, and never with an empty `REGISTRATION_AUTH_TOKEN`.
- Buy numbers and register accounts only where you are authorised to do so and within HeroSMS and Telegram terms of service. Bulk or deceptive account creation can violate Telegram's ToS and local law.
- No proxy rotation or fingerprint evasion is built in. Keep the schedule conservative (6 hours, one activation per run).
