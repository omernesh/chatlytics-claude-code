# MCP Tool Reference (v2.2.0)

The plugin registers **11 MCP tools**, all backed by the Chatlytics REST API.
Every request carries `Authorization: Bearer <credential>` where the credential
is `CHATLYTICS_BOT_TOKEN` (preferred) or the legacy `CHATLYTICS_API_KEY` —
see [AUTHENTICATION.md](./AUTHENTICATION.md).

In bot-token mode the server may filter this catalog per bot: at startup the
plugin calls `GET /api/v1/bot/me/tools` and registers only the tools the bot's
`permission_scope` allows. If that endpoint is unreachable, the plugin
**fails open** and registers all 11 tools (the server-side scope check at
dispatch time remains the security boundary).

## Summary

| Tool | What it does | Endpoint(s) | Auth required |
|------|--------------|-------------|---------------|
| `chatlytics_send` | Send a text message to a contact/group | `POST /api/v1/send` (name→JID resolution via `GET /api/v1/directory`) | bot token or api_key |
| `chatlytics_read` | Read recent messages from a chat | `POST /api/v1/actions` (`readMessages`) | bot token or api_key |
| `chatlytics_search` | Find contacts/groups/channels by name | `POST /api/v1/actions` (`search`) | bot token or api_key |
| `chatlytics_directory` | Browse contacts, groups, newsletters | `GET /api/v1/directory` | bot token or api_key |
| `chatlytics_actions` | List the full ~100-action catalog | `GET /api/v1/actions` | bot token or api_key |
| `chatlytics_health` | Chatlytics + WhatsApp connection status | `GET /health` | none required (diagnostics) |
| `chatlytics_login` | Validate credential + surface bot identity | `GET /health`, `GET /api/v1/bot/me`, `GET /api/v1/bot/me/pairings` | any (gives onboarding prompt when unset) |
| `chatlytics_dispatch` | Invoke any catalog action by name | `POST /api/v1/actions` | bot token or api_key (bot tokens are allowlist-scoped — see below) |
| `chatlytics_poll` | Receive inbound messages | `wss://…/api/v1/bot/stream` | **bot token only** |
| `chatlytics_configure` | Self-configure the bot (name, trigger, filters) | `PATCH /api/v1/bot/me` | **bot token only** |
| `chatlytics_daily_summary_history` | Read the Daily Summaries of the last 30 days | `GET /api/v1/daily-summary/history` | **bot token only** |

When no credential is configured at all (`AUTH_MODE === "none"`), every data
tool short-circuits with a get-a-token onboarding prompt instead of a raw 401.
`chatlytics_health` and `chatlytics_login` stay usable for diagnostics.

## Tool details

### chatlytics_send

```
chatlytics_send(to, text, session?, request_id?)
```

- `to` — contact name, phone number, or JID. A number that starts with `+` and its country code is
  used as it is, so it can be somebody new. Any other number, and every name, is looked up in the directory; zero matches and ambiguous matches return actionable
  errors (the ambiguous case lists up to 10 candidates with their JIDs).
- All auth modes send through the gated `POST /api/v1/send` route (unified in
  v2.1.1/P6). For bot tokens the server pins the session to the bot's own, so
  `session` is optional, with one exception: when you answer a message with
  `trigger_source: "from_me"` (your owner wrote it on their own phone), pass that
  message's `session_id`. Without it, a late answer leaves from the bot's number.
  Legacy api_key callers **must** provide a session via
  the per-call `session` parameter — `/api/v1/send` requires one and returns an
  actionable 400 if it's missing. (`CHATLYTICS_SESSION` was removed in v2.7.6.)
- `request_id` — every send carries one, and the server sends each id at most
  once. Leave it out for a new message; the result shows the id that was made.
  To retry the **same** message, pass that id again.
- A long text goes out in several parts. If a later part fails, the result is an
  error that says how many parts arrived and gives the text that didn't. Send
  only that text, as a new message; never the whole message again.
- If the answer is slow or gets lost, the tool asks the server what became of
  the send and says so: sent, partly sent, still sending, not delivered, or
  unknown. That takes up to about a minute, so keep your MCP client's tool-call
  timeout at 90 seconds or more (Claude Code: `MCP_TOOL_TIMEOUT=90000`, only if
  you lowered it).

### chatlytics_read

```
chatlytics_read(chatId, limit?)   # limit defaults to 10
```

Accepts a JID (`15550100123@c.us`, `1203...@g.us`, `...@lid`,
`...@newsletter`) or a name (auto-resolved like `chatlytics_send`). Calls the
`readMessages` action.

A message that names an agent on Rendezvous can have a `rendezvous_agent` field: the agent's `id`,
its `fingerprint` and, on the first message of each agent, a `hint`. It comes from Chatlytics, not
from the sender, and proves nothing about who the agent belongs to.

### chatlytics_search

```
chatlytics_search(query)
```

Fuzzy search across contacts, groups, and channels via the `search` action.

### chatlytics_directory

```
chatlytics_directory(type?, search?, limit?)   # type: contact | group | newsletter
```

### chatlytics_actions

```
chatlytics_actions()
```

Lists the full action catalog (~100 actions) for use with
`chatlytics_dispatch`.

### chatlytics_health

```
chatlytics_health()
```

Returns the raw `/health` payload. Not gated on a credential — useful for
diagnosing URL/connectivity problems before auth is configured.

### chatlytics_login

```
chatlytics_login()
```

The post-install verification tool. Checks `/health` and asserts
`webhook_registered: true`. On success returns:

