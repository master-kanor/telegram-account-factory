# Using the registration service from open-connect (MCP)

The companion service exposes a Streamable HTTP MCP endpoint at `POST /mcp`. It lets an agent in open-connect start and finish Telegram registrations without n8n, or debug the same steps n8n runs.

## Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `start_telegram_registration` | `phone`, `first_name`, `last_name`, `username?` | `{ registrationId, codeType }` |
| `complete_telegram_registration` | `registration_id`, `code` | `{ success, isNewAccount, user, username, sessionString, telethonSession, hexSession }` |
| `submit_telegram_2fa` | `registration_id`, `password` | same shape as complete |
| `telegram_registration_health` | — | `{ ok, mode }` |

Auth: `Authorization: Bearer $MCP_AUTH_TOKEN`.

## 1. Make the service reachable

By default the service binds `127.0.0.1:8787`. open-connect is a cloud workspace, so either:

- **Local agent / desktop client**: add `http://127.0.0.1:8787/mcp` directly.
- **open-connect cloud**: expose it over HTTPS with an authenticated tunnel, e.g. Cloudflare Tunnel or ngrok, and add the public URL. The Bearer token still protects the endpoint:

```bash
# example only; replace with your tunnel command and hostname
cloudflared tunnel --url http://127.0.0.1:8787
```

Do not expose the service without `MCP_AUTH_TOKEN` set.

## 2. Register the MCP server in open-connect

In open-connect's MCP / tools settings choose **Add remote MCP server** (label may vary) and use:

- Transport: **Streamable HTTP**
- URL: `https://<your-tunnel-host>/mcp` (or `http://127.0.0.1:8787/mcp` locally)
- Header: `Authorization: Bearer <MCP_AUTH_TOKEN>`

If the workspace only accepts stdio servers, bridge the HTTP endpoint:

```json
{
  "mcpServers": {
    "telegram-registration": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://<your-tunnel-host>/mcp",
        "--header",
        "Authorization: Bearer <MCP_AUTH_TOKEN>"
      ]
    }
  }
}
```

## 3. Verify before wiring it in

```bash
# 1) initialize; note the mcp-session-id response header
curl -i http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

# 2) list tools (reuse the mcp-session-id value from step 1)
curl -s http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'mcp-session-id: <session-id>' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

Responses are `text/event-stream` frames containing the JSON-RPC result.

## Typical agent conversation

1. Buy the number in HeroSMS (n8n or manually) and read `phone`.
2. `start_telegram_registration` with the phone and a generated name.
3. n8n polls HeroSMS `/activations/{id}/otp/last`, or the agent reads the OTP from the HeroSMS dashboard.
4. `complete_telegram_registration` with `registration_id` and the OTP.
5. Send `telethonSession` to open-teleset `/api/accounts/add-session`; if it is rejected, send `hexSession.authKey` + `hexSession.dcId` to `/api/accounts/add-hex-session`. (`sessionString` is the GramJS representation.)
6. If the tool returns `needs2fa`, call `submit_telegram_2fa` with the account password.

The service keeps registration state in memory only; restarting it invalidates pending `registration_id` values. Always finish or cancel the paired HeroSMS activation so the number is not billed for unused time.
