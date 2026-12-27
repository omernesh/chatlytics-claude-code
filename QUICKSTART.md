# Chatlytics for Claude Code — Quickstart

Goal: send your first WhatsApp message from Claude Code and receive replies in real time — in under 5 minutes.

---

## 1. Prerequisites

- **Claude Code installed** — see https://docs.claude.com/en/docs/claude-code
- **A Chatlytics account** with a linked WhatsApp session. Sign in at
  [app.chatlytics.ai](https://app.chatlytics.ai). Under **WhatsApp numbers**, the session
  should show `WORKING`. If not, scan the QR code from WhatsApp on your phone
  (Settings → Linked Devices).

---

## 2. Get your bot token

1. Go to [app.chatlytics.ai](https://app.chatlytics.ai) and sign in.
2. Go to **Bots → Create Bot** and choose the WhatsApp number it uses.
3. Copy the `sk_bot_…` token.

That token is your `CHATLYTICS_BOT_TOKEN`. It is shown once, so store
it somewhere safe. Lost it? Rotate it on the same page.

---

## 3. Install the plugin

```bash
claude plugin marketplace add omernesh/chatlytics-claude-code
claude plugin install chatlytics@chatlytics-claude-code
```

No `npm install` needed — the MCP server ships as a single self-contained bundle.

Verify it landed:

```bash
claude plugin list
# → chatlytics@chatlytics-claude-code  ✔ enabled
```

---

## 4. Add your bot token

Open your Claude Code settings. Global settings apply to all projects
(recommended):

- **macOS / Linux:** `~/.claude/settings.json`
- **Windows:** `%USERPROFILE%\.claude\settings.json`

Add or merge the `env` block:

```json
{
  "env": {
    "CHATLYTICS_BOT_TOKEN": "sk_bot_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  }
}
```

`CHATLYTICS_API_URL` is optional — it defaults to `https://node.chatlytics.ai`.

**Restart Claude Code** so it picks up the new env var. The restart is required —
the MCP server does not surface its tools until the session restarts.

---

## 5. Verify the connection

In a new Claude Code session, ask:

> use chatlytics_login to test my connection

Expected output:

```
✅ Connected to Chatlytics at https://node.chatlytics.ai (auth mode: bot_token).
Webhook registered.
Bot: my-bot (fp=a1b2c3d4)
Session: abc12345_yourname
Default bot: yes
```

If you see a `❌`, check the **Common issues** table below.

---

## 6. Send your first message

Ask Claude:

> send "hello from claude code" to Omer on WhatsApp

A phone number works too. For somebody new, write it with `+` and the country code: `+15550100123`. Claude resolves the name, sends the message, and confirms.
Check your phone — the message should be there.

---

## 7. Receive messages in real time

The listener starts with your first message in a session, so type anything first. To receive a contact's messages,
add them to the allow-list:

```
/add-to-allowlist Omer
```

The next message they send will appear directly in your conversation:

```
────────────────────────────────────────
📱 whatsapp message from Omer: "got it, thanks"
────────────────────────────────────────
```

A picture shows as `[picture]`: ask Claude to look at it. A group only reaches you when it is on the list and the
message calls the bot, with its trigger word or, if the bot's trigger is `@`, with a mention.

To reply:

```
/reply-whatsapp got it!
```

Only one Claude Code session listens at a time (single-consumer guard). If you
have two sessions open, the first one listens. When you close it, start a new session or use `/clear`, and that one listens.

---

## 8. Common issues

| Symptom | Fix |
|---------|-----|
| `❌ HTTP 401` | Token wrong or rotated — update `CHATLYTICS_BOT_TOKEN` in settings and restart |
| `❌ HTTP 403` | The token is right, but the bot is paused or was removed, the subscription doesn't cover it, or the bot may not do this. The text says which |
| Asked for permission after every message | See [WhatsApp inbox](./README.md#whatsapp-inbox) in the README |
| Messages not showing | Verify `CHATLYTICS_BOT_TOKEN` is set; restart the session and type anything; check `/list-allowlist` |
| Request times out | `CHATLYTICS_API_URL` is pointing somewhere wrong — reset it to `https://node.chatlytics.ai` |
| Tools not found | Restart Claude Code after install |
| `webhook_registered` not true | Session disconnected — re-scan QR at app.chatlytics.ai → WhatsApp numbers |

---

## 9. What's next

| Skill | What it does |
|-------|-------------|
| `/whatsapp` | Check the inbox on demand |
| `/send-whatsapp <contact> <message>` | Send a new message |
| `/reply-whatsapp [contact] <message>` | Reply to a received message |
| `/react-whatsapp [contact] <emoji>` | React to a message |
| `/add-to-allowlist <contact-or-group> [dm\|group]` | Allow a contact/group's messages |
| `/list-allowlist` | Show the allow-list |
| `/remove-from-allowlist <contact-or-group> [dm\|group]` | Remove from the allow-list |

To update or remove the plugin, see [README.md](./README.md#update).

For the full tool reference and advanced examples, see
[README.md](./README.md) and [docs/TOOLS.md](./docs/TOOLS.md).
