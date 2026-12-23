/**
 * Reads settings from .env in the project folder. Import this first: other
 * modules read process.env while they load. What is already set in the
 * environment wins, and lines are only read, never run.
 */

import fs from 'fs';

const file = new URL('../../.env', import.meta.url);

/** @returns {Object<string, string>} */
export function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(raw);
    values[key] = quoted ? quoted[2] : raw.replace(/(^|\s+)#.*$/, '');
  }
  return values;
}

if (fs.existsSync(file)) {
  for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(file, 'utf8')))) {
    if (process.env[key] === undefined && value !== '') process.env[key] = value;
  }
}
