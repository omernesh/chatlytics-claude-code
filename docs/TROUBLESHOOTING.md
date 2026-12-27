# Troubleshooting

First diagnostic step is always the same: ask Claude to run
`chatlytics_login`. It checks `/health`, asserts `webhook_registered: true`,
and (in bot-token mode) surfaces the bot's identity. `chatlytics_health`
works even with no credential configured — use it to separate connectivity
problems from auth problems.

## Failure matrix

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `⚠️ Chatlytics needs a bot token...` onboarding prompt | Neither `CHATLYTICS_BOT_TOKEN` nor `CHATLYTICS_API_KEY` is set | Create a bot at https://app.chatlytics.ai → Bots → Create Bot, add `CHATLYTICS_BOT_TOKEN` to your settings `env` block (or re-run `node scripts/install.mjs --token ...`), restart Claude Code. |
| `Failed to parse URL from ${CHATLYTICS_API_URL}/…` | Versions up to 3.2.1 needed `CHATLYTICS_API_URL` although the guide called it optional | Update the plugin, or set `CHATLYTICS_API_URL` to `https://node.chatlytics.ai` in the `env` block, and restart. |
| `Chatlytics rejected the credential (HTTP 401)` | Token wrong, rotated past its 24h grace window — or something is stripping/rewriting the `Authorization: Bearer` header | Rotate at app.chatlytics.ai → Bots → rotate-token, copy the new `sk_bot_*`, update settings (or `install.mjs --token`), restart. Note the API uses `Authorization: Bearer`, **not** `X-Api-Key`. |
| `HTTP 403: This bot is paused` | The bot is paused. The token is right | Resume it at app.chatlytics.ai → Bots. If that is refused, see Plan & billing there. For messages to arrive again, ask Claude to start the WhatsApp inbox |
| `HTTP 403: This bot was removed` | The bot is gone, and that can't be undone | Create a new bot, put its token in the settings and restart Claude Code |
| `HTTP 403: Nothing can be sent or received, because the Chatlytics subscription…` | The subscription doesn't cover it | The account's owner looks at app.chatlytics.ai → Plan & billing |
| `HTTP 403: Chatlytics knows this token, but doesn't allow this` | The bot may not do this | The raw response names the reason. What a bot may do is set at app.chatlytics.ai → Bots |
| `… answered with a web page, not as Chatlytics does` / `… doesn't know this address` | `CHATLYTICS_API_URL` points somewhere else | Remove it from `~/.claude/settings.json` and restart Claude Code |
| `403 bot_action_not_dispatchable` from `chatlytics_dispatch` | Bot tokens are confined to a dispatchable-actions allowlist on `/api/v1/actions` — admin/destructive verbs are operator-only | Use the operator api_key path for admin operations, or stay within the dispatchable set (`chatlytics_actions` lists the catalog). |
| `403 bot_send_via_dispatch_denied` | Tried `chatlytics_dispatch(action: "send")` with a bot token — send-class verbs are denied on the generic dispatcher | Use `chatlytics_send` — it targets the gated `POST /api/v1/send` route. |
| `chatlytics_poll requires CHATLYTICS_BOT_TOKEN` | Inbound is bot-scoped; the legacy api_key can't drive it | Provision a bot token and add `CHATLYTICS_BOT_TOKEN`; restart Claude Code. Same applies to `chatlytics_configure`. |
| `403 bot_session_mismatch` from `chatlytics_send` | A stale `CHATLYTICS_SESSION` env var or a literal `"${CHATLYTICS_SESSION}"` placeholder is being passed as the session. | **Fixed in v2.7.6** — the plugin no longer reads `CHATLYTICS_SESSION`. Remove any `CHATLYTICS_SESSION` entry from your `.mcp.json` or `settings.json` `env` block and restart Claude Code. |
| HTTP 400 "...session..." from `chatlytics_send` (api_key mode) | `/api/v1/send` requires a session; bot tokens are server-pinned so they're unaffected | Pass `session` per-call as a parameter to `chatlytics_send` or `chatlytics_dispatch`. (`CHATLYTICS_SESSION` env var was removed in v2.7.6.) |
| Requests **time out** (~10–30s, `AbortError`) | `CHATLYTICS_API_URL` was overridden and points at an unreachable address | Unset `CHATLYTICS_API_URL` to use the default `https://node.chatlytics.ai`, or re-run `node scripts/install.mjs` (no `--url`) to restore it. |
| **Connection refused** (instant) | Wrong host or port — nothing listens there | Hosted default is `https://node.chatlytics.ai`, no port in the URL (Cloudflare proxies 443). |
| `SUPERSEDED (4409)` in the MCP / listener log | Two stream consumers on one bot token — newest wins | Keep one consumer per bot (one session calling `chatlytics_poll`, or the inbox listener). The loser backs off 60-300 s; an idle MCP consumer releases the bot after 10 min. |
| `The server has no stream route (HTTP 404/426)` | The server at `CHATLYTICS_API_URL` does not offer the bot stream, so no messages can be received | Check `CHATLYTICS_API_URL` (default `https://node.chatlytics.ai`). The plugin retries by itself. |
| Warning: `CHATLYTICS_TRANSPORT=longpoll` | The server retired long-poll | Remove the setting. The bot stream is already being used. |
| `chatlytics_health` shows `inbound.transport: stopped` | Token rejected on the stream (4401/4403/401/403), or the server has no stream route | For a rejected token, fix `CHATLYTICS_BOT_TOKEN` (or resume the bot) and restart Claude Code. For no stream route, see above. |
| `The inbox listener has stopped and does not start again by itself` | The token was refused, the bot is paused or was removed, or the address is wrong. The text before it says which | Fix it, then restart the session or ask Claude to start the WhatsApp inbox again |
| `No WhatsApp messages arrive at the moment` from the inbox listener | Nothing could be received for two minutes | Check the internet connection. The listener keeps trying and says nothing more until it is back |
| `Another program or computer now receives this bot's messages` | The same bot is used in two places | Close the other one, or create a second bot |
| `⚠️ webhook_registered is not true` from `chatlytics_login` | WhatsApp session disconnected or never paired | app.chatlytics.ai → WhatsApp numbers → re-scan the QR code from WhatsApp on your phone. |
| `No WhatsApp contact, group, or channel found matching "X"` | Name resolution found nothing | Ask Claude to `chatlytics_search` for it — search is fuzzier than the send/read resolver. |
| `Multiple matches for "X"` | Ambiguous name | The error lists up to 10 candidates with JIDs — retry with the exact JID. |
| Tools missing after install / `claude mcp add` | Mid-session MCP installs do **not** surface tools until the session restarts | Restart the Claude Code session, then verify with `chatlytics_login`. |
| MCP server gone after a plugin update | The plugin cache is version-pinned and wiped on every update; absolute-path registrations into the cache die with it | Use the scripted user-scope install (`node scripts/install.mjs`) — it copies the bundle to the stable path `~/.chatlytics/mcp/chatlytics-mcp.mjs`, outside any cache. Idempotent; re-run after updates. |
| `Cannot use import statement outside a module` | A copy of the bundle was renamed `.js` and placed where no `"type":"module"` package.json applies | Keep the `.mjs` extension (v2.2.0+ ships `chatlytics-mcp.bundle.mjs` precisely so it loads from any path). |
| `session not found` from the API | The `session` parameter passed per-call doesn't match a real session ID | Copy the exact session ID from app.chatlytics.ai → WhatsApp numbers. Bot tokens are unaffected — the server pins the session automatically. |

## Reading the server's startup log

The MCP server logs to stderr at boot (visible in Claude Code's MCP logs):

- `Auth mode: bot_token` / `api_key` — which credential was picked up. A
  warning appears instead when neither is set.
- `Bot identity: <name> (fp=<8-char>)` — bot-token verification succeeded
  (`GET /api/v1/bot/me`). A 401/403 here logs a rotate-token instruction but
  does **not** kill the server — run `chatlytics_login` to confirm.
- `Filtered tool catalog: N/11 tools allowed (...)` — the bot's
  `permission_scope` trimmed the tool list via `GET /api/v1/bot/me/tools`.
  If that endpoint is down you'll see a fail-open warning and all 11 tools.

The raw token never appears in any log line — only the 8-char fingerprint
(INV-02).

## Standalone smoke test

From a checked-out repo:

```bash
cd servers
npm test
```

Runs the unit tests and the bundle-behavior assertions against a local mock server (no
credentials needed). Additionally, when **both** `CHATLYTICS_API_URL` and
`CHATLYTICS_API_KEY` are set, it first runs a live check: `GET /health` with
the bearer, asserting `webhook_registered: true`. The live phase is skipped
otherwise (it does not read `CHATLYTICS_BOT_TOKEN`). Exits 0 on success.
