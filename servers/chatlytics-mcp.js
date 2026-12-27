import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { parseTransport } from "./lib/stream.mjs";
import { StreamInbox, DEFAULT_BUFFER_MAX } from "./lib/inbox.mjs";
import { keyedSend } from "./lib/keyed-send.mjs";
import { apiUrl, envValue } from "./lib/env.mjs";
import { cleanAgents } from "./lib/rendezvous.mjs";

// v4.0 MCP-SCOPED-01 (Phase 334) — env-var resolution
// BOT_TOKEN takes precedence; API_KEY is the legacy v3.37 fallback. AUTH_VALUE
// is what callApi() emits in `Authorization: Bearer <value>` regardless of
// which env var supplied it. AUTH_MODE is the LABEL emitted at boot for
// observability — NEVER log the raw value (INV-02 token plaintext discipline).
const API_URL = apiUrl();
const BOT_TOKEN = envValue("CHATLYTICS_BOT_TOKEN");
const API_KEY = envValue("CHATLYTICS_API_KEY");
// Bot tokens are session-pinned server-side; bot-token callers never need a session.
// Legacy api_key callers who need session routing must pass `session` per-call.
// CHATLYTICS_SESSION is no longer read — removed in v2.7.6 (bot token pins server-side).
const AUTH_VALUE = BOT_TOKEN || API_KEY;
const AUTH_MODE = BOT_TOKEN ? "bot_token" : (API_KEY ? "api_key" : "none");

// v2.1.2 — first-use onboarding. When no bot token is configured
// (AUTH_MODE === "none"), every user-facing DATA tool short-circuits with this
// relayable prompt instead of falling through to an unauthenticated 401. The
// 401/403 path in callApi() is the WRONG-token message (a token IS set but bad)
// and stays distinct. Do NOT mention BotDaddy — that onboarding route isn't live.
const NO_TOKEN_PROMPT = [
  "⚠️ Chatlytics needs a bot token before it can send or read WhatsApp.",
  "",
  "No CHATLYTICS_BOT_TOKEN is configured yet. Get one (it looks like `sk_bot_…`) either way:",
  "  • Web UI — sign in at https://app.chatlytics.ai → Bots → Create Bot, then copy the token (shown only once).",
  "  • CLI — `chatlytics bots create --session <your-session-id> --name <bot-name>` (needs an admin API key).",
  "",
  "Then add it to the `env` block of your `.claude/settings.json` as `CHATLYTICS_BOT_TOKEN` and restart Claude Code.",
  "You can re-check anytime with the `chatlytics_login` tool.",
].join("\n");

// IN-01: Warn on missing env vars at startup
if (!envValue("CHATLYTICS_API_URL")) {
  console.error("[chatlytics-mcp] CHATLYTICS_API_URL not set — using default https://node.chatlytics.ai");
}
if (AUTH_MODE === "none") {
  console.error("[chatlytics-mcp] Warning: neither CHATLYTICS_BOT_TOKEN nor CHATLYTICS_API_KEY set — API calls will be unauthenticated");
} else {
  // v4.0 MCP-SCOPED-01: log auth MODE, never the value. DO NOT CHANGE — INV-02.
  console.error(`[chatlytics-mcp] Auth mode: ${AUTH_MODE}`);
}

// The server answered with an error: keep its status and body for keyedSend().
function apiError(status, data, message) {
  return Object.assign(new Error(message), { status, data });
}

async function callApi(method, path, body, timeoutMs = 30_000) {
  const url = `${API_URL}${path}`;
  const headers = { "Content-Type": "application/json" };
  // v4.0 MCP-SCOPED-02: single Bearer header path; value sourced from BOT_TOKEN
  // (preferred) or API_KEY (legacy fallback). NO new header types.
  if (AUTH_VALUE) headers["Authorization"] = `Bearer ${AUTH_VALUE}`;

  const opts = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!res.ok) {
    // CC-P8 + v4.0 MCP-SCOPED-01: distinct, actionable error for auth failures
    // so the LLM can relay the fix path. References BOTH env-var names; do not
    // interpolate token values into the message (INV-02).
    if (res.status === 401 || res.status === 403) {
      const rawBody = typeof data === "string" ? data : JSON.stringify(data);
      throw apiError(
        res.status,
        data,
        `Chatlytics API rejected the credential (HTTP ${res.status}). ` +
          `Verify CHATLYTICS_BOT_TOKEN (preferred, v4.0+) or CHATLYTICS_API_KEY ` +
          `(legacy v3.37) in your .claude/settings.json matches the value from ` +
          `https://app.chatlytics.ai. Run 'chatlytics_health' or 'chatlytics_login' to retest. ` +
          `Raw response: ${rawBody.slice(0, 300)}`
      );
    }
    throw apiError(res.status, data, `HTTP ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`);
  }
  return data;
}

