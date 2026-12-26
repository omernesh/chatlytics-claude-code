import { test } from "node:test";
import assert from "node:assert/strict";
import { keyedSend, TOTAL_BUDGET_MS } from "../lib/keyed-send.mjs";

const answered = (status, data) => Object.assign(new Error(`HTTP ${status}: ${JSON.stringify(data)}`), { status, data });
const timeout = () => new Error("The operation was aborted due to timeout");

/** Fake server: `post` answers the send, `states` the lookups in turn (the last one repeats). */
function run({ post, states = [], requestId, sendTakes = 0 }) {
  const calls = [];
  let t = 0;
  const call = async (method, path, body) => {
    calls.push({ method, path, body, at: t });
    if (method === "POST") { t += sendTakes; return post(); }
    const s = states.length > 1 ? states.shift() : states[0];
    if (s instanceof Error || s === undefined) throw s ?? new Error("down");
    return typeof s === "string" ? { status: s } : s;
  };
  return keyedSend({ call, body: { chatId: "1@c.us", text: "hi" }, requestId, now: () => t, sleep: async (ms) => { t += ms; } })
    .then((r) => ({ ...r, calls, id: calls[0].body.request_id, took: t }));
}
const lost = () => { throw timeout(); };

test("a send carries a new id, shown in the result; the body is unchanged", async () => {
  const a = await run({ post: () => ({ success: true }) });
  const b = await run({ post: () => ({ success: true }) });
  assert.match(a.id, /^cc-[0-9a-f-]{36}$/);
  assert.notEqual(a.id, b.id);
  assert.ok(a.text.includes(a.id));
  assert.equal(a.isError, false);
  assert.deepEqual(a.calls[0].body, { chatId: "1@c.us", text: "hi", request_id: a.id });
  assert.equal(a.calls.length, 1);
});

test("the caller's id is used, and a replay says nothing was sent again", async () => {
  const r = await run({ requestId: " my-1 ", post: () => ({ success: true, idempotent_replay: true }) });
  assert.equal(r.id, "my-1");
  assert.match(r.text, /Already sent earlier/);
});

test("lost answer: the server's record decides, and the send is posted once", async () => {
  for (const [state, isError, says] of [
    [{ status: "sent", outcome: { message_id: "m1" } }, false, /^Sent\..*m1/s],
    [{ status: "partial", outcome: { partial: true, chunks: 3, chunks_sent: 1, message_ids: ["m1"] } }, true, /^Only part.*1 of 3 parts.*Read the chat.*m1/s],
    ["not_found", true, /^Not delivered/],
    ["unknown", true, /^Delivery unknown.*Don't send it again/],
  ]) {
    const r = await run({ post: lost, states: [state] });
    assert.equal(r.isError, isError, JSON.stringify(state));
    assert.match(r.text, says);
    assert.equal(r.calls.filter((c) => c.method === "POST").length, 1);
    assert.equal(r.calls[1].path, `/api/v1/send/${r.id}`);
  }
});

test("still running: waits, then reports the result", async () => {
  const r = await run({ post: lost, states: ["in_progress", new Error("blip"), { status: "sent" }] });
  assert.match(r.text, /^Sent\./);
  assert.equal(r.calls.length, 4);
});

test("still running at the end: not a failure, names the id, stays within the budget", async () => {
  const r = await run({ post: lost, states: ["in_progress"], sendTakes: 40_000 });
  assert.equal(r.isError, false);
  assert.match(r.text, /^Still sending/);
  assert.ok(r.text.includes(r.id));
  assert.ok(r.took <= TOTAL_BUDGET_MS && TOTAL_BUDGET_MS < 60_000);
});

test("no answer at all: unknown, never 'not delivered'", async () => {
  const r = await run({ post: lost, states: [new Error("down")], sendTakes: 40_000 });
  assert.equal(r.isError, true);
  assert.match(r.text, /^Delivery unknown/);
});

test("a gateway error without JSON and an in-progress twin are looked up", async () => {
  for (const e of [answered(502, "<html>"), answered(524, ""), answered(409, { code: "idempotency_in_progress" })]) {
    const r = await run({ post: () => { throw e; }, states: ["sent"] });
    assert.match(r.text, /^Sent\./);
  }
});

test("a real refusal is passed on with the id, without a lookup", async () => {
  for (const e of [answered(403, { error: "bot_scope_denied" }), answered(429, { error: "rate_limited" }), answered(502, { code: "send_failed" })]) {
    const r = await run({ post: () => { throw e; } });
    assert.equal(r.isError, true);
    assert.ok(r.text.startsWith(e.message) && r.text.includes(r.id));
    assert.equal(r.calls.length, 1);
  }
  const u = await run({ post: () => { throw answered(502, { code: "send_outcome_unknown" }); } });
  assert.match(u.text, /Don't send it again under a new id/);
});

test("an id already used for another message: asks to leave it out", async () => {
  const r = await run({ requestId: "used", post: () => { throw answered(422, { code: "idempotency_key_reused" }); } });
  assert.match(r.text, /leave request_id out/);
});

test("part of a long message failed (207): not sent, and only the missing text is handed back (#2)", async () => {
  const r = await run({
    post: () => ({
      ok: false, partial: true, error: "partial_delivery", chunks: 3, chunks_sent: 1, chunks_remaining: 2,
      message_id: "m1", message_ids: ["m1"], remaining_chunks: ["second part\n\n", "third part"],
    }),
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /^Only part of the message was delivered \(1 of 3 parts\)\. Don't send the whole message again\./);
  assert.ok(r.text.includes("--- not delivered ---\nsecond part\n\nthird part\n--- end ---"));
  assert.ok(r.text.includes("m1"));
  // The old id would only replay this answer, so it isn't offered for the rest.
  assert.ok(!r.text.includes(r.id));
  assert.equal(r.calls.length, 1);
});

test("a later part timed out: it is kept apart from the missing text, with the advice to read the chat (#2)", async () => {
  const answer = (remaining_chunks) => ({
    ok: false, partial: true, error: "partial_delivery", chunks: 3, chunks_sent: 1, message_ids: ["m1"], unconfirmed_chunk: 2, remaining_chunks,
  });
  const r = await run({ post: () => answer(["second part\n\n", "third part"]) });
  assert.equal(r.isError, true);
  assert.match(r.text, /Part 2 may have arrived too\. Read the chat first\./);
  assert.ok(r.text.includes("--- part 2, may have arrived ---\nsecond part\n\n\n--- not delivered ---\nthird part\n--- end ---"));
  const last = await run({ post: () => answer(["last part"]) });
  assert.ok(last.text.includes("--- part 2, may have arrived ---\nlast part\n--- end ---"));
  assert.ok(!last.text.includes("not delivered ---"));
});

test("a replayed partial send no longer has the missing text: read the chat, never send it all (#2)", async () => {
  const r = await run({
    requestId: "p1",
    post: () => ({ ok: false, partial: true, error: "partial_delivery", chunks: 3, chunks_sent: 2, idempotent_replay: true }),
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /\(2 of 3 parts\)\. Don't send the whole message again\. Read the chat/);
  assert.ok(!r.text.includes("not delivered ---"));
});
