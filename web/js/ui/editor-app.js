/**
 * Shipped Episode Editor Entry Point (web/edit.html?id=<episode>#token=<token>).
 * Immediately moves #token into localStorage and cleans the URL address bar.
 */

import { createEditorApi } from './editor-api.js';
import { mountEditorApp } from './editor-mount.js';

const TOKEN_PREFIX = 'openstudio.episodeToken.';

const params = new URLSearchParams(location.search);
const episodeId = (params.get('id') || '').trim();

let token = '';
if (location.hash) {
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const hashToken = (hashParams.get('token') || '').trim();
  if (hashToken && episodeId) {
    token = hashToken;
    try {
      localStorage.setItem(TOKEN_PREFIX + episodeId, token);
    } catch {
      // Private browsing fallback: keep in memory for this session
    }
    history.replaceState(null, '', location.pathname + location.search);
  }
}

if (!token && episodeId) {
  try {
    token = localStorage.getItem(TOKEN_PREFIX + episodeId) || '';
  } catch {
    token = '';
  }
}

const root = document.getElementById('editor-app');
if (root) {
  mountEditorApp({
    api: createEditorApi(),
    episodeId,
    token,
    root,
  });
}
