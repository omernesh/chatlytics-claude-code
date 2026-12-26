---
name: add-to-allowlist
description: Add a WhatsApp contact or group to your bot's access-policy allow-list from inside Claude Code, so that their messages reach the bot. No admin UI needed. Use when the user runs /add-to-allowlist, or says "add <contact> to the allowlist", "let <contact> reach the bot", "allow <group>", "I want to get <x>'s messages here", "whitelist <contact>". Form — /add-to-allowlist <contact-or-group> [dm|group]. Part of the `whatsapp` inbox family.
---

# /add-to-allowlist

Add a contact (DM) or group to the **current bot's access-policy allow-list**, so its messages reach the bot. Talks
directly to the bot-self REST API (`/api/v1/bot/me`) with the bot bearer: no admin session, no web UI.

## Preconditions

- `CHATLYTICS_BOT_TOKEN` (a `sk_bot_*` value) must be set in the environment. If it is missing, tell the user to
  configure the bot token and stop. `CHATLYTICS_API_URL` is optional.

## Parse the arguments

`/add-to-allowlist <contact-or-group> [dm|group]`

- Everything except an optional trailing `dm` / `group` keyword is the contact/group name (or a raw JID / phone number).
- **Scope**: the resolved JID decides: `…@g.us` → `group`; `…@c.us` / `…@lid` → `dm`. If the user named the other
  scope, ask what they mean.

## Resolve the target to a JID

- A raw JID → use it as it is. A phone number with `+` and its country code → digits only, plus `@c.us`.
- Otherwise look the name up with `chatlytics_directory({ search: "<name>", type: "contact" })` or `type: "group"`.
- No match or more than one → **ask the user**. The allow-list decides who reaches the bot, so never guess.

## Read the current list first

The PATCH **replaces** a bucket's `entries`, so send the FULL list, the old entries and the new one:

```bash
curl -s "${CHATLYTICS_API_URL:-https://node.chatlytics.ai}/api/v1/bot/me" \
  -H "Authorization: Bearer $CHATLYTICS_BOT_TOKEN"
```

Look at `.access_policy.<scope>`:

- `type` is `allow_all` → everybody is let in already. Say so and **stop: do NOT PATCH**. It would turn "everybody"
  into a list with one entry.
- `entries` holds the JID already → say so and stop.
- `.access_policy` is `null` → there is no list yet, or the server couldn't read it. Tell the user that saving replaces
  whatever list there is, and go on only if they agree. Treat `entries` as `[]`.

## Save

```bash
curl -s -X PATCH "${CHATLYTICS_API_URL:-https://node.chatlytics.ai}/api/v1/bot/me" \
  -H "Authorization: Bearer $CHATLYTICS_BOT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"modules":{"access-policy":{"config":{"<scope>":{"type":"allow_list","entries":[<all JIDs>]}}}}}'
```

`<scope>` is `dm` or `group`. The other bucket stays as it is.

## Confirm

Read `/api/v1/bot/me` again. Only when the JID is in `.access_policy.<scope>.entries`, report one line:

`✅ Added <name> (<jid>) to the bot's <scope> allow-list (<N> entries).`

Then say what calls the bot, if it matters:

- **Group:** a message reaches the bot when it uses the bot's trigger word or, if the trigger is `@`, mentions it.
- **DM:** if the bot has a trigger word, the message needs it.

If the answer to the PATCH has the new JID in `dm_reply_not_enabled`, the contact can write to the bot, but the bot can't
write to them yet. Say so: `chatlytics_send` gives the bot 8 hours of access each time it needs them. For lasting access
the owner turns on "Let the bot give itself permanent access" in the bot's permissions, and then the list is saved again.

Report errors plainly: 401 → the bot token is invalid or was replaced; 400 → the server's message.

## Examples

- `/add-to-allowlist Jane Doe` → resolves Jane Doe → adds the `@c.us` JID to **dm**.
- `/add-to-allowlist Team Chat group` → adds the `@g.us` JID to **group**.
