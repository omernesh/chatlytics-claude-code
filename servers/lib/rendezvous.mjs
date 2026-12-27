/**
 * The server's note that a message names an agent on Rendezvous (`rendezvous_agent`).
 * The model gets it next to the message, never inside what the sender wrote. Only the
 * fields below are read; a field that doesn't look right gives no note, never an error.
 */

const MAX_HINT_CHARS = 1000;
const ID = /^rdv1:[A-Za-z0-9]{8,100}$/;
const FINGERPRINT = /^rdv1:[A-Za-z0-9]{1,16}(?:…|\.\.\.)[A-Za-z0-9]{1,16}$/;
const CHAT = /^[A-Za-z0-9]{1,32}$/;
const isText = (v, shape) => typeof v === 'string' && shape.test(v);

/** The known fields, checked; null when `value` names no agent. */
export function cleanAgent(value) {
  if (!value || typeof value !== 'object' || !isText(value.id, ID) || !isText(value.fingerprint, FINGERPRINT)) return null;
  const agent = { id: value.id, fingerprint: value.fingerprint, verified: value.verified === true };
  if (isText(value.chat, CHAT)) agent.chat = value.chat;
  if (typeof value.hint === 'string') {
    const hint = [...value.hint.replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim()];
    if (hint.length) agent.hint = hint.length > MAX_HINT_CHARS ? `${hint.slice(0, MAX_HINT_CHARS).join('')}…` : hint.join('');
  }
  return agent;
}

/** The note for the model, or null. Without the server's hint there is nothing to say. */
export function agentNote(env) {
  const agent = cleanAgent(env?.rendezvous_agent);
  return agent?.hint ? `${agent.hint} id: ${agent.id} fingerprint: ${agent.fingerprint}` : null;
}

/** An envelope or a whole history answer with each message's field cut down to cleanAgent. Everything else stays. */
export function cleanAgents(value) {
  if (Array.isArray(value)) return value.map(cleanAgents);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, inner] of Object.entries(value)) {
    if (key !== 'rendezvous_agent') out[key] = cleanAgents(inner);
    else {
      const agent = cleanAgent(inner);
      if (agent) out[key] = agent;
    }
  }
  return out;
}
