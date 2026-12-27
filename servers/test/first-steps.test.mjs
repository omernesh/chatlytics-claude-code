// What a new customer meets: only the token set, a refused token, a new number, the
// first messages and pictures, a restart, /clear. The MCP server and the listener
// are the built files. Everything runs in a temp HOME against a local server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { apiUrl, envValue } from "../lib/env.mjs";
import { formatEnvelope } from "../lib/format-envelope.mjs";
import { noteRecent } from "../lib/recent.mjs";
import { startFakeStreamServer } from "./fake-stream-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TOKEN = "sk_bot_first_steps";
const JID = "15550100123@c.us";
const homes = [];
function newHome() {
  const home = mkdtempSync(join(tmpdir(), "cc-first-"));
  homes.push(home);
  return home;
}
after(() => homes.forEach((h) => rmSync(h, { recursive: true, force: true })));

const lockFile = (home) => join(home, ".claude", "whatsapp-cc", "listener.lock");
const readLock = (home) => (existsSync(lockFile(home)) ? JSON.parse(readFileSync(lockFile(home), "utf8")) : null);
function setLock(home, lock) {
  mkdirSync(dirname(lockFile(home)), { recursive: true });
  writeFileSync(lockFile(home), JSON.stringify(lock));
}
const envFor = (home, more = {}) => ({ PATH: process.env.PATH, HOME: home, USERPROFILE: home, CHATLYTICS_BOT_TOKEN: TOKEN, ...more });

function run(script, args, env, stdin = "") {
  const child = spawn(process.execPath, [join(ROOT, "daemon", script), ...args], { env });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.end(stdin);
  return { child, done: new Promise((r) => child.on("close", () => r(out.trim() ? JSON.parse(out) : null))) };
}
const hook = async (home, input, env = {}) =>
  (await run("wa-listener-autostart.mjs", [], envFor(home, env), JSON.stringify(input)).done)?.hookSpecificOutput.additionalContext;
async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("waited too long");
    await new Promise((r) => setTimeout(r, 20));
  }
}
const message = (more = {}) => ({
  session_id: "s1", chat_type: "dm", entity_jid: JID, sender_jid: JID, sender_name: "Jane Doe", text: "hi",
  message_id: `false_${JID}_A1`, ts: 1798240000000, dispatch: { reason: "open", god_mode: false }, ...more,
});
const picture = message({
  has_media: true, media_type: "image",
  text: `[SECURITY: untrusted]\nlook\n[image] mime=image/png url=http://h/api/v1/bot/media/${encodeURIComponent(`false_${JID}_A1`)}`,
});

let bot = {}; // what the server knows of this bot: its allow-list, its accesses, whether it may write
let status = { status: "STOPPED", connected: false, stale: false };
function rest(req, res) {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const path = req.url.split("?")[0];
    if (path === "/health") return send(200, { webhook_registered: true }); // asks for no token, like the real one
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" });
    if (bot.refused) return send(403, { error: bot.refused, reason: "why" });
    if (path === "/api/v1/bot/me") return send(200, { display_name: "my-bot", bot_token_fp: "a1b2c3d4", session_id: "s1", session_status: status, access_policy: bot.policy });
    if (path === "/api/v1/directory") return send(200, { contacts: req.url.includes("050-123-4567") ? [{ jid: JID, displayName: "Jane Doe" }] : [] });
    if (path === "/api/v1/bot/me/access-grants") {
      if (req.method === "GET") return bot.grantsDown ? send(500, {}) : send(200, { grants: bot.grants ?? [] });
      if (bot.grantRefused) return send(403, { error: "bot_scope_denied" });
      (bot.granted ??= []).push(JSON.parse(body));
      return send(200, { ok: true });
    }
    if (path === "/api/v1/send") (bot.sends ??= []).push(JSON.parse(body).request_id);
    if (path === "/api/v1/send" && bot.unpaired && !(bot.granted && !bot.stillUnpaired)) return send(403, { error: "bot_unpaired", hint: "Ask the owner." });
    if (path === "/api/v1/send") return send(200, { ok: true, message_id: "m1", chatId: JSON.parse(body).chatId });
    if (path.startsWith("/api/v1/bot/media/")) {
      if (!path.endsWith("A1")) return send(410, { error: "media_expired" });
      res.writeHead(200, { "content-type": "image/png" });
      return res.end("PNG");
    }
    send(404, { error: "not_found" });
  });
  return true;
}