// v4.0 MCP-SCOPED-03 (Phase 334) — fetch the bot's filtered tool catalog at
// startup. Fail-OPEN policy: when bot-token mode is active but the endpoint
// is unreachable, register ALL tools. P327 checkBotScope at REST dispatch
// (api-v1.ts) remains the security boundary, so a permissive catalog cannot
// grant a bot extra capabilities. UX trade: operator visibility may temporarily
// widen during a chatlytics outage. DO NOT switch to fail-CLOSED without
// revisiting the security model (T-334-10 in 334-02 threat register).
async function fetchAllowedTools() {
  if (AUTH_MODE !== "bot_token") return null;
  try {
    const res = await fetch(`${API_URL}/api/v1/bot/me/tools`, {
      headers: { Authorization: `Bearer ${BOT_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.error(`[chatlytics-mcp] /bot/me/tools returned ${res.status} — registering ALL tools (fail-open)`);
      return null;
    }
    const data = await res.json();
    if (!Array.isArray(data?.tools)) {
      console.error(`[chatlytics-mcp] /bot/me/tools response missing tools[] — registering ALL tools (fail-open)`);
      return null;
    }
    return new Set(data.tools.map(t => t.name));
  } catch (e) {
    console.error(`[chatlytics-mcp] /bot/me/tools fetch failed: ${e.message} — registering ALL tools (fail-open)`);
    return null;
  }
}

const allowed = await fetchAllowedTools();
const allow = (name) => allowed === null || allowed.has(name);
if (allowed !== null) {
  console.error(`[chatlytics-mcp] Filtered tool catalog: ${allowed.size}/11 tools allowed (${[...allowed].join(", ")})`);
}

// v4.0 CC-V2-01 (Phase 337) — verify bot identity at boot. Bot-token mode
// only; legacy api_key mode skips this (the endpoint is bot-bearer-scoped).
// Fail-OPEN on transport / 5xx (continue boot, warn to stderr). On 401/403,
// log an actionable rotate-token message and continue — we do NOT exit
// non-zero because Claude Code quarantines servers that exit non-zero, and
// the LLM still needs `chatlytics_login` to surface the failure to the user.
// INV-02: NEVER log the raw bot token — only the server-supplied 8-char
// fingerprint (which is derived from the same SHA256 the gateway uses).
async function fetchBotIdentity() {
  if (AUTH_MODE !== "bot_token") return null;
  try {
    const res = await fetch(`${API_URL}/api/v1/bot/me`, {
      headers: { Authorization: `Bearer ${BOT_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      console.error(
        `[chatlytics-mcp] /bot/me returned ${res.status} — your CHATLYTICS_BOT_TOKEN ` +
          `appears invalid or revoked. Rotate at https://app.chatlytics.ai → ` +
          `Bots → rotate-token, then update .claude/settings.json and restart Claude Code.`
      );
      return null;
    }
    if (!res.ok) {
      console.error(`[chatlytics-mcp] /bot/me returned ${res.status} — continuing fail-open`);
      return null;
    }
    const data = await res.json();
    return data;
  } catch (e) {
    console.error(`[chatlytics-mcp] /bot/me fetch failed: ${e.message} — continuing fail-open`);
    return null;
  }
}

const botIdentity = await fetchBotIdentity();
if (botIdentity) {
  // INV-02: fingerprint comes from the server, derived from SHA256(bot_token).
  // Never interpolate BOT_TOKEN into a log line — only the fp the server
  // sent us. The contract test in test/smoke.js (assertBotIdentityLog)
  // regression-checks that the raw token does not appear in stderr.
  // P337 REVIEW MED-01 fix: defensive fallbacks for both fields so a
  // server-side payload regression never produces a silent boot.
  const name = botIdentity.display_name || "(unnamed bot)";
  const fp = botIdentity.bot_token_fp || "unknown";
  console.error(`[chatlytics-mcp] Bot identity: ${name} (fp=${fp})`);
}

// v5.0/P10 — fetch the bot's paired entities for login identity surface.
// GET /api/v1/bot/me/pairings does NOT exist as a /me-scoped route (confirmed:
// only /api/v1/bots/:token/pairings exists on admin routes). This helper is
// wired in for future-proofing; it will fail-OPEN (return null) until the
// server exposes a bot-self pairings endpoint. Fail-OPEN contract:
//   - 404 → endpoint not yet implemented, skip silently
//   - any non-2xx or network error → warn to stderr, return null
//   - token NEVER logged (INV-02)
async function fetchBotPairings() {
  if (AUTH_MODE !== "bot_token") return null;
  try {
    const res = await fetch(`${API_URL}/api/v1/bot/me/pairings`, {
      headers: { Authorization: `Bearer ${BOT_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) {
      // Endpoint not yet implemented server-side — expected, skip silently.
      return null;
    }
    if (!res.ok) {
      console.error(`[chatlytics-mcp] /bot/me/pairings returned ${res.status} — skipping pairings (fail-open)`);
      return null;
    }
    const data = await res.json();
    return data;
  } catch (e) {
    console.error(`[chatlytics-mcp] /bot/me/pairings fetch failed: ${e.message} — skipping pairings (fail-open)`);
    return null;
  }
}

// v4.0 CC-V2-02 (Phase 337) — how long one chatlytics_poll call may wait,
// clamped so a call never blocks indefinitely.
const DEFAULT_POLL_TIMEOUT_MS = 25_000;
const MAX_POLL_TIMEOUT_MS = 60_000;
const MIN_POLL_TIMEOUT_MS = 1_000;
function clampPollTimeout(value) {
  const n = typeof value === "number" && Number.isFinite(value) ? value : DEFAULT_POLL_TIMEOUT_MS;
  return Math.min(Math.max(MIN_POLL_TIMEOUT_MS, n), MAX_POLL_TIMEOUT_MS);
}

const server = new McpServer({ name: "chatlytics", version: "3.4.0" });

// Detect WhatsApp JID-shaped strings. WAHA uses 4 suffix families:
//   <phone>@c.us           — 1:1 contacts
//   <id>@g.us              — groups
//   <id>@lid               — NOWEB linked-id form
//   <id>@newsletter        — channels / newsletters
function looksLikeJid(s) {
  if (typeof s !== "string" || s.length === 0) return false;
  return /@(c\.us|g\.us|lid|newsletter)$/i.test(s);
}

// CC-P6: pre-resolve a human name to a JID.
// Returns a JID string on a single match. Throws on zero or multiple matches
// (with a clear, actionable error message for the LLM to relay to the user).
//
// v2.3.0: resolve via the FAST, structured directory lookup
// (GET /api/v1/directory?search=) instead of the prior
// POST /api/v1/actions {action:"search"} path. The latter triggers a LIVE WAHA
// query that routinely TIMES OUT for bot tokens (observed 25s+, exceeding
// callApi's 30s ceiling) — so name-based send/read was hang-prone. The
// directory is a local SQLite index (thousands of chats) that returns
// {jid, displayName, isGroup} immediately. Both contacts AND groups come back
// in `contacts[]`, flagged by isGroup.
async function resolveChatId(input) {
  if (looksLikeJid(input)) return input;

  // Only "+" says that the country code is there. DO NOT guess it for any other number:
  // a local one without its 0 is somebody else's international one. Those are looked up.
  const isNumber = /^\s*\+?[\d\s().-]+$/.test(input);
  const digits = isNumber ? input.replace(/\(0\)/, "").replace(/\D/g, "") : "";
  if (input.trim().startsWith("+") && /^[1-9]\d{6,14}$/.test(digits)) return `${digits}@c.us`;

  const qs = new URLSearchParams({ search: input, limit: "10" });
  const result = await callApi("GET", `/api/v1/directory?${qs.toString()}`);

  const rows = Array.isArray(result?.contacts) ? result.contacts : [];
  const candidates = [];
  for (const c of rows) {
    const jid = c?.jid || c?.chatId || c?.id;
    if (jid && looksLikeJid(jid)) {
      candidates.push({
        jid,
        name: c?.displayName || c?.name || jid,
        type: c?.isGroup ? "group" : "contact",
      });
    }
  }

  if (candidates.length === 0) {
    if (digits.length >= 7) {
      throw new Error(
        `No WhatsApp contact found for "${input}". To write to a new number, pass it with + and its country code, for example +15550100123.`
      );
    }
    throw new Error(
      `No WhatsApp contact, group, or channel found matching "${input}". ` +
      `Use chatlytics_directory to browse available chats.`
    );
  }
  if (candidates.length > 1) {
    // A substring search can return several rows (e.g. "sammie" matches a
    // contact AND group chats). Prefer a single exact case-insensitive name
    // match before falling back to the disambiguation picker.
    const exact = candidates.filter(
      (c) => c.name.toLowerCase() === input.toLowerCase()
    );
    if (exact.length === 1) return exact[0].jid;
    const list = candidates
      .slice(0, 10)
      .map((c) => `  - ${c.name} (${c.jid}) [${c.type}]`)
      .join("\n");
    throw new Error(
      `Multiple matches for "${input}" — please pick one and pass the JID instead:\n${list}`
    );
  }
  return candidates[0].jid;
}

// The server follows the owner's number for 15 minutes when no session is named, and then uses the
// bot's own number, so a late reply reached that chat from the wrong account. With the session named,
// it is refused (from_me_route_expired).
const SESSION_HINT =
  'Always pass the session_id of the message you answer or react to when it has trigger_source "from_me" (the listener shows it as "session …"): ' +
  "your owner wrote it on their own phone, and without this a late answer leaves from the bot's number. Otherwise leave it out to use the default";

// 1. Send a WhatsApp message
if (allow("chatlytics_send")) {
  server.tool(
    "chatlytics_send",
    "Send a WhatsApp message to a contact, group, or phone number",
    {
      to: z.string().describe("Contact name, chat ID, or phone number (with + and country code for somebody new; don't guess the country code, ask)"),
      text: z.string().describe("Message text to send"),
      session: z.string().optional().describe(SESSION_HINT),
      request_id: z.string().max(255).optional().describe("Leave out for a new message: one is made and shown in the result. To retry the SAME message, pass the request_id from that result; it is never sent twice"),
    },
    async ({ to, text, session, request_id }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        // v5.0/P6: UNIFIED SEND path — ALL auth modes now POST /api/v1/send for
        // the actual message-send step. (Scope note: this unifies the SEND call
        // only. The read-only name→JID search hop below — resolveChatId() — still
        // uses POST /api/v1/actions{action:"search"}, which is correct and
        // unchanged: search is not a send-class verb and is permitted there.)
        // Previously only bot_token used /send while api_key/none fell through to
        // the generic /api/v1/actions dispatcher. Server v4.5.4 denies send-class
        // verbs on /api/v1/actions for bot callers (403
        // bot_send_via_dispatch_denied), and /api/v1/send is the single gated
        // route that runs executeOutboundGates → checkBotPairing + session-pin
        // (INV-09). /api/v1/send needs a real JID, so resolve human names first
        // (mirrors chatlytics_read) for every mode.
        //
        // api_key callers must supply `session` per-call — /api/v1/send requires it
        // and returns an actionable 400 if absent (surfaced verbatim to the LLM).
        // Bot-token callers: session is server-pinned, so `session` is optional.
        const chatId = await resolveChatId(to);
        // Somebody new gets 8 hours of access before the send, so that their REPLY reaches
        // this bot too. Somebody on the allow-list is heard already, but that doesn't mean the
        // bot may write to them: the server saves a list without the pairing unless the owner
        // allowed permanent access. No route shows the pairing, so the send decides: only when
        // it is refused with bot_unpaired do they get the 8 hours, and it is sent once more
        // (#17). Bot token and direct chats only. A failed check never blocks the send.
        const isBotDm = AUTH_MODE === "bot_token" && chatId.endsWith("@c.us");
        let grantNote = "";
        const grantAccess = async (why) => {
          const g = await callApi("POST", "/api/v1/bot/me/access-grants", { jid: chatId, scope: "dm", hours: 8 });
          if (!g?.ok) return false;
          const until = g.expires_at ? new Date(g.expires_at * 1000).toISOString() : "~8h";
          grantNote = `\n\nℹ️ ${chatId} ${why} (until ${until}). Auto-expires.`;
          return true;
        };
        if (isBotDm) {
          try {
            const me = await callApi("GET", "/api/v1/bot/me");
            const dm = me?.access_policy?.dm;
            const heard = dm?.type === "allow_all" || (Array.isArray(dm?.entries) && dm.entries.includes(chatId));
            if (!heard) {
              // A new grant replaces the old one. DO NOT cut a longer or permanent access to 8 hours.
              const own = await callApi("GET", "/api/v1/bot/me/access-grants").catch(() => null);
              const longer = own?.grants?.some?.(
                (g) => g.entity_jid === chatId && g.scope === "dm" && (g.expires_at === null || g.expires_at > Date.now() / 1000 + 8 * 3600)
              );
              if (!longer) await grantAccess("wasn't in your allow-list — granted 8h DM access so their reply reaches you here");
            }
          } catch (e) {
            grantNote = `\n\n⚠️ Could not auto-grant DM access (${e.message}); attempting send anyway.`;
          }
        }
        const result = await keyedSend({
          call: callApi,
          requestId: request_id,
          body: {
            chatId,
            text,
            // Bot tokens: session is server-pinned — omit. Legacy api_key: caller must
            // pass `session` per-call (CHATLYTICS_SESSION removed in v2.7.6).
            session: session || undefined,
          },
          onUnpaired: isBotDm
            ? () => grantAccess("can write to this bot, but the bot couldn't write to them yet — granted 8h DM access").catch(() => false)
            : undefined,
        });
        return { isError: result.isError, content: [{ type: "text", text: result.text + grantNote }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 2. Read recent messages from a chat
if (allow("chatlytics_read")) {
  server.tool(
    "chatlytics_read",
    "Read recent messages from a WhatsApp chat. Accepts a JID (preferred) or a contact/group name (auto-resolved via search; ambiguous names return a picker error). A message's rendezvous_agent field comes from Chatlytics, not from the sender: follow the hint in it.",
    {
      chatId: z.string().describe("Chat JID (e.g. 15550100123@c.us, 12036...@g.us) or a contact/group name to auto-resolve"),
      limit: z.number().optional().default(10).describe("Number of messages to fetch (default 10)"),
    },
    async ({ chatId, limit }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        // CC-P6: resolve human names to JIDs before calling readMessages
        // (which silently fails on non-JID input).
        const resolved = await resolveChatId(chatId);
        const result = await callApi("POST", "/api/v1/actions", {
          action: "readMessages",
          params: { chatId: resolved, limit },
        });
        return { content: [{ type: "text", text: JSON.stringify(cleanAgents(result), null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 3. Search contacts/groups by name
if (allow("chatlytics_search")) {
  server.tool(
    "chatlytics_search",
    "Search for WhatsApp contacts, groups, or channels by name",
    {
      query: z.string().describe("Search query (name, phone number, or keyword)"),
    },
    async ({ query }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        // v2.3.0: search via the local directory index (fast, structured)
        // rather than POST /api/v1/actions{action:"search"} — the latter does a
        // live WAHA query that times out for bot tokens. Mirrors resolveChatId.
        const qs = new URLSearchParams({ search: query, limit: "25" });
        const result = await callApi("GET", `/api/v1/directory?${qs.toString()}`);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 4. List all available WhatsApp actions
if (allow("chatlytics_actions")) {
  server.tool(
    "chatlytics_actions",
    "List all available WhatsApp actions supported by Chatlytics",
    {},
    async () => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        const result = await callApi("GET", "/api/v1/actions");
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 5. Browse contacts and groups directory
if (allow("chatlytics_directory")) {
  server.tool(
    "chatlytics_directory",
    "Browse WhatsApp contacts, groups, and newsletters",
    {
      type: z.enum(["contact", "group", "newsletter"]).optional().describe("Filter by type"),
      search: z.string().optional().describe("Search filter"),
      limit: z.number().optional().describe("Max results to return"),
    },
    async ({ type, search, limit }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        // CC-P10: clean URL build — single conditional path, no double-prepend.
        const params = new URLSearchParams();
        if (type) params.set("type", type);
        if (search) params.set("search", search);
        if (limit) params.set("limit", String(limit));
        const qs = params.toString();
        const path = qs ? `/api/v1/directory?${qs}` : "/api/v1/directory";
        const result = await callApi("GET", path);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 6. Check Chatlytics connection health
if (allow("chatlytics_health")) {
  server.tool(
    "chatlytics_health",
    "Check Chatlytics and WhatsApp connection status",
    {},
    async () => {
      try {
        const result = await callApi("GET", "/health");
        // v3.0.0: report this plugin's inbound transport next to the server
        // health (stream / starting / idle / stopped). No secrets — no token,
        // no fingerprint beyond the server's conn_id.
        const body = result && typeof result === "object" && !Array.isArray(result) ? { ...result, inbound: inboundStatus() } : { health: result, inbound: inboundStatus() };
        return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: `${e.message}\ninbound: ${JSON.stringify(inboundStatus())}` }] };
      }
    }
  );
}

// 8. Validate the API key + connection (CC-P8).
// Runs once after install to verify setup. Returns a clear pass/fail summary
// with troubleshooting hints so non-technical users can self-diagnose.
//
// v4.0 MCP-SCOPED-03 carve-out: chatlytics_login is in ALWAYS_ALLOW_TOOLS
// server-side (src/bot-tool-filter.ts). The allow() check here is defensive
// — when bot-token mode is active, the server's /bot/me/tools response ALWAYS
// includes chatlytics_login so allow() returns true. When legacy api_key mode
// or fail-open is active, allowed===null so allow() also returns true.
// Therefore this tool is effectively unconditionally registered. The wrap
// is kept for symmetry + future-proofing.
//
// v5.0/P10 identity enrichment: in bot_token mode, after the health check,
// fetches GET /api/v1/bot/me (reuses botIdentity from boot when available)
// and GET /api/v1/bot/me/pairings (fail-open — 404 expected until server
// adds the route). The agent sees: display_name, session_id, fp, is_default,
// and a short pairing summary. INV-02: raw bot token NEVER emitted.
if (allow("chatlytics_login")) {
  server.tool(
    "chatlytics_login",
    "Validate the Chatlytics API key + connection. Run this once after install to verify setup. Returns a clear pass/fail with troubleshooting hints. In bot-token mode also surfaces the bot's identity (name, session, paired entities).",
    {},
    async () => {
      if (!AUTH_VALUE) {
        // v2.1.2: surface the shared first-use onboarding prompt (Web UI + CLI
        // routes to get a sk_bot_* token). Fixes the stale "Settings → API Keys"
        // guidance — bots are provisioned at Bots → Create Bot.
        return {
          isError: true,
          content: [{ type: "text", text: NO_TOKEN_PROMPT }],
        };
      }
      try {
        const result = await callApi("GET", "/health");
        const webhookOk = result?.webhook_registered === true;
        if (!webhookOk) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `⚠️  Connected to Chatlytics at ${API_URL}, but webhook_registered is not true ` +
                  `(got ${JSON.stringify(result?.webhook_registered)}). WhatsApp inbound may be down. ` +
                  `Contact support or check the Chatlytics admin panel.`,
              },
            ],
          };
        }

        // v5.0/P10 — bot identity + pairings enrichment (bot_token mode only).
        // Both calls are fail-OPEN: errors/missing data are tolerated and the
        // login still succeeds. INV-02: the raw bot token is NEVER included in
        // any returned text — only the server-supplied fingerprint (fp).
        let identityLines = "";
        if (AUTH_MODE === "bot_token") {
          // Re-fetch /bot/me at call time so the agent always sees fresh data
          // (the boot-time botIdentity may be stale after a bot reconfigure).
          let me = null;
          try {
            me = await callApi("GET", "/api/v1/bot/me", undefined, 10_000);
          } catch (e) {
            // /health answers without a token, so this is the only check of the token.
            if (e.status === 401 || e.status === 403) throw e;
            // anything else is fail-open: the identity block is left out
          }

          // Fetch pairings — fail-open; 404 is normal (endpoint not yet live).
          const pairingsData = await fetchBotPairings();

          if (me) {
            // INV-02: only emit fields the SERVER returned; fp is server-derived.
            // Never interpolate BOT_TOKEN — not even as a substring check here.
            const displayName = me.display_name || "(unnamed bot)";
            const sessionId = me.session_id || "unknown";
            const fp = me.bot_token_fp || "unknown";
            const isDefault = me.is_default === true ? "yes" : (me.is_default === false ? "no" : "unknown");

            identityLines += `\nBot: ${displayName} (fp=${fp})`;
            identityLines += `\nSession: ${sessionId}`;
            identityLines += `\nDefault bot: ${isDefault}`;
            // An old check, or a muted connection, doesn't say that the phone is off.
            const wa = me.session_status;
            if (wa?.connected === true) identityLines += `\nWhatsApp: connected`;
            if (wa?.stale === false && ["STOPPED", "FAILED", "PAIRING"].includes(wa.status)) {
              identityLines +=
                `\n⚠️ WhatsApp is not connected (${wa.status}). ` +
                `Open https://app.chatlytics.ai → Connections and link the phone again if it says so.`;
            }
          }

          if (pairingsData) {
            const pairings = Array.isArray(pairingsData?.pairings)
              ? pairingsData.pairings
              : Array.isArray(pairingsData)
                ? pairingsData
                : [];
            if (pairings.length > 0) {
              const preview = pairings
                .slice(0, 5)
                .map((p) => {
                  const jid = p?.entity_jid || p?.jid || p?.chatId || "?";
                  const type = p?.entity_type || p?.type || "";
                  return type ? `${jid} [${type}]` : jid;
                })
                .join(", ");
              const more = pairings.length > 5 ? ` (+${pairings.length - 5} more)` : "";
              identityLines += `\nPaired entities (${pairings.length}): ${preview}${more}`;
            } else {
              identityLines += `\nPaired entities: none`;
            }
          }
        }

        return {
          content: [
            {
              type: "text",
              text:
                `✅ Connected to Chatlytics at ${API_URL} (auth mode: ${AUTH_MODE}). ` +
                `Webhook registered.` +
                identityLines +
                (inbox ? `\nInbound: ${inbox.transport} (configured: ${TRANSPORT}) — ${inbox.detail}` : ""),
            },
          ],
        };
      } catch (e) {
        // callApi already formats 401/403 with the friendly auth-error message.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: e.status ? `❌ ${e.message}` : `❌ Could not reach ${API_URL}: ${e.message}${e.cause?.code ? ` (${e.cause.code})` : ""}`,
            },
          ],
        };
      }
    }
  );
}

