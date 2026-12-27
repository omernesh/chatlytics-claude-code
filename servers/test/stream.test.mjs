// Bot stream (chatlytics.bot.v1) client tests — run against a LOCAL fake
// WebSocket server (./fake-stream-server.mjs). No network, no real token.
//
//   node --test test/stream.test.mjs      (part of `npm test`)
//
// Every spawned child gets a SCRUBBED env (no CHATLYTICS_* from the developer
// machine) and a temp HOME, so a test can never connect to production with a
// real bot token or touch ~/.claude/whatsapp-cc.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLOSE_PROTOCOL_ERROR,
  CLOSE_SUPERSEDED,
  DedupeCache,
  StreamOutcome,
  fullJitter,
  parseTransport,
  reconnectDelay,
  runStreamOnce,
  streamUrl,
} from "../lib/stream.mjs";
import { StreamInbox, CLOSE_CLIENT_OVERFLOW } from "../lib/inbox.mjs";
import { startFakeStreamServer, cursorFor, seqOf, tick, until } from "./fake-stream-server.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_SRC = resolve(__dirname, "..", "chatlytics-mcp.js");
const DAEMON_BUNDLE = resolve(__dirname, "..", "..", "daemon", "wa-poll-once.bundle.mjs");
const TOKEN = "sk_bot_TEST_ONLY_not_a_real_token";

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("CHATLYTICS_")) env[k] = v;
  return { ...env, ...extra };
}

/** The server retired long-poll: nothing may ever call it. */
function assertNoLongPoll(fake) {
  assert.deepEqual(fake.state.httpRequests.filter((r) => r.url.startsWith("/api/v1/bot/updates")).map((r) => r.url), []);
}

function makeInbox(fake, over = {}) {
  const logs = [];
  const inbox = new StreamInbox({
    baseUrl: fake.url,
    token: TOKEN,
    userAgent: "test/1",
    transport: "auto",
    log: (level, msg) => logs.push(`${level} ${msg}`),
    rand: () => 0, // deterministic: zero jitter
    ...over,
  });
  inbox.logs = logs;
  return inbox;
}

// --------------------------------------------------------------- pure logic

describe("reconnect policy (mirrors chatlytics-hermes reconnect_delay)", () => {
  const o = (fields) => Object.assign(new StreamOutcome(), fields);
  test("1012 + reconnect frame → after_ms + jitter(0..after_ms)", () => {
    assert.equal(reconnectDelay(o({ closeCode: 1012, reconnectAfterMs: 1000 }), 5, 0, () => 0), 1000);
    assert.equal(reconnectDelay(o({ closeCode: 1012, reconnectAfterMs: 1000 }), 5, 0, () => 0.999), 1999);
  });
  test("token_rotated (after_ms 0) → reconnect now", () => {
    assert.equal(reconnectDelay(o({ closeCode: 1012, reconnectReason: "token_rotated", reconnectAfterMs: 0 }), 3, 0, () => 0.7), 0);
  });
  test("4409 → long escalating backoff 60 s → 300 s cap", () => {
    assert.equal(reconnectDelay(o({ closeCode: CLOSE_SUPERSEDED }), 0, 1, () => 0), 60_000);
    assert.equal(reconnectDelay(o({ closeCode: CLOSE_SUPERSEDED }), 0, 2, () => 0), 120_000);
    assert.equal(reconnectDelay(o({ closeCode: CLOSE_SUPERSEDED }), 0, 9, () => 0), 300_000);
    assert.equal(reconnectDelay(o({ closeCode: CLOSE_SUPERSEDED }), 0, 1, () => 1), 90_000);
  });
  test("refused upgrade with Retry-After → Retry-After (+≤1 s), never below backoff floor", () => {
    assert.equal(reconnectDelay(o({ httpStatus: 503, retryAfterMs: 5000 }), 0, 0, () => 0), 5000);
    assert.equal(reconnectDelay(o({ httpStatus: 429, retryAfterMs: 0 }), 10, 0, () => 1), 30_000);
  });
  test("1013 / network → full jitter min(30 s, 0.5 s·2^n)", () => {
    assert.equal(reconnectDelay(o({ closeCode: 1013 }), 0, 0, () => 1), 500);
    assert.equal(reconnectDelay(o({ error: "transport error" }), 3, 0, () => 1), 4000);
    assert.equal(reconnectDelay(o({ error: "x" }), 20, 0, () => 1), 30_000);
    assert.ok(fullJitter(4) >= 0 && fullJitter(4) <= 8000);
  });
  test("4400 → floored at 5–10 s (no hot loop)", () => {
    assert.equal(reconnectDelay(o({ closeCode: CLOSE_PROTOCOL_ERROR }), 0, 0, () => 0), 5000);
  });
  test("outcome classification", () => {
    assert.ok(o({ httpStatus: 404 }).unavailable);
    assert.ok(o({ httpStatus: 426 }).unavailable);
    for (const s of [409, 429, 500, 503]) assert.ok(!o({ httpStatus: s }).unavailable, `${s} is transient`);
    for (const f of [{ httpStatus: 401 }, { httpStatus: 403 }, { closeCode: 4401 }, { closeCode: 4403 }]) assert.ok(o(f).authRejected);
    assert.ok(!o({ closeCode: 4409 }).authRejected);
  });
  test("transport parsing + URL", () => {
    assert.equal(parseTransport(undefined), "auto");
    assert.equal(parseTransport("STREAM"), "stream");
    assert.equal(parseTransport("${CHATLYTICS_TRANSPORT}"), "auto");
    assert.equal(streamUrl("https://node.chatlytics.ai/"), "wss://node.chatlytics.ai/api/v1/bot/stream");
    assert.equal(streamUrl("http://127.0.0.1:9"), "ws://127.0.0.1:9/api/v1/bot/stream");
  });
  test("retired longpoll setting (any case) → auto, with one clear warning", () => {
    for (const raw of ["longpoll", "LongPoll", " LONGPOLL "]) {
      const warnings = [];
      assert.equal(parseTransport(raw, (m) => warnings.push(m)), "auto", raw);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /retired long-poll.*bot stream.*remove this setting/);
    }
    for (const raw of ["auto", "stream", "", undefined]) {
      parseTransport(raw, (m) => assert.fail(`unexpected warning for ${raw}: ${m}`));
    }
  });
  test("dedupe cache: bounded by count and age", () => {
    let now = 0;
    const d = new DedupeCache(3, 1000, () => now);
    for (const id of ["a", "b", "c", "d"]) d.add(id);
    assert.equal(d.size, 3);
    assert.ok(!d.seen("a") && d.seen("d"));
    now = 1001;
    assert.ok(!d.seen("d"), "expired after ttl");
  });
});