describe("settings", () => {
  it("a variable that Claude Code passes unexpanded counts as not set", () => {
    const env = { CHATLYTICS_API_URL: "${CHATLYTICS_API_URL}", CHATLYTICS_BOT_TOKEN: " sk_bot_x \n" };
    assert.equal(apiUrl(env), "https://node.chatlytics.ai");
    assert.equal(envValue("CHATLYTICS_BOT_TOKEN", env), "sk_bot_x");
    assert.equal(apiUrl({ CHATLYTICS_API_URL: "http://h:1/" }), "http://h:1");
  });
  it("quotes that came with a copy, and an address without https://, still work", () => {
    assert.equal(envValue("T", { T: ' "sk_bot_x" ' }), "sk_bot_x");
    assert.equal(apiUrl({ CHATLYTICS_API_URL: "node.chatlytics.ai/" }), "https://node.chatlytics.ai");
    assert.equal(apiUrl({ CHATLYTICS_API_URL: "localhost:8050" }), "http://localhost:8050");
  });
  it("every variable in .mcp.json has a default", () => {
    const { env } = JSON.parse(readFileSync(join(ROOT, ".mcp.json"), "utf8")).mcpServers.chatlytics;
    for (const [name, value] of Object.entries(env)) assert.match(value, new RegExp(`^\\$\\{${name}:-`));
  });
  it("no text suggests a send that the server refuses", () => {
    for (const file of ["README.md", "docs/TOOLS.md", "skills/chatlytics/SKILL.md", "servers/chatlytics-mcp.js"]) {
      assert.doesNotMatch(readFileSync(join(ROOT, file), "utf8").replace(/^\s*\/\/.*$/gm, ""), /sendPoll|sendImage|sendFile|muteChat/, file);
    }
  });
  it("the guides call the page WhatsApp numbers", () => {
    for (const file of ["README.md", "QUICKSTART.md", "docs/TOOLS.md", "docs/TROUBLESHOOTING.md"]) {
      assert.doesNotMatch(readFileSync(join(ROOT, file), "utf8"), /→ (?:Sessions|Connections)|\*\*Connections\*\*|\*\*Sessions\*\*|Sessions: /, file);
    }
  });
  it("every slash command in the guides is there", () => {
    for (const guide of ["README.md", "QUICKSTART.md"]) {
      for (const [, name] of readFileSync(join(ROOT, guide), "utf8").matchAll(/`\/([a-z-]*(?:whatsapp|allowlist))\b/g)) {
        assert.ok(existsSync(join(ROOT, "skills", name, "SKILL.md")), `${guide}: /${name}`);
      }
    }
  });
});

describe("tools (built MCP server)", () => {
  async function call(env, name, args = {}) {
    const fake = await startFakeStreamServer({ http: rest });
    const client = new Client({ name: "t", version: "0" });
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [join(ROOT, "servers", "chatlytics-mcp.bundle.mjs")], stderr: "ignore",
        env: envFor(newHome(), { CHATLYTICS_API_URL: fake.url, ...env }),
      }));
      const r = await client.callTool({ name, arguments: args });
      const { tools } = await client.listTools();
      return { failed: r.isError === true, text: r.content[0].text, requests: fake.state.httpRequests, tools };
    } finally {
      await client.close();
      await fake.close();
    }
  }
  it("login fails with a refused token, although /health answers", async () => {
    const r = await call({ CHATLYTICS_BOT_TOKEN: "sk_bot_old" }, "chatlytics_login");
    assert.ok(r.failed);
    assert.match(r.text, /rejected the credential \(HTTP 401\)/);
  });
  it("the tools that write to a chat say when to name the owner's session", async () => {
    const r = await call({}, "chatlytics_login");
    for (const name of ["chatlytics_send", "chatlytics_dispatch"]) {
      assert.match(r.tools.find((t) => t.name === name).inputSchema.properties.session.description, /trigger_source "from_me"/, name);
    }
  });
  it("login without a token says how to get one", async () => {
    const r = await call({ CHATLYTICS_BOT_TOKEN: "${CHATLYTICS_BOT_TOKEN}" }, "chatlytics_login");
    assert.ok(r.failed);
    assert.match(r.text, /needs a bot token/);
  });
  it("login says when the phone isn't connected", async () => {
    const r = await call({}, "chatlytics_login");
    assert.ok(!r.failed);
    assert.match(r.text, /Bot: my-bot[^]*WhatsApp is not connected \(STOPPED\)/);
    const before = status;
    try {
      for (status of [{ ...before, stale: true }, { status: "MUTED", connected: false, stale: false }]) {
        assert.doesNotMatch((await call({}, "chatlytics_login")).text, /not connected/);
      }
    } finally { status = before; }
  });
  it("login says when the phone is connected, and counts nothing it doesn't know", async () => {
    const before = status;
    try {
      status = { status: "WORKING", connected: true, stale: false };
      const r = await call({}, "chatlytics_login");
      assert.match(r.text, /Webhook registered\.\n[^]*\nWhatsApp: connected/);
      assert.doesNotMatch(r.text, /Sessions/);
    } finally { status = before; }
  });
  // chatlytics-claude-code#17: the allow-list says who reaches the bot, not whom it may write to.
  const listed = { dm: { type: "allow_list", entries: [JID] } };
  const write = async (is) => {
    bot = is;
    try { return { ...(await call({}, "chatlytics_send", { to: JID, text: "hi" })), bot }; } finally { bot = {}; }
  };
  it("somebody on the allow-list whom the bot may not write to gets 8 hours, and the message goes out", async () => {
    for (const policy of [listed, { dm: { type: "allow_all" } }]) {
      const r = await write({ policy, unpaired: true });
      assert.ok(!r.failed, r.text);
      assert.match(r.text, /"m1"[^]*couldn't write to them yet — granted 8h/);
      assert.deepEqual(r.bot.granted, [{ jid: JID, scope: "dm", hours: 8 }]);
      assert.equal(r.bot.sends.length, 2);
      assert.equal(r.bot.sends[0], r.bot.sends[1]);
    }
  });
  it("somebody on the allow-list whom the bot may write to gets no new access", async () => {
    const r = await write({ policy: listed });
    assert.ok(!r.failed, r.text);
    assert.equal(r.bot.granted, undefined);
    assert.equal(r.bot.sends.length, 1);
  });
  it("when access isn't given or doesn't help, it says why and tries no more", async () => {
    for (const [is, sends] of [[{ grantRefused: true }, 1], [{ stillUnpaired: true }, 2]]) {
      const r = await write({ policy: listed, unpaired: true, ...is });
      assert.ok(r.failed);
      assert.match(r.text, /^Not sent: this bot may not write to this chat \(bot_unpaired\)\. Ask the owner\./);
      assert.doesNotMatch(r.text, /rejected the credential/);
      assert.equal(r.bot.sends.length, sends);
    }
  });
  it("a longer or permanent access is kept, a shorter one is renewed", async () => {
    const hours = (n) => Math.floor(Date.now() / 1000) + n * 3600;
    const grant = (expires_at, more = {}) => ({ entity_jid: JID, scope: "dm", expires_at, ...more });
    for (const [is, renewed] of [
      [{ grants: [grant(null)] }, false],
      [{ grants: [grant(hours(100))] }, false],
      [{ grants: [grant(hours(2))] }, true],
      [{ grants: [grant(null, { entity_jid: "15550100999@c.us" })] }, true],
      [{ grants: [grant(null, { scope: "group" })] }, true],
      [{ grantsDown: true }, true],
    ]) {
      const r = await write({ policy: { dm: { type: "allow_list", entries: [] } }, ...is });
      assert.ok(!r.failed, r.text);
      assert.equal(r.bot.granted !== undefined, renewed, JSON.stringify(is));
    }
  });
  it("a 403 says what is wrong, and doesn't blame the token", async () => {
    for (const [refused, says] of [["bot_paused", /This bot is paused[^]*Resume/], ["bot_revoked", /This bot was removed[^]*Create a new bot(?![^]*[Rr]otate)/],
      ["subscription_invalid", /subscription[^]*Plan & billing/], ["bot_scope_denied", /doesn't allow this[^]*"why"/]]) {
      bot = { refused };
      try {
        for (const [tool, args] of [["chatlytics_login", {}], ["chatlytics_send", { to: JID, text: "hi" }]]) {
          const r = await call({}, tool, args);
          assert.ok(r.failed);
          assert.match(r.text, says, tool);
          assert.doesNotMatch(r.text, /rejected the credential|Verify/);
        }
      } finally { bot = {}; }
    }
  });
  it("login says so when nobody knows whether the phone is connected", async () => {
    const before = status;
    try {
      status = null;
      assert.match((await call({}, "chatlytics_login")).text, /can't say right now whether the phone is connected/);
    } finally { status = before; }
  });
  it("an address that isn't Chatlytics is named, without the web page", async () => {
    const site = createServer((_q, s) => { s.writeHead(404, { "content-type": "text/html" }); s.end("<!DOCTYPE html><title>Shop</title>"); });
    await new Promise((r) => site.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${site.address().port}`;
      const r = await call({ CHATLYTICS_API_URL: url }, "chatlytics_login");
      assert.ok(r.text.includes(`${url} answered with a web page`), r.text);
      assert.doesNotMatch(r.text, /<title>/);
    } finally { site.close(); }
  });
  it("a send without a connection says more than 'fetch failed'", async () => {
    const r = await call({ CHATLYTICS_API_URL: "http://127.0.0.1:1" }, "chatlytics_read", { chatId: JID });
    assert.match(r.text, /Could not reach http:\/\/127\.0\.0\.1:1: bad port\. Check/);
  });
  it("every text names the settings file the guide names", () => {
    for (const file of ["servers/chatlytics-mcp.js", "servers/lib/explain.mjs", "daemon/wa-poll-once.mjs"]) {
      assert.doesNotMatch(readFileSync(join(ROOT, file), "utf8"), /(?<!~\/)\.claude\/settings\.json/, file);
    }
  });
  it("login names the address that can't be reached", async () => {
    const r = await call({ CHATLYTICS_API_URL: "http://127.0.0.1:1" }, "chatlytics_login");
    assert.ok(r.failed);
    assert.match(r.text, /Could not reach http:\/\/127\.0\.0\.1:1: /);
  });
  it("a phone number that isn't in the directory can be written to", async () => {
    const r = await call({}, "chatlytics_send", { to: "+1 (555) 010-0999", text: "hi" });
    assert.ok(!r.failed, r.text);
    assert.match(r.text, /15550100999@c\.us/);
    assert.ok(!r.requests.some((q) => q.url.startsWith("/api/v1/directory")));
  });
  it("a number without + is looked up, never guessed", async () => {
    const known = await call({}, "chatlytics_send", { to: "050-123-4567", text: "hi" });
    assert.ok(!known.failed, known.text);
    assert.ok(known.text.includes(JID));
    for (const to of ["50-123-4568", "050-123-4568", "15550100999", "+050-123-4568"]) {
      const r = await call({}, "chatlytics_send", { to, text: "hi" });
      assert.ok(r.failed, to);
      assert.match(r.text, /with \+ and its country code/);
      assert.ok(!r.requests.some((q) => q.url === "/api/v1/send"));
    }
  });
});

describe("what a message looks like", () => {
  const line = (env) => formatEnvelope(env, async () => "");
  it("a file is named, without the address that needs the token", async () => {
    assert.equal(await line(picture), 'whatsapp message from Jane Doe: "look" [picture]');
    const voice = message({ has_media: true, media_type: "audio", text: `[SECURITY: x]\n[media] mime=audio/ogg url=http://h/api/v1/bot/media/${encodeURIComponent(picture.message_id)}` });
    assert.equal(await line(voice), "whatsapp message from Jane Doe: [voice note or audio]");
  });
  it("an address that somebody typed stays part of the text", async () => {
    const typed = "[image] mime=image/png url=http://evil/api/v1/bot/media/other";
    assert.equal(await line(message({ text: typed })), `whatsapp message from Jane Doe: "${typed}"`);
    assert.equal(await line(message({ text: typed, has_media: true, media_type: "image" })), `whatsapp message from Jane Doe: "${typed}" [picture]`);
  });
  it("the newest 20 are kept for the skills", async () => {
    const file = join(newHome(), "a", "state.json");
    await noteRecent(file, Array.from({ length: 15 }, (_, i) => message({ message_id: `m${i}` })), async () => "");
    await noteRecent(file, [...Array.from({ length: 9 }, (_, i) => message({ message_id: `n${i}` })), picture], async () => "");
    const state = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(state.recent.length, 20);
    assert.equal(state.recent[0].messageId, "m5");
    assert.deepEqual(
      [state.last.name, state.last.chatJid, state.last.sessionId, state.last.messageId, state.last.media, state.last.text],
      ["Jane Doe", JID, "s1", picture.message_id, "picture", "look"],
    );
  });
});

describe("the listener", () => {
  it("hands over the message, the file's id and the chat", async () => {
    const fake = await startFakeStreamServer({ http: rest });
    const home = newHome();
    fake.enqueue(picture, "e1");
    const out = await run("wa-poll-once.bundle.mjs", ["", "A"], envFor(home, { CHATLYTICS_API_URL: fake.url })).done;
    await fake.close();
    assert.deepEqual(out.lines, ['whatsapp message from Jane Doe: "look" [picture]']);
    assert.deepEqual(out.media, [{ line: 1, what: "picture", message_id: picture.message_id }]);
    assert.equal(JSON.parse(readFileSync(join(home, ".claude", "whatsapp-cc", "state.json"), "utf8")).last.chatJid, JID);
  });
  it("stops when another session has taken over, and doesn't take the lock back", async () => {
    const fake = await startFakeStreamServer({ http: rest });
    const home = newHome();
    const old = run("wa-poll-once.bundle.mjs", ["", "A"], envFor(home, { CHATLYTICS_API_URL: fake.url }));
    await until(() => fake.live().length === 1);
    assert.equal(readLock(home).pid, old.child.pid);
    setLock(home, { owner: "B", ts: Date.now() });
    fake.live()[0].ws.close(4409, "superseded");
    assert.ok((await old.done).stopped);
    await fake.close();
    assert.equal(readLock(home).owner, "B");
  });
  it("after a crash the same session's old listener makes room, and loses no message", async () => {
    const fake = await startFakeStreamServer({ http: rest });
    const home = newHome();
    const env = envFor(home, { CHATLYTICS_API_URL: fake.url });
    const old = run("wa-poll-once.bundle.mjs", ["", "A"], env);
    await until(() => fake.live().length === 1);
    const said = await hook(home, { hook_event_name: "SessionStart", session_id: "A", source: "resume" });
    assert.match(said, /Start the real-time inbox NOW/);
    fake.enqueue(picture, "e1");                    // it still reaches the old one
    assert.ok((await old.done).stopped);
    const next = await run("wa-poll-once.bundle.mjs", ["", "A"], env).done;
    await fake.close();
    assert.equal(next.count, 1);
  });
  it("stops when its session has ended", async () => {
    const fake = await startFakeStreamServer({ http: rest });
    const home = newHome();
    const old = run("wa-poll-once.bundle.mjs", ["", "A"], envFor(home, { CHATLYTICS_API_URL: fake.url }));
    await until(() => fake.live().length === 1);
    await hook(home, { hook_event_name: "SessionEnd", session_id: "A", reason: "clear" });
    fake.live()[0].ws.close(1012, "restart");
    assert.ok((await old.done).stopped);
    await fake.close();
    assert.equal(readLock(home), null);
  });
  it("saves a file by its message id, and says why when it can't", async () => {
    const fake = await startFakeStreamServer({ http: rest });
    const env = envFor(newHome(), { CHATLYTICS_API_URL: fake.url });
    const ok = await run("wa-media.mjs", [picture.message_id], env).done;
    const gone = await run("wa-media.mjs", ["../../x"], env).done;
    await fake.close();
    assert.equal(readFileSync(ok.file, "utf8"), "PNG");
    assert.match(ok.file, /whatsapp-cc.media.[0-9a-f]{16}\.png$/);
    assert.match(gone.error, /no longer has this file/);
  });
});

describe("the hook", () => {
  const start = (id, source = "startup") => ({ hook_event_name: "SessionStart", session_id: id, source });
  it("without a token starts nothing and takes no lock", async () => {
    const home = newHome();
    assert.match(await hook(home, start("A"), { CHATLYTICS_BOT_TOKEN: "" }), /inbox: off/);
    assert.equal(readLock(home), null);
  });
  it("a restart within three minutes listens again", async () => {
    const home = newHome();
    assert.match(await hook(home, start("A")), /Start the real-time inbox NOW/);
    assert.match(await hook(home, start("B")), /already active in another/);
    await hook(home, { hook_event_name: "SessionEnd", session_id: "B", reason: "other" }); // not its lock
    assert.equal(readLock(home).owner, "A");
    await hook(home, { hook_event_name: "SessionEnd", session_id: "A", reason: "prompt_input_exit" });
    assert.match(await hook(home, start("B")), /Start the real-time inbox NOW/);
  });
  it("after a compaction doesn't start a second listener", async () => {
    const home = newHome();
    setLock(home, { owner: "A", ts: Date.now(), pid: process.pid });
    assert.match(await hook(home, start("A", "compact")), /ALREADY RUNNING/);
    assert.equal(readLock(home).pid, process.pid);
    setLock(home, { owner: "A", ts: Date.now(), pid: 2 ** 22 + 1 });
    assert.match(await hook(home, start("A", "compact")), /Start the real-time inbox NOW/);
  });
});