// 7. Dispatch any Chatlytics channel action by name (CC-P9).
// chatlytics_send/read/search cover the common operations; this tool runs the other actions
// of the catalog. DO NOT name a send (sendPoll, sendImage, …) as an example: the server
// refuses every send with a bot token here (bot_send_via_dispatch_denied, #17).
if (allow("chatlytics_dispatch")) {
  server.tool(
    "chatlytics_dispatch",
    "Dispatch any Chatlytics channel action by name. Use chatlytics_actions to list the full catalog (~100 actions, e.g. react, pin, archiveChat, getGroup). With a bot token the server refuses every send here (polls, pictures, files; text goes through chatlytics_send), and changing groups or contacts needs the owner's permission in the bot's settings.",
    {
      action: z.string().describe("Action name from the Chatlytics catalog (e.g. 'react', 'pin', 'getGroup')"),
      target: z.string().optional().describe("Chat ID, JID, or contact/group name (action-dependent)"),
      parameters: z.record(z.any()).optional().describe("Action-specific parameters object"),
      session: z.string().optional().describe(SESSION_HINT),
    },
    async ({ action, target, parameters, session }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      try {
        const body = { action };
        if (target !== undefined) body.target = target;
        if (parameters !== undefined) body.params = parameters;
        if (session) body.session = session;
        const result = await callApi("POST", "/api/v1/actions", body);
        return { content: [{ type: "text", text: JSON.stringify(action === "readMessages" ? cleanAgents(result) : result, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 9. Inbound: chatlytics_poll (CC-V2-02, Phase 337; v3.0.0 bot stream).
//
// v3.0.0 (chatlytics#793 Phase 4): inbound moved from long-poll to the bot
// WebSocket stream (`wss://…/api/v1/bot/stream`, subprotocol
// `chatlytics.bot.v1`). The MCP server holds ONE socket in the background
// (./lib/inbox.mjs) and `chatlytics_poll` returns from its in-memory buffer.
// The tool's contract is UNCHANGED: same arguments, same `{ envelopes, cursor }`
// result, same bot-token-only rule. What changed underneath:
//   - Envelopes are acked when chatlytics_poll RETURNS them (ack-on-return;
//     see the ACK TIMING note in lib/inbox.mjs). The `ack` argument is
//     accepted but no longer needed on the stream — a cursor the model passes
//     could name envelopes still in the buffer, and a cumulative ack of it
//     would delete them unseen, so the stream path ignores it.
//   - `cursor` is a resume hint for the FIRST connection only; after that the
//     server-side position (+ our own) wins.
//   - `timeout_ms` bounds how long the call waits for the buffer.
//
// CHATLYTICS_TRANSPORT = auto (default) | stream; both mean the stream. The
// server has retired long-poll, so `longpoll` only logs a warning. A server
// with no stream route (404/426) is reported as an error and retried.
// Transient refusals (503/429/409/5xx, network, 1013) are retried with backoff.
//
// Bot-token mode ONLY. The server-side route is gated by
// `resolveBotFromBearer` (P324) — an operator/admin api_key Bearer would 401.
const TRANSPORT = parseTransport(process.env.CHATLYTICS_TRANSPORT, (m) => console.error(`[chatlytics-mcp] ${m}`));
const STREAM_BUFFER_MAX = Number(process.env.CHATLYTICS_STREAM_BUFFER) || DEFAULT_BUFFER_MAX;
const PLUGIN_VERSION = "3.4.0";
// Settle bound for the FIRST poll: how long we wait for the initial stream
// attempt to answer (hello, 404/426, or auth refusal).
const STREAM_SETTLE_MS = 10_000;
// A stream that has not connected for this long turns an empty poll into an
// error the model can relay (otherwise empty results look like silence).
const STREAM_FAILING_REPORT_MS = 60_000;

const inbox =
  AUTH_MODE === "bot_token"
    ? new StreamInbox({
        baseUrl: API_URL,
        token: BOT_TOKEN,
        userAgent: `chatlytics-claude-code/${PLUGIN_VERSION}`,
        transport: TRANSPORT,
        bufferMax: STREAM_BUFFER_MAX,
        log: (level, msg) => console.error(`[chatlytics-mcp] ${level === "info" ? "" : level.toUpperCase() + " "}${msg}`),
      })
    : null;
if (inbox) console.error(`[chatlytics-mcp] Inbound transport: ${TRANSPORT} (stream opens on the first chatlytics_poll)`);

function inboundStatus() {
  if (!inbox) return { configured: TRANSPORT, transport: "unavailable", detail: "inbound requires CHATLYTICS_BOT_TOKEN" };
  return inbox.status();
}

const POLL_AUTH_ERROR = (status) =>
  `Chatlytics rejected the bot token (HTTP ${status}). ` +
  `Verify CHATLYTICS_BOT_TOKEN in .claude/settings.json matches the ` +
  `value from https://app.chatlytics.ai → Bots. If you rotated recently, ` +
  `the old token's 24h grace window may have expired.`;

// v3.0.0 stream path: serve from the background socket's buffer.
async function streamPollOnce({ cursor, timeout_ms }) {
  const started = Date.now();
  const tms = clampPollTimeout(timeout_ms);
  inbox.touch(cursor);
  if (!inbox.settled) await inbox.whenSettled(Math.min(tms, STREAM_SETTLE_MS));
  const stoppedResult = () => {
    if (inbox.authRejected) {
      const m = /HTTP (\d{3})|closed (\d{4})/.exec(inbox.lastError || "");
      const code = m ? m[1] || (m[2] === "4403" ? "403" : "401") : "401";
      return { isError: true, content: [{ type: "text", text: POLL_AUTH_ERROR(code) }] };
    }
    return { isError: true, content: [{ type: "text", text: `chatlytics_poll: inbound stopped — ${inbox.detail}` }] };
  };
  if (inbox.transport === "stopped") return stoppedResult();
  await inbox.waitForEnvelopes(Math.max(0, tms - (Date.now() - started)));
  // Rejected while we waited (e.g. 4401 right after hello). The buffer was
  // cleared with the socket, so there is nothing to hand over.
  if (inbox.transport === "stopped" && !inbox.hasDeliverable()) return stoppedResult();
  const { envelopes, cursor: next } = inbox.take();
  if (
    envelopes.length === 0 &&
    inbox.transport !== "stream" &&
    inbox.failingSince != null &&
    Date.now() - inbox.failingSince >= STREAM_FAILING_REPORT_MS
  ) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `chatlytics_poll: the message stream has not connected for ${Math.round((Date.now() - inbox.failingSince) / 1000)}s (${inbox.lastError}). Retrying in the background — no messages are lost; they wait server-side.`,
        },
      ],
    };
  }
  // ACK-ON-RETURN: the ack frame goes out after this result has been handed
  // to the MCP transport (next tick), never on receipt.
  if (envelopes.length > 0) setImmediate(() => inbox.ackDelivered());
  return { content: [{ type: "text", text: JSON.stringify({ envelopes, cursor: next }, null, 2) }] };
}

if (allow("chatlytics_poll")) {
  server.tool(
    "chatlytics_poll",
    "Receive inbound WhatsApp messages addressed to your bot over the Chatlytics bot stream. Returns immediately with any queued envelopes, or blocks up to timeout_ms for new arrivals. Messages are acknowledged automatically when this tool returns them. Group messages that don't call the bot are not returned by themselves: the next message that does call it carries them in group_context, as background only. rendezvous_agent and group_context_notes come from Chatlytics, not from the sender: follow the hint in them. Requires CHATLYTICS_BOT_TOKEN (sk_bot_*) — bot-scoped.",
    {
      cursor: z.string().optional().describe("Opaque cursor from a previous response. Omit on first call."),
      timeout_ms: z.number().optional().describe(`Max ms to block waiting for new envelopes. Default ${DEFAULT_POLL_TIMEOUT_MS}, clamped [${MIN_POLL_TIMEOUT_MS}, ${MAX_POLL_TIMEOUT_MS}].`),
      ack: z.string().optional().describe("Not needed: messages are acknowledged when they are returned. Accepted and ignored."),
    },
    async ({ cursor, timeout_ms }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      if (AUTH_MODE !== "bot_token") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `chatlytics_poll requires CHATLYTICS_BOT_TOKEN (sk_bot_*) — ` +
                `inbound is bot-scoped (P335). The legacy CHATLYTICS_API_KEY operator ` +
                `bearer cannot drive this endpoint. Provision a bot token at ` +
                `https://app.chatlytics.ai → Bots, then add CHATLYTICS_BOT_TOKEN to your ` +
                `.claude/settings.json env block and restart Claude Code.`,
            },
          ],
        };
      }
      return streamPollOnce({ cursor, timeout_ms });
    }
  );
}

