# Chatlytics Plugin for Claude Code

> **Like a Telegram bot, but for your WhatsApp.** Paste a bot token,
> get a WhatsApp-driven agent.

Give your Claude Code agent WhatsApp messaging superpowers via the
[Chatlytics](https://chatlytics.ai) REST API.

The plugin ships:

- **11 MCP tools** — `chatlytics_send`, `chatlytics_read`, `chatlytics_search`,
  `chatlytics_directory`, `chatlytics_actions`, `chatlytics_health`,
  `chatlytics_login`, `chatlytics_dispatch`, `chatlytics_poll`,
  `chatlytics_configure`, `chatlytics_daily_summary_history`.
- **A skill** that teaches Claude Code when and how to use WhatsApp.
- **WhatsApp inbox** — real-time inbound delivery via a session-driven background
  listener + 7 companion skills (see [the list](#companion-skills)) + a `SessionStart` hook that starts the listener automatically.

**Works on Windows, macOS, and Linux** — pure Node, no OS-specific code.

> **New here? Read [QUICKSTART.md](./QUICKSTART.md) — first WhatsApp message from Claude Code in under 5 minutes.**

**Docs:** [Tool reference](./docs/TOOLS.md) ·
[Authentication & scoping](./docs/AUTHENTICATION.md) ·
[Troubleshooting](./docs/TROUBLESHOOTING.md)

---

## What's new in v2.7.0 — real-time inbox

The background daemon model is replaced by a **session-driven listener** that
delivers messages in real time (~2s), directly into the conversation:

```
────────────────────────────────────────
📱 whatsapp message from Jane Doe: "see you at 5"
────────────────────────────────────────
```

- **SessionStart hook** runs `daemon/wa-listener-autostart.mjs` when a Claude Code
  session starts. It kicks off a background listener (`daemon/wa-poll-once.bundle.mjs`, bot stream)
  that the session itself drives.
- Messages appear **in the conversation, in real time** — no waiting for your
  next prompt. Edits show an `(edited)` tag.
- **Single-consumer guard** — only one Claude Code session listens at a time via
  a heartbeat lock (`~/.claude/whatsapp-cc/`). A second session stands down
  automatically so messages are never split across sessions.
- **Cross-platform** — works on Windows, macOS, and Linux. State (lock + cursor)
  lives in `~/.claude/whatsapp-cc/`.
- No desktop notifications (removed in v2.7.0) — messages land directly in the
  conversation.

---

## Install

Two-step install via Claude Code's plugin manager:

```bash
claude plugin marketplace add omernesh/chatlytics-claude-code
claude plugin install chatlytics@chatlytics-claude-code
```

That fetches a single self-contained bundled MCP server
(`servers/chatlytics-mcp.bundle.mjs`) plus skills and hooks. **No `npm install`
needed** — the bundle ships all dependencies inline. **This is the only way that gives you the inbox.**

### Install from npm (tools only, no inbox)

The plugin is published to npm as
[`@chatlytics/claude-code`](https://www.npmjs.com/package/@chatlytics/claude-code).
Install it and run the bundled installer — it copies the MCP server to a stable
path and registers it user-scoped (same durable install as the scripted path
below, no git clone required). It installs the MCP tools, **not** the skills and not the listener, so messages don't
arrive by themselves. Use it for scripts and servers, and don't install the plugin next to it: you would get every tool
twice.

```bash
npm install -g @chatlytics/claude-code
chatlytics-mcp-install --token sk_bot_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Or run it once without a global install:

```bash
npx -p @chatlytics/claude-code chatlytics-mcp-install --token sk_bot_xxx
```

Re-run after `npm update -g @chatlytics/claude-code` to refresh the stable copy.

### Scripted user-scope install (tools only, no inbox)

Plugin-cache directories are version-pinned and wiped on every plugin update.
For a durable, plugin-manager-independent install, use the bundled installer.
It copies the server to a stable path (`~/.chatlytics/mcp/chatlytics-mcp.mjs`)
and registers it user-scoped:

```bash
git clone https://github.com/omernesh/chatlytics-claude-code.git
cd chatlytics-claude-code
node scripts/install.mjs --token sk_bot_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Options (all prompt-free; env vars work too):

```bash
node scripts/install.mjs \
  --token sk_bot_xxx \                       # or env CHATLYTICS_BOT_TOKEN (preferred)
  --url https://node.chatlytics.ai \         # or env CHATLYTICS_API_URL (this is the default)
# --dry-run                                  # print actions, change nothing
```

The script is **idempotent** — re-run it after a `git pull` to refresh the
stable copy and re-register. Under the hood it runs:

```bash
claude mcp add -s user chatlytics \
  -e CHATLYTICS_BOT_TOKEN=sk_bot_... \
  -e CHATLYTICS_API_URL=https://node.chatlytics.ai \
  -- node ~/.chatlytics/mcp/chatlytics-mcp.mjs
```

> **Restart required:** mid-session installs do NOT surface tools until the
> Claude Code session restarts.

### Local / development install

```bash
git clone https://github.com/omernesh/chatlytics-claude-code.git
cd chatlytics-claude-code
cd servers && npm install && npm run build   # rebuild bundle after source edits
```

---

## Setup

Minimal setup is a single env var — your bot token. Set it in your Claude Code
settings (global `~/.claude/settings.json` recommended):

```json
{
  "env": {
    "CHATLYTICS_BOT_TOKEN": "sk_bot_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  }
}
```

Get your bot token from the **Chatlytics dashboard** at
[app.chatlytics.ai](https://app.chatlytics.ai): go to **Bots → Create Bot**, choose
the WhatsApp number it uses, and copy the `sk_bot_…` token. **It is shown once, so store it
somewhere safe.** Lost it? Rotate the token on the same page and use the new one.

`CHATLYTICS_API_URL` is **optional** — it defaults to `https://node.chatlytics.ai`
(the hosted Chatlytics API) — you normally never need to set it.

```json
{
  "env": {
    "CHATLYTICS_BOT_TOKEN": "sk_bot_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "CHATLYTICS_API_URL": "https://node.chatlytics.ai"
  }
}
```

---

**Restart Claude Code** afterwards.

---

## Verify install

In any Claude Code session, ask:

> use `chatlytics_login` to test my connection

Expected response:

```
✅ Connected to Chatlytics at https://node.chatlytics.ai (auth mode: bot_token).
Webhook registered.
Bot: my-bot (fp=a1b2c3d4)
Session: abc12345_yourname
Default bot: yes
```

If you see a clear error instead, check the **Troubleshooting** section below.

---

## WhatsApp inbox

The listener starts with **your first message** in a session: type anything, for example "hi". From then on, allow-listed
contacts and groups deliver their messages directly into your conversation:

```
────────────────────────────────────────
📱 whatsapp message from Jane Doe: "see you at 5"
────────────────────────────────────────
```

To receive messages from a contact or group, add them to the allow-list:

```
/add-to-allowlist Jane Doe
/add-to-allowlist Team Chat group
```

> **Auto-allow on send.** If you send a WhatsApp message to a contact who **isn't**
> on your allow-list, they're automatically granted **8 hours** of allow-list access
> (DMs only) so their reply routes straight back into this conversation. It
> auto-expires after 8 hours — use `/add-to-allowlist <contact>` to keep them
> permanently. The list decides who reaches the bot. If the bot may not write to somebody on it yet, sending gives it
> 8 hours for that too.

> **When does a message reach you?** In a direct chat: when the sender is on the list and, if your bot has a trigger word,
> uses it. In a group: when the group is on the list and the message calls the bot, with its trigger word or, if the bot's
> trigger is `@`, with a mention.

**Pictures, voice notes and files** show as `[picture]`, `[voice note or audio]`, `[video]`, `[file]` or `[sticker]`. Ask
Claude to look at one: it saves the file and can read pictures, PDFs and text. It can't listen to a voice note. A saved
file that is older than a day is deleted when the next one is saved.

**Does Claude ask for permission after every message?** The listener runs as a background command and is started again after
each delivery. In auto mode Claude Code decides by itself. In manual mode, allow these in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "Bash(node *wa-poll-once.bundle.mjs*)",
      "Bash(node *wa-media.mjs*)",
      "Read(~/.claude/whatsapp-cc/**)"
    ]
  }
}
```

On Windows the listener runs in PowerShell, so use `"PowerShell(node *wa-poll-once.bundle.mjs*)"` and
`"PowerShell(node *wa-media.mjs*)"`. The third line lets Claude open received files and look up the chat to answer. Each
message that Claude sends is still asked about, unless you allow it when it asks.

**What if the connection breaks?** The listener reconnects by itself. If nothing can be received for two minutes, Claude
tells you once, and the listener keeps trying. If the token is refused or the bot is paused, it stops: fix that, then ask
Claude to start the WhatsApp inbox again.

### Companion skills

| Skill | What it does |
|-------|-------------|
| `/whatsapp` | Check the inbox on demand |
| `/send-whatsapp <contact> <message>` | Send a new WhatsApp message |
| `/reply-whatsapp [contact] <message>` | Reply to a received message |
| `/react-whatsapp [contact] <emoji>` | React to a message |
| `/add-to-allowlist <contact-or-group> [dm\|group]` | Allow a contact/group's messages to reach you |
| `/list-allowlist` | Show the current allow-list |
| `/remove-from-allowlist <contact-or-group> [dm\|group]` | Remove from the allow-list |

### How it works

1. A **SessionStart hook** tells Claude to start the listener. Claude does that with its first turn.
2. The listener holds one persistent connection to Chatlytics (the bot stream) and
   receives new messages addressed to your bot the moment they arrive. A server without
   the stream delivers nothing; the listener reports it as an error.
3. Each incoming message is framed and delivered **into the conversation in real time**.
4. The **single-consumer guard** ensures only one session listens at a time — open
   a second Claude Code window and it stands down gracefully. When the first one is closed, start a new session (or use
   `/clear`) and that one listens.

State lives in `~/.claude/whatsapp-cc/`: the lock, the position in the stream, the last 20 messages (`state.json`), group
messages kept as background, and saved files. Requires `CHATLYTICS_BOT_TOKEN`.

---

## MCP tools

The plugin ships 11 MCP tools:

| Tool | What it does |
|------|-------------|
| `chatlytics_send` | Send a message to any contact or group |
| `chatlytics_read` | Read recent messages from a chat |
| `chatlytics_search` | Find a contact, group, or channel by name |
| `chatlytics_directory` | Browse all known chats |
| `chatlytics_actions` | List the full action catalog (~100 actions) |
| `chatlytics_health` | Check connection and session status |
| `chatlytics_login` | Validate your bot token and confirm identity |
| `chatlytics_dispatch` | Invoke an action by name (reactions, pins, group and contact lookups…). It sends no messages, polls or files with a bot token |
| `chatlytics_poll` | Receive inbound messages (bot stream; bot token required) |
| `chatlytics_configure` | Self-configure the bot (trigger, access policy, display name…) |
| `chatlytics_daily_summary_history` | Read the Daily Summaries of the last 30 days (bot token required) |

`chatlytics_send` and `chatlytics_read` accept either a JID
(`15550100123@c.us`, `120363...@g.us`) or a contact/group name — names are
auto-resolved. Ambiguous names return a picker listing candidates.

Example asks:

- "Send a WhatsApp message to Omer saying hello"
- "Read my recent messages from the Team Chat group"
- "Create a WhatsApp group called Beta Testers with Omer and Sammie" (only if the owner allowed this bot to change groups)
- "Who is in the Team Chat group?"
- "Add a 🔥 reaction to my last message in Team Chat"
- "Archive the chat with the plumber"

---

## Update

```bash
claude plugin marketplace update chatlytics-claude-code
```

```bash
claude plugin update chatlytics@chatlytics-claude-code
```

Then restart Claude Code. Your token and the inbox state stay. With the npm or scripted install, run the installer again.

### Back to an older version

Take the full commit id (40 characters) of that version from the
[history on GitHub](https://github.com/omernesh/chatlytics-claude-code/commits/main):

```bash
claude plugin marketplace remove chatlytics-claude-code
```

```bash
claude plugin marketplace add omernesh/chatlytics-claude-code#<commit id>
```

```bash
claude plugin install chatlytics@chatlytics-claude-code
```

Then restart Claude Code. Your token and the inbox state stay. It keeps that version until you do the same once more without
`#<commit id>`. The tags `v3.26` to `v3.30` in this repository are not versions of the plugin.

## Remove

```bash
claude plugin uninstall chatlytics@chatlytics-claude-code
```

```bash
claude plugin marketplace remove chatlytics-claude-code
```

These stay until you delete them:

- the folder `~/.claude/whatsapp-cc/`, which holds received messages and files;
- `CHATLYTICS_BOT_TOKEN` in `~/.claude/settings.json`. To make the token useless, rotate it or delete the bot in the
  dashboard.

Did you use the npm or scripted install? Then run `claude mcp remove -s user chatlytics` and delete `~/.chatlytics/mcp/`.

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Messages not showing | `CHATLYTICS_BOT_TOKEN` missing or wrong | Verify the token is set in `~/.claude/settings.json` and restart the session |
| Messages not showing in a new session | The listener starts with your first message | Type anything. Then check `/list-allowlist` |
| `Another program or computer now receives this bot's messages` | The same bot is used in two places | Close the other one, or create a second bot |
| Two sessions open — only one shows messages | Expected behavior — single-consumer guard | The second session stands down by design; close one session |
| `HTTP 401` | Wrong or rotated token | Rotate at app.chatlytics.ai → Bots, copy the new `sk_bot_*`, update settings, restart |
| `HTTP 403` | The token is right, but Chatlytics refuses: the bot is paused or was removed, the subscription doesn't cover it, or the bot may not do this | The text says which one and where to change it |
| Text says `answered with a web page` or `doesn't know this address` | `CHATLYTICS_API_URL` points somewhere else | Remove it from `~/.claude/settings.json` (the default is right) and restart |
| Request times out (`AbortError`) | `CHATLYTICS_API_URL` points at a dead/unroutable address | Use `https://node.chatlytics.ai` (the default) |
| Connection refused (instant) | Wrong host or port | Verify `CHATLYTICS_API_URL`; hosted default is `https://node.chatlytics.ai` (no port) |
| `SUPERSEDED (4409)` in the MCP log | Two consumers on one bot token (two sessions calling `chatlytics_poll`, or the inbox listener plus `chatlytics_poll`) | Keep one consumer per bot; the other backs off and stops on its own after 10 idle minutes |
| "no stream route (HTTP 404/426)" | The server at `CHATLYTICS_API_URL` does not offer the bot stream, so nothing can be received | Check `CHATLYTICS_API_URL` (default `https://node.chatlytics.ai`). The plugin retries by itself. |
| Warning about `CHATLYTICS_TRANSPORT=longpoll` | The server retired long-poll | Remove the setting. Messages still arrive over the bot stream. |
| Tools missing after install | Mid-session install | Restart the Claude Code session |
| `webhook_registered` not true | WhatsApp session disconnected | Open app.chatlytics.ai → WhatsApp numbers and re-scan the QR code |

Full failure matrix: [docs/TROUBLESHOOTING.md](./docs/TROUBLESHOOTING.md).

---

## Versioning

The plugin is versioned independently from the Chatlytics service. It tracks
the **Chatlytics REST API contract**. See [CHANGELOG.md](./CHANGELOG.md) for
plugin release notes.

## License

MIT — see [LICENSE](./LICENSE).
