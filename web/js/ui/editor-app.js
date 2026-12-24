/**
 * Shipped Episode Editor Entry Point (web/edit.html?id=<episode>#token=<token>).
 * Takes #token out of the address bar and, when it works, keeps it in localStorage.
 */

import { createEditorApi } from './editor-api.js';
import { mountEditorApp } from './editor-mount.js';

const TOKEN_PREFIX = 'openstudio.episodeToken.';

const params = new URLSearchParams(location.search);
const episodeId = (params.get('id') || '').trim();

const api = createEditorApi();

function savedToken() {
  try {
    return localStorage.getItem(TOKEN_PREFIX + episodeId) || '';
  } catch {
    return ''; // private browsing
  }
}

/** A link only replaces the saved token once the station accepts it: anybody can make a link. */
async function findToken() {
  const saved = episodeId ? savedToken() : '';
  const linked = (new URLSearchParams(location.hash.slice(1)).get('token') || '').trim();
  if (!linked || !episodeId) return saved;
  history.replaceState(null, '', location.pathname + location.search);
  if (linked === saved) return saved;
  try {
    await api.getEpisode(episodeId, linked);
  } catch {
    if (saved) return saved;
  }
  try {
    localStorage.setItem(TOKEN_PREFIX + episodeId, linked);
  } catch {
    // Private browsing: keep it in memory for this visit
  }
  return linked;
}

const root = document.getElementById('editor-app');
if (root) {
  mountEditorApp({
    api,
    episodeId,
    token: await findToken(),
    root,
  });
}