```
✅ Connected to Chatlytics at <URL> (auth mode: bot_token). Webhook registered.
Bot: <display_name> (fp=<8-char fingerprint>)
Session: <session_id>
Default bot: yes|no
Paired entities (N): <jid> [type], ... 
```

The identity block (bot-token mode only) re-fetches `GET /api/v1/bot/me` at
call time so it's always fresh. The pairings block comes from
`GET /api/v1/bot/me/pairings` and is **fail-open**: a 404 (endpoint not yet
implemented server-side) or any error simply omits the block — login still
succeeds. The raw token is never included; only the server-derived 8-char
fingerprint (INV-02).

### chatlytics_dispatch

```
chatlytics_dispatch(action, target?, parameters?, session?)
```

Generic dispatcher for what send/read/search don't cover: `react`, `pin`,
`archiveChat`, `edit`, `unsend`, and lookups of groups, contacts and labels.
Discover names with `chatlytics_actions`. The plugin has no tool for polls and
media with a bot token (see below).

**Bot-token scoping (server v4.5.4+):** on `POST /api/v1/actions`, bot tokens
are confined to a server-side dispatchable-actions allowlist — admin and
destructive verbs are not dispatchable and return
`403 bot_action_not_dispatchable`. Send-class verbs are also denied on this
route for bots, polls and media included (`403 bot_send_via_dispatch_denied`)
— text sends must go
through `chatlytics_send`, which targets the gated `/api/v1/send` route where
pairing and session-pin checks run. Per-verb `actions_denied` in the bot's
`permission_scope` is authoritative on top of the allowlist. The legacy
operator api_key is not subject to the bot allowlist.

### chatlytics_poll

```
chatlytics_poll(cursor?, timeout_ms?, ack?)
```

Receive WhatsApp messages addressed to your bot without exposing a webhook
URL. It returns `{ envelopes, cursor }`; empty `envelopes` just means no
message arrived during the wait.

An envelope can have a `rendezvous_agent` field, as in `chatlytics_read`. When it belongs to an earlier
group message in `group_context`, the note is in `group_context_notes`.

**Bot stream.** This is the only way to receive: the server has retired
long-poll. On the first
call the MCP server opens ONE WebSocket to `/api/v1/bot/stream`
(subprotocol `chatlytics.bot.v1`, bearer in the header) and keeps it in the
background; each call returns the envelopes buffered since the last one, or
waits up to `timeout_ms` for the next. Envelopes are acknowledged to the
server when a call RETURNS them, never on receipt, so a process that dies
with unread envelopes loses nothing: the server redelivers them. The buffer
is bounded by the server's in-flight window (`CHATLYTICS_STREAM_BUFFER`,
default 256, max 256). `ack` is accepted and ignored (a cumulative ack of
a model-supplied cursor could delete envelopes not yet returned); `cursor`
is a resume hint for the first connection only. After 10 minutes without a
call and with nothing buffered, the socket is closed and the bot released.

| Server answer | Plugin does |
|---|---|
| 404 / 426 on connect | No stream route: nothing is received. `chatlytics_poll` returns an error; the stream is retried every 60 s. |
| 503 / 429 / 409 / 5xx / network / close 1013 | Back off with jitter (honouring `Retry-After`) and retry the stream. |
| close 1012 (deploy, token rotated) | Reconnect after `reconnect.after_ms` + jitter (0 for `token_rotated`). |
| close 4409 (superseded) | Long backoff (60 s → 300 s) + a warning: another consumer holds this bot. |
| close 4401 / 4403, HTTP 401 / 403 | Stop; `chatlytics_poll` returns the token error. Re-checked every 300 s. |
| nothing (no ping, no frame) for 75 s | Reconnect. The server pings every 30 s. |

`chatlytics_health` reports the live transport under `inbound`.
`CHATLYTICS_TRANSPORT` accepts `auto` (default) and `stream`; both mean the
bot stream. An old `longpoll` value logs a warning and uses the stream.

**Bot-token only.** The server route is resolved via the bot bearer; the
plugin short-circuits with a clear migration error if only
`CHATLYTICS_API_KEY` is set.

### chatlytics_configure

```
chatlytics_configure(display_name?, trigger?, prefix?, suffix?, keyword_filter?, access_policy?)
```

Self-configures **this** bot via `PATCH /api/v1/bot/me`. Friendly flat fields
are translated to the server's strict wire contract; only the fields you pass
are updated. Configurable: display name, trigger word/operator/require_both,
outbound message prefix/suffix, keyword filter (keywords + dm/group scope),
and DM/group access allow-lists (always allow-lists — the server rejects
`allow_all`).

Identity and authority fields (session, account, default-bot status,
`permission_scope`, the token itself) are **not** editable here — the server
rejects them and the tool never sends them. **Bot-token only.**

### chatlytics_daily_summary_history

```
chatlytics_daily_summary_history(day?, subscription_id?, limit?, cursor?)
```

Reads the Daily Summaries generated in the last 30 days, newest day first, for
chats on the bot's own connection. It sends nothing.

- `day` — one day only (`YYYY-MM-DD`).
- `subscription_id` — one summary only.
- `limit` — page size, 1 to 200 (default 50).
- `cursor` — the previous page's `next_cursor`, with the same filters.

Returns `{ summaries, next_cursor, retention_days }`. It needs the bot's
`chatlytics_daily_summary_read` permission. A server that does not offer the
history yet is reported as such. **Bot-token only.**

