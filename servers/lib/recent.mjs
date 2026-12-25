/**
 * The last messages the listener delivered, in ~/.claude/whatsapp-cc/state.json.
 * /whatsapp shows them, and /reply-whatsapp and /react-whatsapp find the chat and
 * the message there: the line in the conversation names neither.
 *
 * Shape: { last, recent: [oldest … newest] }, each
 * { name, chatType, chatName, chatJid, senderJid, sessionId, messageId, media, edited, fromOwner, text, ts }
 */
import fs from 'fs';
import path from 'path';
import { cleanChatName, localPart, mediaLabel, messageText } from './format-envelope.mjs';

const MAX_RECENT = 20;
const MAX_TEXT = 2000;

export async function noteRecent(file, envelopes, resolveName) {
  let recent = [];
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8')).recent;
    if (Array.isArray(old)) recent = old;
  } catch { /* none yet, or unreadable: start empty */ }
  for (const env of envelopes) {
    const senderJid = env.sender_jid ?? env.entity_jid ?? '';
    const isGroup = env.chat_type === 'group';
    recent.push({
      name: cleanChatName(env.sender_name) ?? cleanChatName(await resolveName(senderJid)) ?? localPart(senderJid),
      chatType: env.chat_type ?? null,
      chatName: isGroup || env.trigger_source === 'from_me'
        ? cleanChatName(env.chat_name) ?? cleanChatName(await resolveName(env.entity_jid)) : null,
      chatJid: env.entity_jid ?? null,
      senderJid: senderJid || null,
      sessionId: env.session_id ?? null,
      messageId: env.message_id ?? null,
      media: mediaLabel(env) || null,
      edited: env.edited === true,
      fromOwner: env.trigger_source === 'from_me',
      text: [...messageText(env)].slice(0, MAX_TEXT).join(''),
      ts: Number(env.received_at ?? env.ts) || Date.now(),
    });
  }
  recent = recent.slice(-MAX_RECENT);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ last: recent[recent.length - 1] ?? null, recent }, null, 1), { mode: 0o600 });
  } catch { /* fail-open: the message itself is already on its way */ }
}
