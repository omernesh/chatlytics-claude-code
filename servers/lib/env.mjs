/**
 * A setting from the environment, or '' when it isn't set. Claude Code passes a
 * variable that isn't set as the literal text `${NAME}` when a plugin's .mcp.json
 * names it without a default, so that counts as not set too.
 * Quotes around the value are part of a copy, not of the value.
 */
export function envValue(name, env = process.env) {
  const value = (env[name] ?? '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
  return /^\$\{[^}]*\}$/.test(value) ? '' : value;
}

export const DEFAULT_API_URL = 'https://node.chatlytics.ai';

export function apiUrl(env = process.env) {
  const url = (envValue('CHATLYTICS_API_URL', env) || DEFAULT_API_URL).replace(/\/+$/, '');
  // Somebody who types only the name of the server means https.
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) return url;
  return (/^(localhost|127\.|\[::1\])/i.test(url) ? 'http://' : 'https://') + url;
}
