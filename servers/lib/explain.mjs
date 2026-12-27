// What an error means for the user, and what to do. The model relays these texts.
//
// A 403 is mostly NOT about the token: Chatlytics knows the bot and says why it refuses. DO NOT
// send the user to check the token for one; only a 401 is about it.

export const SETTINGS_FILE = "~/.claude/settings.json";
const APP = "https://app.chatlytics.ai";

const BY_CODE = {
  bot_paused: `This bot is paused, so it neither sends nor receives. The token is right. Resume the bot at ${APP} → Bots, then try again. If that is refused, see ${APP} → Plan & billing.`,
  bot_revoked: `This bot was removed. That can't be undone. Create a new bot at ${APP} → Bots, put its token in ${SETTINGS_FILE} and restart Claude Code.`,
  subscription_invalid: `Nothing can be sent or received, because the Chatlytics subscription doesn't cover it right now. The token is right. The account's owner can see why at ${APP} → Plan & billing.`,
};

const raw = (data) => (typeof data === "string" ? data : JSON.stringify(data));
const isPage = (data) => typeof data === "string" && /^\s*<(!doctype|html|\?xml)/i.test(data);

/** The server answered with an error status. `kind` names the variable that holds the credential. */
export function explainStatus(status, data, { url, kind = "CHATLYTICS_BOT_TOKEN" }) {
  const elsewhere = `If you set CHATLYTICS_API_URL in ${SETTINGS_FILE}, remove it (the default is right for hosted Chatlytics) and restart Claude Code.`;
  if (isPage(data)) return `HTTP ${status}: ${url} answered with a web page, not as Chatlytics does. ${elsewhere}`;
  const code = data?.error;
  if (status === 401) {
    return `Chatlytics rejected the credential (HTTP 401): the token is wrong, or it was replaced. ` +
      `Copy it again, or rotate it, at ${APP} → Bots. Set it as ${kind} in ${SETTINGS_FILE} and restart Claude Code. ` +
      `Raw response: ${raw(data).slice(0, 300)}`;
  }
  if (status === 403) {
    const known = Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : "Chatlytics knows this token, but doesn't allow this. The raw response says why. What a bot may do is set at " + `${APP} → Bots.`;
    return `HTTP 403: ${known} Raw response: ${raw(data).slice(0, 300)}`;
  }
  if (status === 404 && code === "not_found") return `HTTP 404: ${url} doesn't know this address. ${elsewhere} Raw response: ${raw(data).slice(0, 300)}`;
  return `HTTP ${status}: ${raw(data)}`;
}

/** No answer at all: no connection, a wrong address, or too slow. */
export function explainNoAnswer(err, url) {
  if (err?.cause?.code === "ERR_INVALID_URL" || err?.code === "ERR_INVALID_URL") {
    return `Could not reach ${url}: that isn't a web address. Correct CHATLYTICS_API_URL in ${SETTINGS_FILE}, or remove it, and restart Claude Code.`;
  }
  // fetch() only says "fetch failed"; its cause says why.
  const why = err?.name === "TimeoutError" || err?.name === "AbortError" ? "no answer in time" : err?.cause?.message || err?.cause?.code || err?.message || String(err);
  return `Could not reach ${url}: ${why}. Check the internet connection${url === "https://node.chatlytics.ai" ? "" : ` and CHATLYTICS_API_URL in ${SETTINGS_FILE}`}, then try again.`;
}