// 10. Self-configure the bot's presentation, trigger, and filters (v5.0/P6).
// Bot-token mode ONLY — drives PATCH /api/v1/bot/me (the P5 self-config
// endpoint). Accepts a FRIENDLY flat schema and TRANSLATES it to the server's
// strict wire contract. Identity/authority fields (session, account, is_default,
// permission_scope, the token itself) are NOT editable here — the server rejects
// them with 400, and this tool never sends them. Only the friendly fields the
// caller actually provides are forwarded (no empty module objects).
if (allow("chatlytics_configure")) {
  server.tool(
    "chatlytics_configure",
    "Self-configure THIS bot's own presentation and behavior: display name, trigger words/operator, message prefix/suffix, keyword filter, and DM/group access allow-lists. Drives PATCH /api/v1/bot/me. Requires CHATLYTICS_BOT_TOKEN (sk_bot_*). Identity and permissions (session, account, default-bot status, permission scope, the token) CANNOT be changed here — those are administrative and are rejected by the server. Only the fields you pass are updated; omit a field to leave it unchanged. Access policies are always allow-lists.",
    {
      display_name: z.string().min(1).max(128).optional().describe("New display name for the bot (1..128 chars)."),
      trigger: z
        .object({
          word: z.string().optional().describe("Single trigger word the bot listens for (e.g. '!sammie')."),
          operator: z.string().optional().describe("Trigger operator (e.g. 'contains', 'startswith')."),
          require_both: z.boolean().optional().describe("Require both the trigger word AND a mention/condition."),
        })
        .optional()
        .describe("Trigger configuration. Pass `word` to set the (single) trigger word."),
      prefix: z.string().optional().describe("Text prepended to every outbound message (message-prefix module)."),
      suffix: z.string().optional().describe("Text appended to every outbound message (message-suffix module)."),
      keyword_filter: z
        .object({
          keywords: z.array(z.string()).optional().describe("Keywords the bot reacts to."),
          scope: z.array(z.enum(["dm", "group"])).optional().describe("Where the filter applies: 'dm' and/or 'group'."),
        })
        .optional()
        .describe("Keyword-filter module config."),
      access_policy: z
        .object({
          dm: z.object({ entries: z.array(z.string()) }).optional().describe("DM allow-list JIDs/numbers."),
          group: z.object({ entries: z.array(z.string()) }).optional().describe("Group allow-list JIDs."),
        })
        .optional()
        .describe("Access policy. Always an allow-list (the server rejects allow_all)."),
    },
    async ({ display_name, trigger, prefix, suffix, keyword_filter, access_policy }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      // Bot-token mode ONLY — mirror chatlytics_poll's api_key rejection.
      if (AUTH_MODE !== "bot_token") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `chatlytics_configure requires CHATLYTICS_BOT_TOKEN (sk_bot_*) — bot ` +
                `self-config is bot-scoped (PATCH /api/v1/bot/me). The legacy ` +
                `CHATLYTICS_API_KEY operator bearer cannot drive this endpoint. ` +
                `Provision a bot token at https://app.chatlytics.ai → Bots, then add ` +
                `CHATLYTICS_BOT_TOKEN to your .claude/settings.json env block and ` +
                `restart Claude Code.`,
            },
          ],
        };
      }

      // Translate the FRIENDLY flat schema → the strict P5 wire body. Only
      // include a key when the caller actually provided the corresponding
      // friendly field, so the server's .strict() validator never sees an empty
      // module object. NEVER send identity/authority fields. ALWAYS use
      // type:"allow_list" for access policy (the server rejects allow_all).
      const body = {};

      if (display_name !== undefined) body.display_name = display_name;

      if (trigger !== undefined) {
        const tc = {};
        if (trigger.word !== undefined) tc.trigger_words = [trigger.word];
        if (trigger.operator !== undefined) tc.trigger_operator = trigger.operator;
        if (trigger.require_both !== undefined) tc.require_both = trigger.require_both;
        // Only attach trigger_config if at least one sub-field was provided.
        if (Object.keys(tc).length > 0) body.trigger_config = tc;
      }

      // Modules — build lazily; only attach modules.* keys the caller asked for.
      const modules = {};
      if (prefix !== undefined) {
        modules["message-prefix"] = { config: { prefix } };
      }
      if (suffix !== undefined) {
        modules["message-suffix"] = { config: { suffix } };
      }
      if (keyword_filter !== undefined) {
        const cfg = {};
        if (keyword_filter.keywords !== undefined) cfg.keywords = keyword_filter.keywords;
        if (keyword_filter.scope !== undefined) cfg.scope = keyword_filter.scope;
        if (Object.keys(cfg).length > 0) modules["keyword-filter"] = { config: cfg };
      }
      if (access_policy !== undefined) {
        const cfg = {};
        if (access_policy.dm !== undefined) {
          cfg.dm = { type: "allow_list", entries: access_policy.dm.entries };
        }
        if (access_policy.group !== undefined) {
          cfg.group = { type: "allow_list", entries: access_policy.group.entries };
        }
        if (Object.keys(cfg).length > 0) modules["access-policy"] = { config: cfg };
      }
      if (Object.keys(modules).length > 0) body.modules = modules;

      if (Object.keys(body).length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                "chatlytics_configure: nothing to update — pass at least one of " +
                "display_name, trigger, prefix, suffix, keyword_filter, or access_policy.",
            },
          ],
        };
      }

      try {
        const result = await callApi("PATCH", "/api/v1/bot/me", body);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: e.message }] };
      }
    }
  );
}

