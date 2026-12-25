/**
 * A setting from the environment, or '' when it isn't set. Claude Code passes a
 * variable that isn't set as the literal text `${NAME}` when a plugin's .mcp.json
 * names it without a default, so that counts as not set too.
 */
export function envValue(name, env = process.env) {
  const value = (env[name] ?? '').trim();
  return /^\$\{[^}]*\}$/.test(value) ? '' : value;
}

export const DEFAULT_API_URL = 'https://node.chatlytics.ai';

export function apiUrl(env = process.env) {
  return (envValue('CHATLYTICS_API_URL', env) || DEFAULT_API_URL).replace(/\/+$/, '');
}