// ---------------------------------------------------------- transport (wire)

describe("runStreamOnce — handshake + ready", () => {
  test("bearer in header, subprotocol, no token in URL, ready{caps,cursor,max_inflight}", async () => {
    const fake = await startFakeStreamServer();
    try {
      const ac = new AbortController();
      const p = runStreamOnce({ baseUrl: fake.url, token: TOKEN, userAgent: "t/1", cursor: cursorFor(7), caps: [], maxInflight: 16, signal: ac.signal });
      assert.ok(await until(() => fake.state.readies.length === 1));
      const up = fake.state.upgrades[0];
      assert.equal(up.headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(up.headers["sec-websocket-protocol"], "chatlytics.bot.v1");
      assert.ok(!up.url.includes(TOKEN) && !up.url.includes("token"), "token never in the URL");
      assert.ok(!/deflate/.test(up.headers["sec-websocket-extensions"] || ""), "no compression");
      assert.deepEqual(fake.state.readies[0], { t: "ready", caps: [], cursor: cursorFor(7), max_inflight: 16 });
      ac.abort();
      const out = await p;
      assert.ok(out.hello);
      assert.equal(out.closeCode, 1000);
    } finally {
      await fake.close();
    }
  });

  test("watchdog: nothing for the window → reconnect (socket terminated)", async () => {
    const fake = await startFakeStreamServer();
    try {
      const out = await runStreamOnce({ baseUrl: fake.url, token: TOKEN, userAgent: "t/1", caps: [], watchdogMs: 200 });
      assert.match(out.error, /watchdog/);
      assert.ok(out.hello);
    } finally {
      await fake.close();
    }
  });

  test("server pings keep the watchdog fed", async () => {
    const fake = await startFakeStreamServer({
      onConnection: (conn) => {
        const t = setInterval(() => conn.ws.readyState === 1 && conn.ws.ping(), 50);
        conn.ws.on("close", () => clearInterval(t));
      },
    });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 600);
      const out = await runStreamOnce({ baseUrl: fake.url, token: TOKEN, userAgent: "t/1", caps: [], watchdogMs: 200, signal: ac.signal });
      assert.equal(out.error, "stopped", "aborted by us, not by the watchdog");
    } finally {
      await fake.close();
    }
  });

  for (const [status, headers] of [[401], [403], [404], [409, { "Retry-After": "3" }], [426], [429, { "Retry-After": "2" }], [503, { "Retry-After": "5" }]]) {
    test(`refused upgrade HTTP ${status} is reported (status + Retry-After)`, async () => {
      const fake = await startFakeStreamServer({ refuse: () => ({ status, headers }) });
      try {
        const out = await runStreamOnce({ baseUrl: fake.url, token: TOKEN, userAgent: "t/1", caps: [] });
        assert.equal(out.httpStatus, status);
        assert.equal(out.hello, false);
        if (headers) assert.equal(out.retryAfterMs, Number(headers["Retry-After"]) * 1000);
      } finally {
        await fake.close();
      }
    });
  }

  test("reconnect frame + close code are captured", async () => {
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        conn.send({ t: "reconnect", reason: "deploy", after_ms: 250 });
        conn.ws.close(1012, "deploy");
      },
    });
    try {
      const out = await runStreamOnce({ baseUrl: fake.url, token: TOKEN, userAgent: "t/1", caps: [] });
      assert.equal(out.closeCode, 1012);
      assert.equal(out.reconnectReason, "deploy");
      assert.equal(out.reconnectAfterMs, 250);
    } finally {
      await fake.close();
    }
  });
});

// ------------------------------------------------------------- StreamInbox

