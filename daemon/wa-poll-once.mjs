/**
 * wa-poll-once.mjs — WhatsApp inbox listener: bot stream + resolve + format.
 *
 * v3.0.0 (chatlytics#793 Phase 4): receives over the chatlytics bot WebSocket
 * stream (`/api/v1/bot/stream`, subprotocol `chatlytics.bot.v1`). Holds the
 * socket until envelopes arrive, resolves each sender's
 * display name (LID -> phone -> directory), formats each envelope into a clean
 * line, and prints ONE json object {lines, cursor, count} to stdout then exits
 * — but ONLY when there are lines to deliver (or after ~18 min idle, or on a
 * surfaced error). Idle time is a held socket (server pings every 30 s), so
 * the CC session stays dormant until a real message arrives.
 *
 * ACK TIMING (at-least-once, never drop): the stream ack for a batch is sent
 * only AFTER its JSON line has been written to stdout — the hand-off to the
 * CC session. The printed cursor is also persisted (poll-cursor.json) and sent
 * as `ready.cursor` on the next launch, so an ack lost to a crash is still
 * honoured (the server resumes from max(server, client)). Ids of printed
 * envelopes are persisted too (last 2000 / 24 h) so a redelivery after a crash
 * is acked without being shown twice.
 *
 * GROUP MESSAGES THAT DON'T CALL THE BOT (`dispatch.reply_expected: false`) never
 * end this script: they are kept in group-context.json, acked, and printed as
 * `context` together with the next message in that chat that does call the bot.
 *
 * `notes` holds what Chatlytics itself says about a line (`rendezvous_agent`),
 * apart from what the sender wrote.
 *
 * CHATLYTICS_TRANSPORT = auto (default) | stream — both mean the stream. The
 * server has retired long-poll; `longpoll` only prints a warning on stderr.
 * Transient failures back off and retry the stream. When nothing can be received for
 * longer (no connection for REPORT_AFTER_MS, no stream route, another program took the
 * bot's messages), it prints one error result with `retrying: true`; the next launch
 * says nothing more about the same trouble and only retries, so a relaunch loop cannot spin.
 *
 * Run as a BACKGROUND task: when it exits with lines, the CC session is
 * re-invoked, prints `lines` verbatim (already clean — no raw envelope, no
 * wrapper), and relaunches. The singleton lock is heartbeated while running; when
 * it goes away or to another session, this run is over ({stopped}) and must not be
 * relaunched. What was delivered is also kept in state.json (see lib/recent.mjs).
 *
 * Shipped as daemon/wa-poll-once.bundle.mjs (esbuild, `ws` inlined) so it runs
 * with no node_modules next to it. Build: `npm --prefix servers run build`.
 *
 * Usage: node wa-poll-once.bundle.mjs "<cursor>" "<ownerSessionId>"   (both optional)
 */

import fs from 'fs';
import path from 'path';
import {
  CLOSE_SUPERSEDED,
  DedupeCache,
  HEALTHY_RESET_MS,
  STREAM_FORCED_RETRY_MS,
  parseTransport,
  reconnectDelay,
  runStreamOnce,
} from '../servers/lib/stream.mjs';
import { formatEnvelope as formatEnvelopeLine, localPart, mediaLabel } from '../servers/lib/format-envelope.mjs';
import { apiUrl, envValue } from '../servers/lib/env.mjs';
import { explainNoAnswer, explainStatus } from '../servers/lib/explain.mjs';
import { STATE_DIR as DIR, isFresh, readLock, writeLock } from '../servers/lib/listener-lock.mjs';
import { noteRecent } from '../servers/lib/recent.mjs';
import { GroupContext, isContext } from '../servers/lib/group-context.mjs';
import { agentNote } from '../servers/lib/rendezvous.mjs';

const TOKEN = envValue('CHATLYTICS_BOT_TOKEN');
const API = apiUrl();
const CURSOR_FILE = path.join(DIR, 'poll-cursor.json');
const RECENT_FILE = path.join(DIR, 'state.json');
const CONTEXT_FILE = path.join(DIR, 'group-context.json');
// Present while nothing can be received: what the user was told already (see main()).
const TROUBLE_FILE = path.join(DIR, 'trouble.json');
const TROUBLE_REMEMBER_MS = 30 * 60 * 1000;
// A short gap in the connection is not worth a word. The variable is for the tests.
const REPORT_AFTER_MS = Number(process.env.CHATLYTICS_TEST_REPORT_AFTER_MS) || 2 * 60 * 1000;
const owner = (process.argv[3] || '').trim();

