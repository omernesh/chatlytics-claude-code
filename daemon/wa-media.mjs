/**
 * wa-media.mjs — save the file of one received message and print where it is.
 *
 * Usage: node wa-media.mjs "<message id>"
 * Prints one JSON line: {file, type, bytes} or {error}. The id is the one the
 * listener printed; the address is built here, never taken from a message.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { apiUrl, envValue } from '../servers/lib/env.mjs';
import { STATE_DIR } from '../servers/lib/listener-lock.mjs';

const DIR = path.join(STATE_DIR, 'media');
const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 100 * 1024 * 1024;
const EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'text/plain': 'txt', 'text/csv': 'csv',
};
const WHY = {
  401: 'the server refused CHATLYTICS_BOT_TOKEN',
  404: 'the server has no file for this message',
  410: 'WhatsApp no longer has this file; ask for it to be sent again',
  422: 'the server is set not to download this kind of file',
  502: 'the server could not get the file now; try again later',
};

async function main() {
  const id = (process.argv[2] || '').trim();
  const token = envValue('CHATLYTICS_BOT_TOKEN');
  if (!id) return { error: 'usage: wa-media.mjs "<message id>"' };
  if (!token) return { error: 'CHATLYTICS_BOT_TOKEN not set' };
  const res = await fetch(`${apiUrl()}/api/v1/bot/media/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}`, Connection: 'close' },
  });
  if (!res.ok) {
    await res.body?.cancel();
    return { error: WHY[res.status] ?? `the server answered HTTP ${res.status}` };
  }
  if (Number(res.headers.get('content-length')) > MAX_BYTES) {
    await res.body?.cancel();
    return { error: 'the file is larger than 100 MB' };
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(DIR)) {             // yesterday's
    try {
      const old = path.join(DIR, name);
      if (Date.now() - fs.statSync(old).mtimeMs > KEEP_MS) fs.rmSync(old, { force: true });
    } catch { /* leave it */ }
  }
  // Named by a hash: an id is text from outside and holds characters a file name can't have.
  const file = path.join(DIR, `${createHash('sha256').update(id).digest('hex').slice(0, 16)}.${EXT[type] ?? 'bin'}`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { file, type, bytes: bytes.length };
}

let out;
try { out = await main(); } catch (e) { out = { error: String(e?.message || e) }; }
console.log(JSON.stringify(out));