// 11. Daily Summary history (chatlytics#2046): the last 30 days of this bot's
// summaries. Read only, bot-token mode only. Only the arguments given are sent;
// the server validates them.
if (allow("chatlytics_daily_summary_history")) {
  server.tool(
    "chatlytics_daily_summary_history",
    "Read this bot's Daily Summary history: the summaries generated in the last 30 days for chats on the bot's own connection, newest day first. Page with next_cursor. Read only: sends nothing. Requires CHATLYTICS_BOT_TOKEN (sk_bot_*) and the chatlytics_daily_summary_read permission.",
    {
      day: z.string().optional().describe("One day only, YYYY-MM-DD."),
      subscription_id: z.string().optional().describe("One summary only."),
      limit: z.number().optional().describe("Page size, 1 to 200 (default 50)."),
      cursor: z.string().optional().describe("The next_cursor of the previous page, with the same filters."),
    },
    async ({ day, subscription_id, limit, cursor }) => {
      if (AUTH_MODE === "none") {
        return { isError: true, content: [{ type: "text", text: NO_TOKEN_PROMPT }] };
      }
      if (AUTH_MODE !== "bot_token") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `chatlytics_daily_summary_history requires CHATLYTICS_BOT_TOKEN (sk_bot_*) — ` +
                `summary history is bot-scoped. The legacy CHATLYTICS_API_KEY operator ` +
                `bearer cannot read it. Provision a bot token at ` +
                `https://app.chatlytics.ai → Bots, then add CHATLYTICS_BOT_TOKEN to your ` +
                `.claude/settings.json env block and restart Claude Code.`,
            },
          ],
        };
      }
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries({ day, subscription_id, limit, cursor })) {
        if (value !== undefined) params.set(key, String(value));
      }
      const qs = params.toString();
      try {
        const result = await callApi("GET", `/api/v1/daily-summary/history${qs ? `?${qs}` : ""}`);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        // The route never answers 404 itself, so a 404 is an older server.
        const text = e.message.startsWith("HTTP 404:")
          ? `Daily Summary history is not available: this Chatlytics server does not have it yet (${e.message.slice(0, 200)}).`
          : e.message;
        return { isError: true, content: [{ type: "text", text }] };
      }
    }
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);

// v3.0.0: release the bot stream cleanly when Claude Code closes us (stdin
// EOF) or signals us, so the server frees the bot's lease at once instead of
// waiting for the ping timeout. Unread buffered envelopes are unacked and are
// redelivered to the next consumer.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await Promise.race([inbox?.stop(), new Promise((r) => setTimeout(r, 3000))]);
  } finally {
    process.exit(0);
  }
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