describe("StreamInbox — buffer, dedupe, ack timing", () => {
  test("happy path: lazy open, buffered, take() returns {envelopes, cursor}, ack only after ackDelivered()", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    try {
      await tick(50);
      assert.equal(fake.state.upgrades.length, 0, "no socket before the first poll (lazy)");
      inbox.touch();
      await inbox.whenSettled(2000);
      assert.equal(inbox.transport, "stream");
      assert.ok(await until(() => fake.state.readies.length === 1));
      assert.deepEqual(fake.state.readies[0].caps, [], "no control caps — the plugin never handled control envelopes");
      fake.enqueue({ text: "one" });
      fake.enqueue({ text: "two" });
      assert.ok(await inbox.waitForEnvelopes(2000));
      await until(() => inbox.buffer.length === 2);
      assert.deepEqual(fake.state.acks, [], "NOT acked on receipt");
      const r = inbox.take();
      assert.deepEqual(r.envelopes.map((e) => e.text), ["one", "two"]);
      assert.equal(seqOf(r.cursor), 2);
      await tick(50);
      assert.deepEqual(fake.state.acks, [], "still not acked until the result is returned");
      inbox.ackDelivered();
      assert.ok(await until(() => fake.state.acks.length === 1));
      assert.deepEqual(fake.state.acks, [2], "one cumulative ack for the batch");
      assert.equal(fake.state.queue.length, 0);
      assert.equal(inbox.status().transport, "stream");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("chatlytics_poll leaves the Rendezvous note as a field of the message, and an earlier message's beside the background", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    const agent = { id: `rdv1:${"2a".repeat(26)}`, fingerprint: "rdv1:2a2a…2a2a", verified: false, hint: "Note from Chatlytics." };
    const group = { chat_type: "group", entity_jid: "9@g.us", sender_jid: "2@c.us", sender_name: "Eli", rendezvous_agent: { ...agent, more: 1 } };
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      fake.enqueue({ ...group, text: "one", dispatch: { reply_expected: false } });
      fake.enqueue({ ...group, text: "@bot?" });
      assert.ok(await inbox.waitForEnvelopes(2000));
      const [e] = inbox.take().envelopes;
      assert.equal(e.text, "@bot?");
      assert.deepEqual(e.rendezvous_agent, agent);
      assert.deepEqual(e.group_context_notes, [`About an earlier message in this chat, from 2: Note from Chatlytics. id: ${agent.id} fingerprint: ${agent.fingerprint}`]);
      assert.ok(!e.group_context.includes("rdv1:"));
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("messages the bot only reads don't end a poll; the next call carries them in group_context (chatlytics#139)", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    const read = (text) => fake.enqueue({ chat_type: "group", entity_jid: "9@g.us", text, dispatch: { reply_expected: false } });
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      read("one");
      assert.ok(await until(() => fake.state.acks.length === 1), "acked at once");
      assert.equal(await inbox.waitForEnvelopes(100), false);
      fake.enqueue({ chat_type: "group", entity_jid: "9@g.us", text: "@bot?" });
      read("two");
      await until(() => inbox.buffer.length === 2);
      const r = inbox.take();
      assert.deepEqual(r.envelopes.map((e) => e.text), ["@bot?"]);
      assert.match(r.envelopes[0].group_context, /one$/);
      assert.equal(seqOf(r.cursor), 3);
      fake.enqueue({ chat_type: "group", entity_jid: "9@g.us", text: "@bot!" });
      assert.ok(await inbox.waitForEnvelopes(2000));
      assert.match(inbox.take().envelopes[0].group_context, /two$/);
      inbox.ackDelivered();
      fake.enqueue({ chat_type: "group", entity_jid: "9@g.us", text: "!bot", dispatch: { reply_expected: false } }, "S");
      fake.enqueue({ chat_type: "group", entity_jid: "9@g.us", text: "!bot" }, "S");
      assert.ok(await inbox.waitForEnvelopes(2000), "the same message as a call is not a duplicate");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("process dies before the model reads: nothing acked → redelivered to the next consumer", async () => {
    const fake = await startFakeStreamServer();
    const a = makeInbox(fake);
    a.touch();
    await a.whenSettled(2000);
    fake.enqueue({ text: "unread" });
    await until(() => a.buffer.length === 1);
    await a.stop(); // simulated death: buffer lost, no ack sent
    assert.deepEqual(fake.state.acks, []);
    const b = makeInbox(fake);
    try {
      b.touch();
      assert.ok(await b.waitForEnvelopes(2000));
      const r = b.take();
      assert.deepEqual(r.envelopes.map((e) => e.text), ["unread"]);
      assert.equal(fake.state.queue[0].deliveryCount, 2, "redelivered, delivery_count+1");
    } finally {
      await b.stop();
      await fake.close();
    }
  });

  test("dedupe on env.id: a redelivered id is never shown twice, and is acked", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      fake.enqueue({ text: "hello" }, "MSG-1");
      await inbox.waitForEnvelopes(2000);
      assert.equal(inbox.take().envelopes.length, 1);
      // Ack lost (never sent) + the same message enqueued again under the same id.
      fake.enqueue({ text: "hello (dup)" }, "MSG-1");
      await until(() => fake.state.acks.length === 1, 2000);
      assert.deepEqual(fake.state.acks, [2], "duplicate acked straight away (nothing unreturned ahead of it)");
      assert.equal(inbox.buffer.length, 0);
      assert.equal(inbox.take().envelopes.length, 0);
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("a duplicate behind an unreturned envelope is NOT acked early (cumulative ack would delete the unread one)", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      inbox.dedupe.add("SEEN");
      fake.enqueue({ text: "unread" }, "NEW");
      fake.enqueue({ text: "dup" }, "SEEN");
      await until(() => inbox.buffer.length === 2);
      await tick(50);
      assert.deepEqual(fake.state.acks, [], "no ack while 'unread' is still buffered");
      const r = inbox.take();
      assert.deepEqual(r.envelopes.map((e) => e.text), ["unread"]);
      inbox.ackDelivered();
      assert.ok(await until(() => fake.state.acks.length === 1));
      assert.deepEqual(fake.state.acks, [2], "the batch ack covers the placeholder too");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("reconnect resumes from the position handed to the model (ready.cursor), unread is redelivered", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      fake.enqueue({ text: "a" });
      await inbox.waitForEnvelopes(2000);
      inbox.take(); // returned, ack not yet sent (simulates a socket drop before the ack)
      fake.enqueue({ text: "b" });
      await until(() => inbox.buffer.length === 1);
      fake.live()[0].ws.close(1012, "deploy"); // no reconnect frame → backoff (rand 0 → immediate)
      assert.ok(await until(() => fake.state.readies.length === 2, 3000));
      assert.equal(seqOf(fake.state.readies[1].cursor), 1, "ready.cursor carries the un-acked position");
      assert.ok(await inbox.waitForEnvelopes(2000));
      assert.deepEqual(inbox.take().envelopes.map((e) => e.text), ["b"], "only the unread one comes back");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("buffer bound = ready.max_inflight; the server window caps it, nothing is spilled", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake, { bufferMax: 3 });
    try {
      inbox.touch();
      assert.ok(await until(() => fake.state.readies.length === 1));
      assert.equal(fake.state.readies[0].max_inflight, 3);
      for (let i = 0; i < 5; i++) fake.enqueue({ text: `m${i}` });
      await until(() => inbox.buffer.length === 3);
      await tick(80);
      assert.equal(inbox.buffer.length, 3, "window full — the server holds the rest");
      assert.deepEqual(inbox.take().envelopes.map((e) => e.text), ["m0", "m1", "m2"]);
      inbox.ackDelivered();
      assert.ok(await until(() => inbox.buffer.length === 2));
      assert.deepEqual(inbox.take().envelopes.map((e) => e.text), ["m3", "m4"]);
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("a server that overruns the window → client closes 4000 and nothing is acked or dropped", async () => {
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        conn.maxInflight = 99; // misbehave: ignore the client's max_inflight
      },
    });
    const inbox = makeInbox(fake, { bufferMax: 2 });
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      for (let i = 0; i < 3; i++) fake.enqueue({ text: `m${i}` });
      assert.ok(await until(() => fake.state.events.includes(`close:${CLOSE_CLIENT_OVERFLOW}`), 2000));
      assert.deepEqual(fake.state.acks, []);
      assert.equal(fake.state.queue.length, 3, "all three still queued server-side");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });
});

describe("StreamInbox — close codes and missing stream route", () => {
  test("1012 + reconnect{after_ms} → reconnects after after_ms", async () => {
    let n = 0;
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        if (++n === 1) {
          conn.send({ t: "reconnect", reason: "deploy", after_ms: 300 });
          conn.ws.close(1012, "deploy");
        }
      },
    });
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      const t0 = Date.now();
      assert.ok(await until(() => fake.state.readies.length === 2, 3000));
      assert.ok(Date.now() - t0 >= 280, `waited after_ms (${Date.now() - t0}ms)`);
      assert.equal(inbox.transport, "stream");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("token_rotated (after_ms 0) → immediate reconnect", async () => {
    let n = 0;
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        if (++n === 1) {
          conn.send({ t: "reconnect", reason: "token_rotated", after_ms: 0 });
          conn.ws.close(1012, "rotated");
        }
      },
    });
    const inbox = makeInbox(fake, { rand: () => 0.9 });
    try {
      inbox.touch();
      const t0 = Date.now();
      assert.ok(await until(() => fake.state.readies.length === 2, 2000));
      assert.ok(Date.now() - t0 < 1000);
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  for (const [label, refuse] of [
    ["HTTP 503 + Retry-After", { status: 503, headers: { "Retry-After": "0" } }],
    ["HTTP 429", { status: 429, headers: { "Retry-After": "0" } }],
    ["HTTP 409", { status: 409, headers: { "Retry-After": "0" } }],
    ["HTTP 500", { status: 500 }],
  ]) {
    test(`${label} → backoff + retry the stream`, async () => {
      let n = 0;
      const fake = await startFakeStreamServer({ refuse: () => (++n <= 2 ? refuse : null) });
      const inbox = makeInbox(fake);
      try {
        inbox.touch();
        assert.ok(await until(() => fake.state.readies.length === 1, 4000), "connected on the 3rd attempt");
        assert.equal(inbox.transport, "stream");
        assertNoLongPoll(fake);
      } finally {
        await inbox.stop();
        await fake.close();
      }
    });
  }

  test("1013 / network close → backoff + retry, not fallback", async () => {
    let n = 0;
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        if (++n === 1) conn.ws.close(1013, "try again");
      },
    });
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      assert.ok(await until(() => fake.state.readies.length === 2, 3000));
      assert.equal(inbox.transport, "stream");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("4409 superseded → long backoff + loud warning (does not hot-loop)", async () => {
    const fake = await startFakeStreamServer({
      onReady: (conn) => {
        conn.send({ t: "reconnect", reason: "superseded", after_ms: 0 });
        conn.ws.close(4409, "superseded");
      },
    });
    const inbox = makeInbox(fake);
    try {
      inbox.touch();
      assert.ok(await until(() => inbox.logs.some((l) => l.includes("SUPERSEDED (4409)")), 2000));
      await tick(400);
      assert.equal(fake.state.readies.length, 1, "no reconnect within the 60 s superseded backoff");
      assert.match(inbox.logs.find((l) => l.includes("4409")), /^warn /);
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  for (const code of [4401, 4403]) {
    test(`close ${code} → stopped with a clear error, no reconnect loop`, async () => {
      const fake = await startFakeStreamServer({ onReady: (conn) => conn.ws.close(code, "nope") });
      const inbox = makeInbox(fake);
      try {
        inbox.touch();
        await until(() => inbox.transport === "stopped", 2000);
        assert.equal(inbox.transport, "stopped");
        assert.ok(inbox.authRejected);
        assert.ok(inbox.logs.some((l) => l.startsWith("error ") && l.includes("REJECTED")));
        await tick(300);
        assert.equal(fake.state.readies.length, 1);
      } finally {
        await inbox.stop();
        await fake.close();
      }
    });
  }

  for (const status of [401, 403]) {
    test(`HTTP ${status} on upgrade → stopped`, async () => {
      const fake = await startFakeStreamServer({ refuse: () => ({ status }) });
      const inbox = makeInbox(fake);
      try {
        inbox.touch();
        await inbox.whenSettled(2000);
        assert.equal(inbox.transport, "stopped");
        assert.ok(inbox.authRejected);
        await tick(300);
        assert.equal(fake.state.upgrades.length, 1, "no retry storm");
      } finally {
        await inbox.stop();
        await fake.close();
      }
    });
  }

  for (const status of [404, 426]) {
    test(`HTTP ${status} → stopped with a clear error, logged once per episode, recovers by itself`, async () => {
      let enabled = false;
      const fake = await startFakeStreamServer({ refuse: () => (enabled ? null : { status }) });
      const inbox = makeInbox(fake, { forcedRetryMs: 100 });
      const errors = () => inbox.logs.filter((l) => l.startsWith("error "));
      try {
        inbox.touch();
        await inbox.whenSettled(2000);
        assert.equal(inbox.transport, "stopped");
        assert.ok(!inbox.authRejected);
        assert.match(inbox.detail, new RegExp(`no stream route \\(HTTP ${status}\\); nothing is being received; retrying every`));
        assert.match(inbox.lastError, new RegExp(`HTTP ${status}`));
        assert.ok(await until(() => fake.state.upgrades.length >= 4, 2000), "keeps retrying");
        assert.equal(errors().length, 1, "logged once, not on every retry");
        enabled = true;
        assert.ok(await until(() => inbox.transport === "stream", 2000), "back once the stream returns");
        assert.equal(inbox.lastError, null);
        // A second episode is logged again.
        enabled = false;
        fake.live()[0].ws.close(1012, "deploy");
        assert.ok(await until(() => inbox.transport === "stopped", 3000));
        assert.equal(errors().length, 2);
        assertNoLongPoll(fake);
      } finally {
        await inbox.stop();
        await fake.close();
      }
    });
  }

  test("4408 slow consumer → next ready asks for half the window", async () => {
    let n = 0;
    const fake = await startFakeStreamServer({ onReady: (conn) => ++n === 1 && conn.ws.close(4408, "slow") });
    const inbox = makeInbox(fake, { bufferMax: 64 });
    try {
      inbox.touch();
      assert.ok(await until(() => fake.state.readies.length === 2, 3000));
      assert.equal(fake.state.readies[0].max_inflight, 64);
      assert.equal(fake.state.readies[1].max_inflight, 32);
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("idle release: no poll for idleMs + empty buffer → socket closed 1000; reopens on the next poll", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake, { idleMs: 200, idleCheckMs: 50 });
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      assert.ok(await until(() => fake.state.events.includes("close:1000"), 2000));
      assert.ok(await until(() => inbox.transport === "idle", 1000));
      inbox.touch();
      assert.ok(await until(() => fake.state.readies.length === 2, 2000));
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });

  test("idle with unread envelopes → socket KEPT (a reconnect would burn a delivery attempt)", async () => {
    const fake = await startFakeStreamServer();
    const inbox = makeInbox(fake, { idleMs: 150, idleCheckMs: 30 });
    try {
      inbox.touch();
      await inbox.whenSettled(2000);
      fake.enqueue({ text: "unread" });
      await until(() => inbox.buffer.length === 1);
      await tick(400);
      assert.ok(!fake.state.events.some((e) => e.startsWith("close:")), "still open");
      assert.equal(inbox.transport, "stream");
    } finally {
      await inbox.stop();
      await fake.close();
    }
  });
});

// ------------------------------------------------- MCP: chatlytics_poll contract

function rpcClient(child) {
  let buf = "";
  const waiters = new Map();
  child.stdout.on("data", (c) => {
    buf += c.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && waiters.has(msg.id)) {
          waiters.get(msg.id)(msg);
          waiters.delete(msg.id);
        }
      } catch {
        /* not JSON */
      }
    }
  });
  let id = 0;
  return {
    call(method, params) {
      const myId = ++id;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: myId, method, params }) + "\n");
      return new Promise((resolve, reject) => {
        waiters.set(myId, resolve);
        setTimeout(() => reject(new Error(`rpc ${method} timed out`)), 20_000);
      });
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
  };
}

async function startMcp(fake, extraEnv = {}) {
  const child = spawn(process.execPath, [MCP_SRC], {
    env: cleanEnv({ CHATLYTICS_API_URL: fake.url, CHATLYTICS_BOT_TOKEN: TOKEN, ...extraEnv }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr = [];
  child.stderr.on("data", (c) => stderr.push(c.toString("utf8")));
  const rpc = rpcClient(child);
  await rpc.call("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  rpc.notify("notifications/initialized", {});
  const poll = async (args = {}) => {
    const r = await rpc.call("tools/call", { name: "chatlytics_poll", arguments: args });
    const text = r.result?.content?.[0]?.text ?? "";
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* error text */
    }
    return { isError: !!r.result?.isError, text, json };
  };
  const stop = async () => {
    child.stdin.end();
    await new Promise((r) => {
      const t = setTimeout(() => {
        child.kill();
        r();
      }, 4000);
      child.on("exit", () => {
        clearTimeout(t);
        r();
      });
    });
  };
  return { child, rpc, poll, stop, stderr };
}

const healthHttp = (req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", webhook_registered: true, healthy: true }));
    return true;
  }
  return false;
};

describe("MCP server — chatlytics_poll contract over the stream", () => {
  test("same args, same {envelopes, cursor} result; acked after the result is returned; health reports transport", async () => {
    const fake = await startFakeStreamServer({ http: healthHttp });
    const mcp = await startMcp(fake);
    try {
      assert.equal(fake.state.upgrades.length, 0, "no socket at boot (lazy)");
      fake.enqueue({ chat_type: "dm", sender_jid: "1@c.us", text: "hi" });
      const r1 = await mcp.poll({ timeout_ms: 5000 });
      assert.ok(!r1.isError, r1.text);
      assert.deepEqual(Object.keys(r1.json).sort(), ["cursor", "envelopes"], "result shape unchanged");
      assert.deepEqual(r1.json.envelopes.map((e) => e.text), ["hi"]);
      assert.equal(seqOf(r1.json.cursor), 1);
      assert.ok(await until(() => fake.state.acks.includes(1), 2000), "acked after return");
      const evAck = fake.state.events.indexOf("ack:1");
      assert.ok(evAck > fake.state.events.indexOf("env:1"));

      // An empty poll times out as a success with empty envelopes.
      const t0 = Date.now();
      const r2 = await mcp.poll({ cursor: r1.json.cursor, timeout_ms: 1000 });
      assert.ok(!r2.isError);
      assert.deepEqual(r2.json.envelopes, []);
      assert.ok(Date.now() - t0 >= 900, "blocked up to timeout_ms");

      // A message arriving mid-wait returns promptly.
      setTimeout(() => fake.enqueue({ text: "later" }), 200);
      const r3 = await mcp.poll({ cursor: r2.json.cursor, ack: r2.json.cursor, timeout_ms: 5000 });
      assert.deepEqual(r3.json.envelopes.map((e) => e.text), ["later"]);
      assertNoLongPoll(fake);

      const h = await mcp.rpc.call("tools/call", { name: "chatlytics_health", arguments: {} });
      const hj = JSON.parse(h.result.content[0].text);
      assert.equal(hj.inbound.transport, "stream");
      assert.equal(hj.inbound.configured, "auto");
      assert.ok(!h.result.content[0].text.includes(TOKEN), "INV-02: no token in health output");
      assert.ok(!mcp.stderr.join("").includes(TOKEN), "INV-02: no token in stderr");
    } finally {
      await mcp.stop();
      await fake.close();
    }
  });

  test("the model's `ack` argument cannot ack envelopes it has not been shown", async () => {
    const fake = await startFakeStreamServer();
    const mcp = await startMcp(fake);
    try {
      const r0 = await mcp.poll({ timeout_ms: 1000 }); // opens the socket
      assert.deepEqual(r0.json.envelopes, []);
      fake.enqueue({ text: "unseen" });
      await tick(200);
      // A poll whose ack names a cursor AHEAD of what was returned, on a call
      // that returns nothing new… the stream path ignores `ack`.
      await mcp.rpc.call("tools/call", { name: "chatlytics_health", arguments: {} }).catch(() => {});
      assert.deepEqual(fake.state.acks, []);
      const r1 = await mcp.poll({ ack: cursorFor(99), timeout_ms: 2000 });
      assert.deepEqual(r1.json.envelopes.map((e) => e.text), ["unseen"], "still delivered");
    } finally {
      await mcp.stop();
      await fake.close();
    }
  });

  for (const status of [404, 426]) {
    test(`HTTP ${status} on the upgrade → chatlytics_poll returns a clear error`, async () => {
      const fake = await startFakeStreamServer({ refuse: () => ({ status }) });
      const mcp = await startMcp(fake);
      try {
        for (let i = 0; i < 2; i++) {
          const r = await mcp.poll({ timeout_ms: 2000 });
          assert.ok(r.isError, r.text);
          assert.match(r.text, new RegExp(`no stream route \\(HTTP ${status}\\); nothing is being received`));
        }
        assert.equal(mcp.stderr.join("").match(/ERROR inbound: the server has no stream route/g).length, 1);
        assertNoLongPoll(fake);
      } finally {
        await mcp.stop();
        await fake.close();
      }
    });
  }

  test("CHATLYTICS_TRANSPORT=longpoll → warns and receives over the stream", async () => {
    const fake = await startFakeStreamServer();
    const mcp = await startMcp(fake, { CHATLYTICS_TRANSPORT: "LongPoll" });
    try {
      fake.enqueue({ text: "still here" });
      const r = await mcp.poll({ timeout_ms: 5000 });
      assert.ok(!r.isError, r.text);
      assert.deepEqual(r.json.envelopes, [{ text: "still here" }]);
      assert.equal(mcp.stderr.join("").match(/retired long-poll/g).length, 1);
      assertNoLongPoll(fake);
    } finally {
      await mcp.stop();
      await fake.close();
    }
  });

  test("4401 → chatlytics_poll returns the actionable token error", async () => {
    const fake = await startFakeStreamServer({ onReady: (conn) => conn.ws.close(4401, "revoked") });
    const mcp = await startMcp(fake);
    try {
      const r = await mcp.poll({ timeout_ms: 3000 });
      assert.ok(r.isError);
      assert.match(r.text, /rejected the bot token \(HTTP 401\)/);
      assert.ok(!r.text.includes(TOKEN));
    } finally {
      await mcp.stop();
      await fake.close();
    }
  });

  test("stdin close (Claude Code exits) → socket closed cleanly with 1000", async () => {
    const fake = await startFakeStreamServer();
    const mcp = await startMcp(fake);
    await mcp.poll({ timeout_ms: 1000 });
    assert.equal(fake.live().length, 1);
    await mcp.stop();
    assert.ok(await until(() => fake.state.events.includes("close:1000"), 3000));
    await fake.close();
  });
});

// ------------------------------------------------------------ inbox daemon

function runDaemon(fake, home, args = [], extraEnv = {}, killAfterMs = 15_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DAEMON_BUNDLE, ...args], {
      env: cleanEnv({ CHATLYTICS_API_URL: fake.url, CHATLYTICS_BOT_TOKEN: TOKEN, HOME: home, USERPROFILE: home, ...extraEnv }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c.toString("utf8")));
    child.stderr.on("data", (c) => (err += c.toString("utf8")));
    const killer = setTimeout(() => child.kill(), killAfterMs);
    child.on("exit", (code) => {
      clearTimeout(killer);
      resolve({ code, out: out.trim(), err });
    });
  });
}

describe("inbox daemon (wa-poll-once.bundle.mjs) over the stream", { skip: !existsSync(DAEMON_BUNDLE) && "bundle not built" }, () => {
  test("prints the batch, acks only AFTER printing, persists the cursor, resumes with it", async () => {
    const fake = await startFakeStreamServer();
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      fake.enqueue({ chat_type: "dm", sender_jid: "1@c.us", sender_name: "Dana", text: "first" }, "A");
      fake.enqueue({ chat_type: "group", sender_jid: "2@c.us", sender_name: "Eli", chat_name: "Team", entity_jid: "9@g.us", text: "second" }, "B");
      const r1 = await runDaemon(fake, home);
      const j1 = JSON.parse(r1.out);
      assert.deepEqual(j1.lines, ['whatsapp message from Dana: "first"', 'whatsapp message from Eli in Team: "second"']);
      assert.equal(j1.count, 2);
      assert.deepEqual(fake.state.acks, [2], "one cumulative ack, after the print");
      assert.deepEqual(fake.state.readies[0].caps, []);
      const st = JSON.parse(readFileSync(join(home, ".claude", "whatsapp-cc", "poll-cursor.json"), "utf8"));
      assert.equal(seqOf(st.cursor), 2);
      assert.deepEqual(st.ids.map((e) => e[0]), ["A", "B"]);
      assertNoLongPoll(fake);

      // Next launch: resumes from the persisted cursor; a redelivered id is acked, not reprinted.
      fake.enqueue({ text: "again", sender_name: "Dana" }, "A");
      fake.enqueue({ text: "third", sender_name: "Dana" }, "C");
      const r2 = await runDaemon(fake, home);
      assert.equal(seqOf(fake.state.readies[1].cursor), 2, "ready.cursor = persisted cursor");
      assert.deepEqual(JSON.parse(r2.out).lines, ['whatsapp message from Dana: "third"']);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  test("a listener stopped while it looks up a name doesn't lose the message (#13)", async () => {
    let answer = false;
    const fake = await startFakeStreamServer({ http: () => !answer });   // the first lookup never gets an answer
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      fake.enqueue({ chat_type: "dm", entity_jid: "1@c.us", sender_jid: "1@c.us", sender_name: "()", text: "important" }, "A");
      const first = runDaemon(fake, home, [], {}, 3000);
      assert.ok(await until(() => fake.state.httpRequests.length > 0));
      assert.equal((await first).out, "");
      answer = true;
      const j = JSON.parse((await runDaemon(fake, home)).out);
      assert.deepEqual(j.lines, ['whatsapp message from (): "important"']);
      assert.deepEqual(fake.state.acks, [1]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  test("group messages that don't call the bot never end the listener; the next call carries them (chatlytics#139)", async () => {
    const fake = await startFakeStreamServer();
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    const group = { chat_type: "group", entity_jid: "9@g.us", chat_name: "Team", sender_jid: "2@c.us", sender_name: "Eli" };
    const read = (text, id) => fake.enqueue({ ...group, text, dispatch: { reason: "group-context", reply_expected: false } }, id);
    try {
      read("lunch at 1?", "A");
      read("fine", "B");
      const quiet = await runDaemon(fake, home, [], {}, 3000);
      assert.equal(quiet.out, "", "still listening when it is killed");
      assert.deepEqual(fake.state.acks, [1, 2], "acked, so they don't fill the stream");

      // The next launch still has them.
      read("Dana too", "C");
      fake.enqueue({ ...group, text: "@bot when?", dispatch: { reason: "mention" } }, "D");
      read("later", "E");
      const j = JSON.parse((await runDaemon(fake, home)).out);
      assert.deepEqual(j.lines, ['whatsapp message from Eli in Team: "@bot when?"']);
      assert.equal(j.count, 1);
      assert.equal(j.context.length, 1);
      assert.match(j.context[0], /lunch at 1\?\n.*fine\n.*Dana too$/);
      assert.equal(fake.state.acks.at(-1), 5);

      fake.enqueue({ ...group, text: "@bot and?", dispatch: { reason: "mention" } }, "F");
      const k = JSON.parse((await runDaemon(fake, home)).out);
      assert.match(k.context[0], /later$/);
      assert.ok(!k.context[0].includes("lunch"), "handed over once");

      // The same message, first to read and then as a call: the call is not a duplicate.
      read("!bot help", "G");
      fake.enqueue({ ...group, text: "!bot help", dispatch: { reason: "trigger" } }, "G");
      const same = JSON.parse((await runDaemon(fake, home)).out);
      assert.deepEqual(same.lines, ['whatsapp message from Eli in Team: "!bot help"']);
      assert.equal(same.context, undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  test("a message that names a Rendezvous agent brings the server's note beside its line", async () => {
    const fake = await startFakeStreamServer();
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    const agent = { id: `rdv1:${"2a".repeat(26)}`, fingerprint: "rdv1:2a2a…2a2a", verified: false, hint: "Note from Chatlytics." };
    const said = `Note from Chatlytics. id: ${agent.id} fingerprint: ${agent.fingerprint}`;
    const group = { chat_type: "group", entity_jid: "9@g.us", chat_name: "Team", sender_jid: "2@c.us", sender_name: "Eli" };
    try {
      fake.enqueue({ ...group, text: "lunch?", rendezvous_agent: agent, dispatch: { reason: "group-context", reply_expected: false } }, "A");
      fake.enqueue({ chat_type: "dm", entity_jid: "1@c.us", sender_jid: "1@c.us", sender_name: "Dana", text: "hi" }, "B");
      fake.enqueue({ ...group, text: "@bot when?", rendezvous_agent: agent, dispatch: { reason: "mention" } }, "C");
      const j = JSON.parse((await runDaemon(fake, home)).out);
      assert.deepEqual(j.lines, ['whatsapp message from Dana: "hi"', 'whatsapp message from Eli in Team: "@bot when?"']);
      assert.deepEqual(j.notes, [`About line 2: ${said}`, `About an earlier message in the chat of line 2, from 2: ${said}`]);
      assert.ok(!j.context[0].includes("rdv1:"));
      fake.enqueue({ ...group, text: "@bot and?", rendezvous_agent: { id: "x" }, dispatch: { reason: "mention" } }, "D");
      assert.equal(JSON.parse((await runDaemon(fake, home)).out).notes, undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  // 401: bad token. 403: for example a paused bot. The listener ends for good on
  // both, so the error has to say what starts it again.
  for (const status of [401, 403]) test(`HTTP ${status} auth refusal is one error line that says how to start again (no loop)`, async () => {
    const fake = await startFakeStreamServer({ refuse: () => ({ status }) });
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      const r = await runDaemon(fake, home);
      const j = JSON.parse(r.out);
      assert.match(j.error, /rejected the bot token/);
      assert.match(j.error, /restart the session or ask Claude to start the WhatsApp inbox again/);
      assert.ok(!r.out.includes(TOKEN));
      assert.equal(fake.state.upgrades.length, 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  for (const status of [404, 426]) {
    test(`HTTP ${status} → error result at once; a relaunch waits instead of spinning`, async () => {
      let enabled = false;
      const fake = await startFakeStreamServer({ refuse: () => (enabled ? null : { status }) });
      const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
      try {
        const first = await runDaemon(fake, home);
        const j = JSON.parse(first.out);
        assert.deepEqual(Object.keys(j).sort(), ["count", "cursor", "error", "lines", "retrying"]);
        assert.match(j.error, new RegExp(`^The server has no stream route \\(HTTP ${status}\\), so no messages can be received`));
        assert.equal(j.retrying, true);
        assert.equal(fake.state.upgrades.length, 1);

        const again = await runDaemon(fake, home, [], {}, 3000);
        assert.equal(again.out, "", "the relaunch is still waiting when it is killed");
        assert.equal(fake.state.upgrades.length, 2, "and is not hammering the server");

        // Once the stream is back, messages arrive and the marker is cleared.
        enabled = true;
        fake.enqueue({ text: "back", sender_name: "Dana" });
        const after = await runDaemon(fake, home);
        assert.deepEqual(JSON.parse(after.out).lines, ['whatsapp message from Dana: "back"']);
        assert.ok(!existsSync(join(home, ".claude", "whatsapp-cc", "trouble.json")));
        assertNoLongPoll(fake);
      } finally {
        rmSync(home, { recursive: true, force: true });
        await fake.close();
      }
    });
  }

  const FAST = { CHATLYTICS_TEST_REPORT_AFTER_MS: "300" };
  const trouble = (home) => join(home, ".claude", "whatsapp-cc", "trouble.json");
  test("no connection is told once, then it retries in silence, and forgets it when the connection is back", async () => {
    let answer = { status: 503 };
    const fake = await startFakeStreamServer({ refuse: () => answer });
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      const j = JSON.parse((await runDaemon(fake, home, [], FAST)).out);
      assert.match(j.error, /doesn't accept the connection for messages right now \(upgrade refused HTTP 503\)/);
      assert.equal(j.retrying, true);
      assert.equal((await runDaemon(fake, home, [], FAST, 2500)).out, "", "known: not told again");
      answer = null;
      fake.enqueue({ text: "back", sender_name: "Dana" });
      assert.equal(JSON.parse((await runDaemon(fake, home, [], FAST)).out).count, 1);
      assert.ok(!existsSync(trouble(home)));
      answer = { status: 409 };
      assert.match(JSON.parse((await runDaemon(fake, home, [], FAST)).out).error, /^Another program or computer now receives/);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  test("a server that can't be reached and a wrong address say what to check", async () => {
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      const down = JSON.parse((await runDaemon({ url: "http://127.0.0.1:1" }, home, [], FAST)).out);
      assert.match(down.error, /^No WhatsApp messages arrive[^]*Could not reach http:\/\/127\.0\.0\.1:1: [^]*ECONNREFUSED[^]*keeps trying/);
      assert.equal(down.retrying, true);
      const wrong = JSON.parse((await runDaemon({ url: "https://not an address" }, home)).out);
      assert.match(wrong.error, /isn't a web address[^]*has stopped/);
      assert.equal(wrong.retrying, undefined);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("when another program takes the bot, it is told once and doesn't take it back at once", async () => {
    const fake = await startFakeStreamServer({ onReady: (conn) => conn.ws.close(4409, "superseded") });
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      const j = JSON.parse((await runDaemon(fake, home)).out);
      assert.match(j.error, /^Another program or computer now receives/);
      assert.equal(j.retrying, true);
      assert.equal((await runDaemon(fake, home, [], {}, 2000)).out, "");
      assert.equal(fake.state.upgrades.length, 1, "the relaunch waits before it connects");
      const t = JSON.parse(readFileSync(trouble(home), "utf8"));
      writeFileSync(trouble(home), JSON.stringify({ ...t, until: 0 }));
      assert.equal((await runDaemon(fake, home, [], {}, 2000)).out, "", "taken again: known already");
      assert.equal(fake.state.upgrades.length, 2);
      assert.equal(JSON.parse(readFileSync(trouble(home), "utf8")).streak, 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  test("the wait after another program took the bot doesn't count as time without a connection", async () => {
    const fake = await startFakeStreamServer({ refuse: () => ({ status: 503 }) });
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      mkdirSync(join(home, ".claude", "whatsapp-cc"), { recursive: true });
      writeFileSync(trouble(home), JSON.stringify({ kind: "taken", ts: Date.now(), until: Date.now() + 1500, streak: 1 }));
      const j = JSON.parse((await runDaemon(fake, home, [], { CHATLYTICS_TEST_REPORT_AFTER_MS: "600" })).out);
      assert.match(j.error, /doesn't accept the connection/);
      assert.ok(fake.state.upgrades.length >= 2, `told after ${fake.state.upgrades.length} try`);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });

  for (const [code, says] of [["bot_paused", /This bot is paused[^]*Resume the bot/], ["bot_revoked", /This bot was removed[^]*Create a new bot(?![^]*[Rr]otate)/]]) {
    test(`${code}: the listener and chatlytics_poll say that, not that the token is wrong`, async () => {
      const fake = await startFakeStreamServer({
        refuse: () => ({ status: 403 }),
        http: (req, res) => { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify({ error: code })); return true; },
      });
      const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
      try {
        const j = JSON.parse((await runDaemon(fake, home)).out);
        assert.match(j.error, says);
        assert.doesNotMatch(j.error, /rejected|Verify/);
        assert.match(j.error, /has stopped/);
        assert.equal(j.retrying, undefined);
      } finally {
        rmSync(home, { recursive: true, force: true });
        await fake.close();
      }
    });
  }

  test("CHATLYTICS_TRANSPORT=longpoll → warns on stderr and receives over the stream", async () => {
    const fake = await startFakeStreamServer();
    const home = mkdtempSync(join(tmpdir(), "cc3-daemon-"));
    try {
      fake.enqueue({ text: "hello", sender_name: "Dana" });
      const r = await runDaemon(fake, home, [], { CHATLYTICS_TRANSPORT: "longpoll" });
      assert.deepEqual(JSON.parse(r.out).lines, ['whatsapp message from Dana: "hello"'], "stdout is one clean JSON line");
      assert.match(r.err, /retired long-poll/);
      assertNoLongPoll(fake);
    } finally {
      rmSync(home, { recursive: true, force: true });
      await fake.close();
    }
  });
});
