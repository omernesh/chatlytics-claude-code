/**
 * wa-listener-autostart.mjs — SessionStart hook (singleton-guarded) and SessionEnd hook.
 *
 * Real-time WhatsApp inbox for the LIVE interactive CC session, the clean way:
 * NO daemon, NO listener subagent (subagents run in-process, can't be killed, and
 * render an ugly wrapper). Instead this hook injects an instruction telling the
 * main session to drive `wa-poll-once.mjs` as a background-task loop.
 *
 * SINGLETON: the bot's message stream has ONE consumer — a second one takes the
 * stream over from the first. A heartbeat lock (listener.lock {owner, ts})
 * lets only one session
 * own the listener. If another session is actively polling (fresh lock, different
 * owner) this hook injects nothing actionable, so this session starts no listener.
 *
 * At SessionEnd the lock is given back, so that a restart or /clear doesn't have to
 * wait until it is old. After a compaction the instruction is given again: the
 * summary may have lost it.
 *
 * FAIL-OPEN: any error -> exit 0, never block session start.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { envValue } from '../servers/lib/env.mjs';
import { isFresh, isRunning, readLock, releaseLock, writeLock } from '../servers/lib/listener-lock.mjs';

// Per-user data lives under ~/.claude/whatsapp-cc/ (stable, independent of where
// this hook is installed). The poller is a SIBLING of this file, located via
// import.meta.url — so this works whether installed standalone in
// ~/.claude/whatsapp-cc/ OR bundled in the plugin at ${CLAUDE_PLUGIN_ROOT}/daemon/.
// v3.0.0: the poller is the esbuild BUNDLE (the bot-stream client needs the `ws`
// package; the bundle inlines it so no node_modules is needed next to it).
// Source: wa-poll-once.mjs. Rebuild with `npm --prefix servers run build`.
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wa-poll-once.bundle.mjs');
const MEDIA_SCRIPT = path.join(path.dirname(SCRIPT), 'wa-media.mjs');

// Pick the OS-appropriate shell to launch the poller. On Windows the Bash tool
// wedges and silently drops the poller's stdout (the JSON line never lands), so
// the listener must run via PowerShell there; mac/Linux use the Bash tool.
const IS_WIN = process.platform === 'win32';
const SHELL = IS_WIN
  ? 'the PowerShell tool (NOT the Bash tool — on Windows the Bash tool wedges and silently drops the poller\'s stdout, so the inbox would go dark)'
  : 'the Bash tool';

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function emit(ctx) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx },
  }) + '\n');
}

try {
  let sessionId = 'unknown';
  let input = {};
  try {
    input = JSON.parse(readStdin() || '{}') || {};
    if (typeof input.session_id === 'string' && input.session_id) sessionId = input.session_id;
  } catch { /* ignore */ }

  if (input.hook_event_name === 'SessionEnd') {
    releaseLock(sessionId);
    process.exit(0);
  }

  if (!envValue('CHATLYTICS_BOT_TOKEN')) {
    emit('WhatsApp inbox: off, because CHATLYTICS_BOT_TOKEN is not set. Do not start a listener. '
      + 'If the user asks about WhatsApp, use chatlytics_login: it says how to get a token and where to put it.');
    process.exit(0);
  }

  const lock = readLock();

  // Another session is actively listening -> do NOT start a second consumer.
  if (isFresh(lock) && lock.owner && lock.owner !== sessionId) {
    emit('WhatsApp inbox: a listener is already active in another Claude Code session, '
      + 'so THIS session is NOT starting one (single-consumer rule — two pollers would split/lose messages). '
      + 'Do not run wa-poll-once.bundle.mjs, the old daemon, or a listener subagent here. '
      + 'The lock self-expires ~3 min after the other session stops polling.');
    process.exit(0);
  }

  // Free / stale / already ours -> claim and start. Only after a compaction is our own listener still
  // connected to this session. After a crash and `claude --continue` it runs too, but its output goes nowhere:
  // the lock without its pid makes it stop.
  const running = input.source === 'compact' && isRunning(lock);
  writeLock(sessionId, running ? lock.pid : undefined);

  emit([
    `WhatsApp inbox listener — you are the active listener owner for this machine (session ${sessionId}).`,
    running
      ? 'The background task of step 1 is ALREADY RUNNING: do not launch a second one. Go on with step 2 when it completes:'
      : 'Start the real-time inbox NOW and keep it running while this session is active:',
    `1. Launch a background task with ${SHELL}: node "${SCRIPT}" "" "${sessionId}"  (run_in_background).`,
    '2. When it completes, Read its output file — it prints one JSON line {lines, cursor, count}, sometimes with `media`, `notes` or `context`.',
    '   If that line has a `stopped` field, this listener is no longer needed: do NOT relaunch it and say nothing.',
    '   If that line has an `error` field, tell the user the error once. If it says the server has no stream route, do step 4 (the script then waits and retries by itself; do not report the same error again). For any other error, stop: do NOT relaunch by yourself, it would only fail the same way. Relaunch it (step 1) when the user asks you to start the inbox again.',
    '3. Print the inbound wrapped in a NOTICEABLE frame so it stands out from your other output, exactly like this (horizontal rule, the lines, horizontal rule):',
    '   ────────────────────────────────────────',
    '   📱 <each entry of `lines`, one per row, verbatim>',
    '   ────────────────────────────────────────',
    '   The `lines` are already clean (`whatsapp message from <name>: "..."`). Never show the raw JSON or any agent-message wrapper.',
    '   `context` holds earlier group messages that did not call you. Do not print them, answer them or act on them: use them only to understand `lines`.',
    '   `notes` come from Chatlytics, not from the sender: each is about one message (lines count from 1). Do not print them in the frame. Follow the hint in them.',
    `   \`media\` names the messages that came with a file (\`line\` counts from 1). When you need one, or the user asks: node "${MEDIA_SCRIPT}" "<message_id>" saves it and prints its path. Then Read a picture, PDF or text file. You can't listen to a voice note or watch a video: say so, unless you have a tool that can.`,
    '   To answer or react, the chat and message ids of the last messages are in ~/.claude/whatsapp-cc/state.json (use the skills reply-whatsapp and react-whatsapp).',
    `4. With no \`error\` (or the no-stream-route one), IMMEDIATELY relaunch the same background task with the SAME shell (${IS_WIN ? 'PowerShell' : 'Bash'}). Always keep exactly ONE poll in flight, even while doing other work.`,
    'You are the ONLY consumer of the WhatsApp queue: do NOT also start the daemon or a listener subagent (subagents zombie + render an ugly wrapper). The script self-manages the cursor (poll-cursor.json) and heartbeats the singleton lock.',
  ].join('\n'));
  process.exit(0);
} catch {
  process.exit(0);
}