// Resolve cursor: explicit arg wins, else the persisted cursor file, else empty.
let cursor = (process.argv[2] || '').trim();
if (!cursor) {
  try { cursor = JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8')).cursor || ''; } catch { cursor = ''; }
}

// Heartbeat the singleton lock so other sessions' SessionStart guard sees an
// active listener and won't start a second consumer. The session that owns the lock
// is the one to deliver to: once it has ended (no lock) or another one took over,
// this run stops. The same when a newer run of the same session has taken over (its pid, or
// none yet): both would take the stream from each other. Without an owner argument it only keeps the lock fresh.
let hadLock = false;
let lostLock = false;
function heartbeat() {
  const lock = readLock();
  if (owner && ((!lock && hadLock) || (lock && lock.owner !== owner && isFresh(lock))
    || (hadLock && lock.owner === owner && lock.pid !== process.pid))) {
    lostLock = true;
    return;
  }
  hadLock = true;
  writeLock(owner || lock?.owner || 'unknown', process.pid);
}

const H = { Authorization: `Bearer ${TOKEN}`, Connection: 'close' };
const nameCache = new Map();

// fetch with a CLEARABLE timeout. AbortSignal.timeout() leaves a pending timer
// that, on Windows, makes process.exit() trip a libuv assertion (exit 9) during
// teardown. A manual AbortController + clearTimeout has no lingering handle.
async function fetchT(url, ms, init) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...init, headers: { ...H, ...(init && init.headers) }, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

// Skip session-id-shaped pushnames ("3cf11776_logan") and bare numbers.
function isBadName(n) {
  if (!n) return true;
  const s = String(n).trim();
  if (!s) return true;
  if (/^[0-9a-f]{6,}_/i.test(s)) return true;     // session-id shaped
  if (/^\+?[\d\s().-]+$/.test(s)) return true;     // pure phone/number
  return false;
}

async function jget(path, params) {
  const u = new URL(`${API}${path}`);
  if (params) for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  const r = await fetchT(u.toString(), 8000);
  if (!r.ok) return null;
  return r.json().catch(() => null);
}

// LID/JID -> display name. Best-effort, fail-open to '' (caller falls back to digits).
async function resolveName(jid) {
  if (!jid) return '';
  if (nameCache.has(jid)) return nameCache.get(jid);
  let name = '';
  try {
    let searchTerm = localPart(jid);
    // @lid is not directly in the directory — hop via a message to get the phone.
    if (String(jid).includes('@lid')) {
      const j = await jget('/api/v1/messages', { chatId: jid, limit: 1 });
      const msgs = j?.messages ?? j?.data?.messages ?? (Array.isArray(j) ? j : []);
      const alt = msgs?.[0]?._data?.key?.remoteJidAlt ?? msgs?.[0]?.remoteJidAlt ?? '';
      if (alt && String(alt).includes('@')) searchTerm = localPart(alt);
    }
    const d = await jget('/api/v1/directory', { search: searchTerm });
    const contacts = d?.contacts ?? d?.data?.contacts ?? [];
    const hit = contacts.find(c => localPart(c.jid) === searchTerm) ?? contacts[0];
    const cand = hit?.displayName ?? hit?.name ?? '';
    if (!isBadName(cand)) name = String(cand).trim();
  } catch { /* fail-open */ }
  nameCache.set(jid, name);
  return name;
}

const formatEnvelope = (env) => formatEnvelopeLine(env, resolveName);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait, but keep the lock fresh, and stop early when this run is over. */
async function waitWithLock(ms) {
  for (const end = Date.now() + ms; Date.now() < end && !lostLock; heartbeat()) await sleep(Math.min(60_000, end - Date.now()));
}

// ---------------------------------------------------------------------------
// v3.0.0 stream path
// ---------------------------------------------------------------------------

const VERSION = '3.5.0';
// Coalesce a burst into one hand-off: print once the stream has been quiet for
// QUIET_MS after the last new envelope (at most COALESCE_MAX_MS after the
// first). A burst that fits the window is then handed off whole, so nothing is
// sent-but-not-printed when we close (that would burn a delivery attempt —
// the server dead-letters at 3).
const QUIET_MS = 400;
const COALESCE_MAX_MS = 2000;
const DAEMON_MAX_INFLIGHT = 64;
// How long to wait for `acked` after printing before closing anyway (the
// persisted cursor covers a lost ack on the next launch).
const ACKED_WAIT_MS = 3000;

function loadState() {
  try { return JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8')) || {}; } catch { return {}; }
}

function saveState(cur, dedupe) {
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(CURSOR_FILE, JSON.stringify({ cursor: cur, ts: Date.now(), ids: dedupe.entries() }));
  } catch { /* fail-open */ }
}

/** {kind, ts, until?} of the trouble that was reported last, or null. */
function knownTrouble() {
  try {
    const t = JSON.parse(fs.readFileSync(TROUBLE_FILE, 'utf8'));
    return Date.now() - t.ts < TROUBLE_REMEMBER_MS ? t : null;
  } catch { return null; }
}

function rememberTrouble(kind, more) {
  try {
    if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(TROUBLE_FILE, JSON.stringify({ kind, ts: Date.now(), ...more }));
  } catch { /* fail-open */ }
}

function forgetTrouble() {
  try { fs.rmSync(TROUBLE_FILE, { force: true }); } catch { /* fail-open */ }
}

function writeStdout(line) {
  return new Promise((resolve) => {
    try { process.stdout.write(line + '\n', () => resolve()); } catch { resolve(); }
  });
}

/**
 * Serve the stream until something is delivered (printed), a terminal answer
 * arrives, or `deadline`. Reconnects per the §3.6 contract in between.
 * Returns {kind: 'delivered'|'stopped'|'deadline'|'unavailable'|'auth'|'offline'|'duplicate'|'taken', ...}.
 */
async function streamSession(deadline, dedupe, context, onConnected) {
  let attempt = 0;
  let supersededStreak = 0;
  // Another program has the bot's messages, and the user knows. DO NOT take them back at once:
  // the two would take them from each other all the time.
  const known = knownTrouble();
  if (known?.kind === 'taken') {
    supersededStreak = known.streak || 0;
    await waitWithLock(Math.min(known.until || 0, deadline) - Date.now());
  }
  let lastOnline = Date.now();   // after that wait: it isn't time without a connection
  while (Date.now() < deadline) {
    heartbeat();
    if (lostLock) return { kind: 'stopped' };
    const ac = new AbortController();
    const untilDeadline = setTimeout(() => ac.abort(), Math.max(0, deadline - Date.now()));
    const beat = setInterval(() => { heartbeat(); if (lostLock && !flushing) ac.abort(); }, 60_000);
    let pending = [];          // frames received, not yet handed off (seq order)
    let flushTimer = null;
    let firstAt = 0;
    let flushing = null;       // promise of the hand-off in progress
    let delivered = false;
    let ackedWaiter = null;

    const flush = (conn) => {
      flushTimer = null;
      const batch = pending.splice(0);
      const fresh = batch.filter((f) => !f.dup && !f.contextOnly);
      if (fresh.length === 0) return;
      heartbeat();
      if (lostLock) { conn.close(1000, 'stopped'); return; }   // not acked: the new listener gets it
      const last = batch[batch.length - 1];
      flushing = (async () => {
        const lines = [];
        const earlier = [];
        const media = [];
        const notes = [];
        const called = [];
        for (const f of batch) {                       // in order: a call gets only what came before it
          if (f.dup) continue;
          if (f.contextOnly) context.add(f.envelope, f.id);
          else {
            try {
              lines.push(await formatEnvelope(f.envelope));
              const agent = agentNote(f.envelope);
              if (agent) notes.push(`About line ${lines.length}: ${agent}`);
            } catch { /* skip one bad envelope */ }
            called.push(f.envelope);
            const label = mediaLabel(f.envelope);
            if (label && f.envelope.message_id) media.push({ line: lines.length, what: label, message_id: f.envelope.message_id });
            const before = [];
            const kept = context.take(f.envelope, f.id, before);
            notes.push(...before.map((n) => `About an earlier message in the chat of line ${lines.length}, ${n}`));
            if (kept) earlier.push(kept);
            if (f.id) dedupe.add(f.id);
          }
        }
        // Before saveState: this can look up names, and a stop in that time must not count the message as shown.
        await noteRecent(RECENT_FILE, called, resolveName);
        cursor = last.cursor;
        saveState(cursor, dedupe);                     // resume point survives a crash
        await writeStdout(JSON.stringify({ lines, ...(media.length ? { media } : {}), ...(notes.length ? { notes } : {}), ...(earlier.length ? { context: earlier } : {}), cursor, count: lines.length }));
        delivered = true;
        context.save();
        // ACK only after the hand-off line is written.
        let ackTimer = null;
        const acked = new Promise((r) => { ackedWaiter = r; ackTimer = setTimeout(r, ACKED_WAIT_MS); });
        if (conn.ack(last.cursor)) await acked;
        clearTimeout(ackTimer);
        conn.close(1000, 'delivered');
      })().catch(() => { conn.close(1000, 'delivered'); });
    };

    const outcome = await runStreamOnce({
      baseUrl: API,
      token: TOKEN,
      userAgent: `chatlytics-claude-code-inbox/${VERSION}`,
      cursor: cursor || undefined,
      caps: [],
      maxInflight: DAEMON_MAX_INFLIGHT,
      signal: ac.signal,
      onOpen: onConnected,
      onEnv: (frame, conn) => {
        if (delivered || flushing) return;        // closing; anything later is redelivered
        if (typeof frame.cursor !== 'string' || !frame.cursor) return;
        const dup = typeof frame.id === 'string' && dedupe.seen(frame.id);
        const contextOnly = !dup && isContext(frame.envelope);
        if ((dup || contextOnly) && pending.length === 0) {
          // Already shown on an earlier run, or only to be read: nothing to print now.
          if (contextOnly) {
            context.add(frame.envelope, frame.id);
            context.save();                          // before the ack: the server forgets it
          }
          cursor = frame.cursor;
          conn.ack(frame.cursor);
          saveState(cursor, dedupe);
          return;
        }
        pending.push({ id: frame.id, cursor: frame.cursor, envelope: frame.envelope, dup, contextOnly });
        if (contextOnly) return;                  // goes with the hand-off already on its way
        if (dup && !firstAt) return;
        if (!firstAt) firstAt = Date.now();
        clearTimeout(flushTimer);
        const wait = Math.max(0, Math.min(QUIET_MS, firstAt + COALESCE_MAX_MS - Date.now()));
        flushTimer = setTimeout(() => flush(conn), wait);
      },
      onAcked: () => { ackedWaiter?.(); },
    });
    clearTimeout(untilDeadline);
    clearInterval(beat);
    clearTimeout(flushTimer);
    if (flushing) await flushing;
    if (delivered) return { kind: 'delivered' };
    heartbeat();                                // superseded by the session that took the lock: don't wait to take it back
    if (lostLock) return { kind: 'stopped' };
    if (Date.now() >= deadline || outcome.error === 'stopped') return { kind: 'deadline' };
    if (outcome.unavailable) return { kind: 'unavailable', status: outcome.httpStatus };
    if (outcome.authRejected) return { kind: 'auth', detail: outcome.describe() };

    if (outcome.connectedMs >= HEALTHY_RESET_MS) attempt = 0;
    if (outcome.closeCode === CLOSE_SUPERSEDED) supersededStreak += 1;
    else if (outcome.connectedMs >= HEALTHY_RESET_MS) supersededStreak = 0;
    const delay = reconnectDelay(outcome, attempt, supersededStreak);
    attempt += 1;
    if (outcome.closeCode === CLOSE_SUPERSEDED) return { kind: 'taken', until: Date.now() + delay, streak: supersededStreak };
    if (outcome.hello) lastOnline = Date.now();
    else if (Date.now() - lastOnline >= REPORT_AFTER_MS) {
      return { kind: outcome.httpStatus === 409 ? 'duplicate' : 'offline', status: outcome.httpStatus, detail: outcome.httpStatus ? outcome.describe() : outcome.error || outcome.describe() };
    }
    await waitWithLock(Math.min(delay, Math.max(0, deadline - Date.now()), outcome.hello ? delay : REPORT_AFTER_MS));
  }
  return { kind: 'deadline' };
}

// Loop ~18 min, then yield back to the CC session (idle refresh).
const MAX_MS = 18 * 60 * 1000;

const STAYS_OFF = 'The inbox listener has stopped and does not start again by itself: once that is fixed, restart the session or ask Claude to start the WhatsApp inbox again.';

/** The stream only says "no". The bot's own page says why: a paused bot, for example, has the right token. */
async function whyRefused(detail) {
  try {
    const r = await fetchT(`${API}/api/v1/bot/me`, 8000);
    if (r.status === 401 || r.status === 403) return explainStatus(r.status, await r.json().catch(() => ({})), { url: API });
  } catch { /* only what the stream said */ }
  return `The stream rejected the bot token (${detail}). Verify CHATLYTICS_BOT_TOKEN, or resume the bot at https://app.chatlytics.ai.`;
}

function describeTrouble({ kind, status, detail }) {
  if (kind === 'taken' || kind === 'duplicate') {
    return 'Another program or computer now receives this bot\'s messages, so they don\'t arrive here. Use each bot in one place: close the other one, or create a second bot. (The tool chatlytics_poll counts as another program too.) The listener tries again every few minutes.';
  }
  if (kind === 'unavailable') {
    return `The server has no stream route (HTTP ${status}), so no messages can be received. Is CHATLYTICS_API_URL set in ~/.claude/settings.json? Then remove it and restart Claude Code. The listener keeps trying.`;
  }
  if (status) return `Chatlytics doesn't accept the connection for messages right now (${detail}). The listener keeps trying.`;
  return `No WhatsApp messages arrive at the moment. ${explainNoAnswer({ message: detail }, API)} The listener keeps trying.`;
}

async function main() {
  if (!TOKEN) {
    return { lines: [], cursor, count: 0, error: 'CHATLYTICS_BOT_TOKEN not set' };
  }
  // Only for the warning: every accepted value means the stream. stderr, so the
  // one JSON line on stdout stays clean.
  parseTransport(process.env.CHATLYTICS_TRANSPORT, (m) => process.stderr.write(`[wa-poll-once] ${m}\n`));
  const deadline = Date.now() + MAX_MS;
  const dedupe = new DedupeCache();
  dedupe.load(loadState().ids);
  const context = new GroupContext({ file: CONTEXT_FILE });
  const failed = (error, more) => ({ lines: [], cursor, count: 0, error, ...more });
  if (!URL.canParse(API)) return failed(`${explainNoAnswer({ code: 'ERR_INVALID_URL' }, API)} ${STAYS_OFF}`);
  // 'taken' is not over with a connection: the other program can take the messages back, and
  // the user knows about it. It is forgotten after TROUBLE_REMEMBER_MS without a new case.
  const onConnected = () => { if (knownTrouble()?.kind !== 'taken') forgetTrouble(); };
  while (Date.now() < deadline) {
    const r = await streamSession(deadline, dedupe, context, onConnected);
    if (r.kind === 'delivered') return null; // already printed
    if (r.kind === 'stopped') return { lines: [], cursor, count: 0, stopped: 'another session listens now, or this one has ended' };
    if (r.kind === 'deadline') break;
    if (r.kind === 'auth') return failed(`${await whyRefused(r.detail)} ${STAYS_OFF}`);
    // Told once. The caller relaunches right away, and that run stays up and retries, so
    // that the same trouble is not reported again.
    const known = knownTrouble()?.kind === r.kind;
    rememberTrouble(r.kind, { until: r.until, streak: r.streak });
    if (!known) return failed(describeTrouble(r), { retrying: true });
    // ('taken' is waited for at the start of streamSession().)
    if (r.kind === 'unavailable') await waitWithLock(Math.min(STREAM_FORCED_RETRY_MS, Math.max(0, deadline - Date.now())));
  }
  return { lines: [], cursor, count: 0, idle: true };
}

// NOTE: no process.exit() — on Windows, forcing exit while undici's HTTP handles
// are mid-close trips a libuv assertion (UV_HANDLE_CLOSING, exit 9). Returning and
// letting the event loop drain exits cleanly (code 0). Connection:close on the
// request (see fetchT) lets the socket close promptly so drain is fast.
try {
  const out = await main();
  if (out) console.log(JSON.stringify(out));
} catch (e) {
  console.log(JSON.stringify({ lines: [], cursor, count: 0, error: String((e && e.message) || e) }));
}
