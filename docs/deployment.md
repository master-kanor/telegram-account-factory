# Deploying the registration service

n8n Cloud cannot reach `127.0.0.1`, so `services/registration` needs a public HTTPS URL. The image is in `services/registration/Dockerfile`; `render.yaml` is a ready Render blueprint.

The service is stateful in memory (pending GramJS sign-ins live in a Map). **Run exactly one instance** — no horizontal scaling, no serverless cold starts mid-registration.

## Environment

| Variable | Required | Notes |
| --- | --- | --- |
| `HOST` | yes in containers | `0.0.0.0` |
| `PORT` | no | `8080`; Render/Railway inject their own |
| `TELEGRAM_MODE` | yes | `live` for real sign-ups |
| `TELEGRAM_API_ID` | live | from <https://my.telegram.org/apps> |
| `TELEGRAM_API_HASH` | live | same app |
| `REGISTRATION_AUTH_TOKEN` | yes | bearer token for `/registrations/*` |
| `MCP_AUTH_TOKEN` | yes if using `/mcp` | bearer token for the MCP endpoint |

Generate tokens with:

```bash
openssl rand -hex 32
```

Use the same `REGISTRATION_AUTH_TOKEN` value in n8n Variables. An empty `REGISTRATION_AUTH_TOKEN` disables auth — never deploy that way.

## Render (blueprint)

1. Push this repository to GitHub.
2. In Render: **New → Blueprint**, pick the repo. Render reads `render.yaml` and creates `telegram-registration`.
3. Fill the two `sync: false` secrets (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`) in the dashboard.
4. Copy `REGISTRATION_AUTH_TOKEN` from the service's Environment tab into n8n Variables.
5. Verify: `curl https://<service>.onrender.com/health` → `{"ok":true,"mode":"live",...}`.

The blueprint uses the `starter` plan so the service does not sleep. Free instances spin down and lose in-memory registrations.

## Railway

1. **New Project → Deploy from GitHub repo**.
2. Settings → Build: Dockerfile, path `services/registration/Dockerfile`, context `services/registration`.
3. Add the variables above; Railway sets `PORT` automatically.
4. **Settings → Networking → Generate Domain**. Use it as `REGISTRATION_SERVICE_URL`.
5. Keep replicas at 1.

## Fly.io

```bash
cd services/registration
fly launch --no-deploy --name telegram-registration
fly secrets set TELEGRAM_MODE=live TELEGRAM_API_ID=... TELEGRAM_API_HASH=... \
  REGISTRATION_AUTH_TOKEN=... MCP_AUTH_TOKEN=...
fly deploy
fly scale count 1
```

Add `internal_port = 8080` to `fly.toml` if `fly launch` guessed a different port.

## Zeabur

1. **Create Project → Git → select `master-kanor/telegram-account-factory`**.
2. Add a service from the repo root; Zeabur detects `services/registration/Dockerfile` only if the service root is set. Set the service root directory to `services/registration` (or point the build to that Dockerfile).
3. Add the environment variables above; Zeabur injects `PORT`.
4. **Networking → Generate Domain**, then use it as `REGISTRATION_SERVICE_URL`.

Keep the service at one replica.

### Prebuilt image

`publish-registration.yml` builds `ghcr.io/master-kanor/telegram-registration` on every change to `services/registration/**` and smoke-tests `/health` before pushing. The package is private by default, so Zeabur cannot pull it until you open the package settings and change visibility:

<https://github.com/users/master-kanor/packages/container/telegram-registration/settings>

Only publish this image if you are comfortable with the service code being public — a container image contains the source. To keep it private, build inside Zeabur from a Git service instead of pulling the image.

## Local tunnel (testing only)

```bash
cd services/registration && HOST=127.0.0.1 PORT=8787 npm start
cloudflared tunnel --url http://127.0.0.1:8787
```

Use the printed `https://*.trycloudflare.com` URL as `REGISTRATION_SERVICE_URL`. Quick tunnels rotate on restart; fine for a manual test, not for the 6-hour schedule.

## Smoke test

```bash
TOKEN=<REGISTRATION_AUTH_TOKEN>
curl -s https://<host>/health
curl -s -X POST https://<host>/registrations/start \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"phone":"+15551234567","first_name":"Test","last_name":"User"}'
```

The second call only makes sense with a real HeroSMS number. Unauthorized requests must return `401`.

## Operationally

- Logs are JSON lines on stdout; Render/Railway/Fly collect them.
- Restarting the service drops in-flight registrations. A failed `/registrations/complete` is handled by the workflow (activation cancelled, row written to `Failures`).
- Rotate `REGISTRATION_AUTH_TOKEN` by updating the service env and the n8n Variable together.
- Telegram may rate-limit or ban accounts created at volume. Keep the 6-hour schedule and one activation per run.
