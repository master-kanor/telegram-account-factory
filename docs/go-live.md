# Go-live runbook

Everything in the repo is built and tested against mocks. The workflow is deployed and **unpublished**; finish these steps in order to run it live.

## 1. Collect credentials

| Credential | Where |
| --- | --- |
| `HEROSMS_API_KEY` | HeroSMS dashboard → API |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | <https://my.telegram.org/apps> (create an app) |
| `OPEN_TELESET_API_KEY` | open-teleset dashboard → API keys (long-lived key, `Authorization: Bearer`) |
| `AIRTABLE_TOKEN` | Airtable personal access token, scope `data.records:write` on base `appdxEOggTZxLzRC1` |

Generate two service tokens:

```bash
openssl rand -hex 32   # REGISTRATION_AUTH_TOKEN
openssl rand -hex 32   # MCP_AUTH_TOKEN
```

## 2. Deploy the registration service

Follow [`deployment.md`](deployment.md) (Render blueprint, Railway, Zeabur or Fly). Required env: `TELEGRAM_MODE=live`, `HOST=0.0.0.0`, the two Telegram values, both tokens.

Check it:

```bash
curl https://<service-host>/health
# {"ok":true,"mode":"live",...}
```

## 3. Add n8n Variables

n8n Cloud → **Settings → Variables**. Use the table in the README. Minimum set:

- `HEROSMS_API_KEY`
- `REGISTRATION_SERVICE_URL` = the URL from step 2
- `REGISTRATION_AUTH_TOKEN` = same value as the service
- `OPEN_TELESET_API_KEY`
- `AIRTABLE_TOKEN`
- `AIRTABLE_BASE_ID` = `appdxEOggTZxLzRC1`
- `AUTOMATION_WEBHOOK_TOKEN` = `openssl rand -hex 32` (only if you want the dashboard button; the same value goes into open-teleset as `N8N_AUTOMATION_WEBHOOK_TOKEN`)

Optional tuning for the first run: `HEROSMS_MAX_PRICE=0.20`, `MAX_OTP_ATTEMPTS=18`, `OTP_POLL_SECONDS=10`.

## 4. Manual test run

1. Open workflow `zKzfWIeYAOtsRb4i` → **Execute workflow**.
2. Watch `HeroSMS Offers` → `Pick Cheapest Offer` pick a country at or below the cap.
3. Confirm the phone receives the Telegram code; `HeroSMS OTP` picks it up and `Telegram Complete` returns `success: true`.
4. Check `Open-Teleset Import` (or its hex fallback) and the new row in Airtable `Accounts`.
5. Open open-teleset → Accounts and confirm the account is connected.

If the run fails, the `Failures` table has the stage and error; the HeroSMS activation is cancelled on start/complete/timeout/2FA failures.

## 5. Dashboard Automation button

The open-teleset dashboard calls the production webhook; the token never reaches the browser.

1. In open-teleset (Zeabur) set `N8N_AUTOMATION_WEBHOOK_URL=https://hillstreet.app.n8n.cloud/webhook/telegram-account-factory` and `N8N_AUTOMATION_WEBHOOK_TOKEN=<AUTOMATION_WEBHOOK_TOKEN>`.
2. After publishing (step 6), open the dashboard → **⚡ Automation**. The status card should show the webhook host and cooldown, not an "unconfigured" warning.
3. Press **Run account factory**. One accepted run starts the same flow as a manual execution; the button stays disabled for `AUTOMATION_COOLDOWN_SECONDS` (default 600).
4. n8n answers immediately (`responseMode: onReceived`), so execution details stay in n8n → Executions. A wrong token fails inside `Automation Token Guard` before `HeroSMS Buy`, so nothing is purchased.

## 6. Publish

Once one manual run succeeds, publish the workflow (toggle **Active**). The schedule fires every 6 hours and buys one number per run.

Watch the first two scheduled executions, then raise `HEROSMS_MAX_PRICE` if you want more offers.

## Notes

- The registration service keeps pending sign-ins in memory: one replica, no sleep/scale-to-zero.
- Rotation: update `REGISTRATION_AUTH_TOKEN` in the service and in n8n Variables together.
- Session strings never reach Airtable; only lengths are recorded. Execution data in n8n still contains them — restrict access accordingly.
- Telegram and HeroSMS terms apply. Keep volume low and only use numbers you are authorised to register.
