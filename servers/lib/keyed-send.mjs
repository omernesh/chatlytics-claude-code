// One WhatsApp message = one request_id (chatlytics#2021).
//
// The server sends a request_id at most once. Without one, an answer lost on the
// way back looks like a failure, and the retry delivers the message twice. So
// every send carries an id, and when the answer is lost we ask the server what
// became of that id (GET /api/v1/send/{request_id}) instead of guessing.
import { randomUUID } from "node:crypto";

// Together under 60s, the usual tool-call timeout of an MCP client.
export const SEND_TIMEOUT_MS = 40_000;
export const TOTAL_BUDGET_MS = 52_000;
const LOOKUP_TIMEOUT_MS = 5_000;
const LOOKUP_EVERY_MS = 3_000;

const again = (id) => `Call this tool again with the same arguments and request_id "${id}"`;

/** True when the error leaves open whether the message went out. */
function outcomeOpen(err) {
  if (err?.status === undefined) return true; // timeout or lost connection
  if (err.data?.code === "idempotency_in_progress") return true;
  // A gateway in front of the server gave up: no JSON body, the send may go on.
  return err.status >= 500 && (typeof err.data !== "object" || err.data === null);
}

/**
 * A long text goes out in parts, and a later part can fail (HTTP 207, #2). The
 * parts that arrived can't be taken back, so only the missing text may be sent.
 * The server gives that text once, in the first answer: a replay or a lookup
 * has only the counts. `unconfirmed_chunk` (counted from 1) is a part that timed
 * out: it may have arrived, so it is kept apart from the missing text.
 */
function partlySent(data) {
  const parts = Array.isArray(data?.remaining_chunks) ? [...data.remaining_chunks] : [];
  const part = data?.unconfirmed_chunk;
  const maybe = part ? parts.shift() : undefined;
  const missing = parts.join("");
  const counts = data?.chunks_sent && data?.chunks ? ` (${data.chunks_sent} of ${data.chunks} parts)` : "";
  const ids = data?.message_ids?.length ? `\nDelivered message ids: ${data.message_ids.join(", ")}` : "";
  const next = maybe
    ? `Part ${part} may have arrived too. Read the chat first. Then send, as a new message without request_id, part ${part} only if it isn't there${missing ? ", followed by the text that was not delivered" : ""}.${ids}\n--- part ${part}, may have arrived ---\n${maybe}\n${missing ? `--- not delivered ---\n${missing}\n` : ""}--- end ---`
    : missing
    ? `Send only the text between the two lines below, as a new message without request_id.${ids}\n--- not delivered ---\n${missing}\n--- end ---`
    : `Read the chat to see where it stops, then send only the missing rest, as a new message without request_id.${ids}`;
  return { isError: true, text: `Only part of the message was delivered${counts}. Don't send the whole message again. ${next}` };
}

/**
 * @param {(method: string, path: string, body?: object, timeoutMs?: number) => Promise<any>} call
 *   rejects with an Error carrying `status` and `data` when the server answered.
 * @param {() => Promise<boolean>} [onUnpaired] the bot may not write to this chat: give it
 *   access. True sends once more, under the same id: a refused send doesn't use the id up.
 * @returns {Promise<{ isError: boolean, text: string }>}
 */
export async function keyedSend({ call, body, requestId, onUnpaired, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const id = requestId?.trim() || `cc-${randomUUID()}`;
  const started = now();
  try {
    const data = await call("POST", "/api/v1/send", { ...body, request_id: id }, SEND_TIMEOUT_MS);
    if (data?.partial === true) return partlySent(data);
    const replay = data?.idempotent_replay === true ? "Already sent earlier under this request_id, not sent again.\n" : "";
    return { isError: false, text: `${replay}${JSON.stringify(data, null, 2)}\nrequest_id: ${id}` };
  } catch (err) {
    if (err.status === 403 && err.data?.error === "bot_unpaired") {
      if (onUnpaired && (await onUnpaired())) return keyedSend({ call, body, requestId: id, now, sleep });
      const hint = err.data.hint ? ` ${err.data.hint}` : "";
      return { isError: true, text: `Not sent: this bot may not write to this chat (bot_unpaired).${hint}\nIf you try this same message again, pass request_id "${id}".` };
    }
    if (!outcomeOpen(err)) {
      const next =
        err.data?.code === "send_outcome_unknown"
          ? "It may or may not have been delivered. Don't send it again under a new id; check the chat first."
          : err.data?.code === "idempotency_key_reused"
          ? "For a new message, leave request_id out."
          : `If you try this same message again, pass request_id "${id}".`;
      return { isError: true, text: `${err.message}\n${next}` };
    }
  }

  let state = null;
  for (;;) {
    try {
      state = await call("GET", `/api/v1/send/${encodeURIComponent(id)}`, undefined, LOOKUP_TIMEOUT_MS);
    } catch {
      // Keep the last state: a failed lookup says nothing about the message.
    }
    if (state && state.status !== "in_progress") break;
    if (now() - started + LOOKUP_EVERY_MS + LOOKUP_TIMEOUT_MS > TOTAL_BUDGET_MS) break;
    await sleep(LOOKUP_EVERY_MS);
  }

  const outcome = state?.outcome ? `\n${JSON.stringify(state.outcome, null, 2)}` : "";
  switch (state?.status) {
    case "sent":
      return { isError: false, text: `Sent. The answer was slow or got lost, but the server confirms this send.${outcome}\nrequest_id: ${id}` };
    case "partial":
      return partlySent(state.outcome);
    case "in_progress":
      return { isError: false, text: `Still sending, not finished yet. Don't send it under a new id. ${again(id)} in a few seconds to get the result; nothing is sent twice.` };
    case "not_found":
      return { isError: true, text: `Not delivered. ${again(id)} to send it; nothing is sent twice.` };
    case "unknown":
      return { isError: true, text: `Delivery unknown: WhatsApp did not confirm it in time. Don't send it again under a new id; check the chat first.${outcome}` };
    default:
      return { isError: true, text: `Delivery unknown: no answer from Chatlytics, and its status could not be read. ${again(id)}; nothing is sent twice.` };
  }
}
