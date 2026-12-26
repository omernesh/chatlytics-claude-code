/**
 * ~/.claude/whatsapp-cc/listener.lock: which Claude Code session listens. A bot has
 * one consumer, so a second listener would take the stream from the first.
 * { owner: <session id>, ts: <last sign of life>, pid?: <the running listener> }
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export const STATE_DIR = path.join(os.homedir(), '.claude', 'whatsapp-cc');
const LOCK_FILE = path.join(STATE_DIR, 'listener.lock');
const FRESH_MS = 180000; // tolerates the time between two runs of the listener

export function readLock() {
  try {
    const lock = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    return lock && typeof lock === 'object' ? lock : null;
  } catch { return null; }
}

export const isFresh = (lock) => typeof lock?.ts === 'number' && Date.now() - lock.ts < FRESH_MS;

export function writeLock(owner, pid) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({ owner, ts: Date.now(), ...(pid ? { pid } : {}) }));
  } catch { /* fail-open */ }
}

/** The session has ended: the next one must not wait until the lock is old. */
export function releaseLock(owner) {
  if (readLock()?.owner !== owner) return;
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch { /* fail-open */ }
}

export function isRunning(lock) {
  if (!Number.isInteger(lock?.pid) || !isFresh(lock)) return false;
  try { process.kill(lock.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
