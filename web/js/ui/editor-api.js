/**
 * Episode Editor API Client.
 * Single small module containing every HTTP request to /api/episodes/*.
 */

async function readErrorMessage(res, fallback) {
  try {
    const data = await res.json();
    if (data && typeof data.message === 'string' && data.message.trim()) return data.message.trim();
    if (data && typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  } catch {
    // Non-JSON error body
  }
  if (res.status === 401 || res.status === 403) {
    return 'Access denied. Check your link or station key and try again.';
  }
  if (res.status === 404) {
    return 'This episode could not be found on the station.';
  }
  return fallback;
}

async function requestJson(url, options, fallbackError) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', ...options });
  } catch {
    const err = new Error('Could not reach the station. Your edits are kept safely in this browser.');
    err.offline = true;
    throw err;
  }
  if (!res.ok) {
    const message = await readErrorMessage(res, fallbackError);
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export function createEditorApi(baseOrigin = '') {
  const base = String(baseOrigin || '').replace(/\/+$/, '');
  const enc = (id) => encodeURIComponent(id);

  function authHeaders(token, extra = {}) {
    return {
      Authorization: `Bearer ${token}`,
      ...extra,
    };
  }

  return {
    getEpisode(id, token) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}`,
        { method: 'GET', headers: authHeaders(token) },
        'Could not load this episode.'
      );
    },

    patchEpisode(id, token, patch) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}`,
        {
          method: 'PATCH',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(patch),
        },
        'Could not save your changes.'
      );
    },

    renderEpisode(id, token) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}/render`,
        { method: 'POST', headers: authHeaders(token) },
        'Could not start finishing this episode.'
      );
    },

    publishEpisode(id, token, stationKey) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}/publish`,
        {
          method: 'POST',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ stationKey }),
        },
        'Could not publish this episode.'
      );
    },

    unpublishEpisode(id, token, stationKey) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}/publish`,
        {
          method: 'DELETE',
          headers: authHeaders(token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ stationKey }),
        },
        'Could not remove this episode from the feed.'
      );
    },

    suggestNotes(id, token, { signal } = {}) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}/notes`,
        { method: 'POST', headers: authHeaders(token), signal },
        'Could not generate suggestions right now.'
      );
    },

    deleteEpisode(id, token) {
      return requestJson(
        `${base}/api/episodes/${enc(id)}`,
        { method: 'DELETE', headers: authHeaders(token) },
        'Could not delete this episode.'
      );
    },

    audioUrl(id, token) {
      return `${base}/api/episodes/${enc(id)}/audio?token=${encodeURIComponent(token)}`;
    },

    /** The finished MP3. The token stays out of the address, which people copy and browsers keep. */
    async downloadFile(id, token) {
      const res = await fetch(`${base}/api/episodes/${enc(id)}/file`, { headers: authHeaders(token) });
      if (!res.ok) throw new Error(await readErrorMessage(res, 'Could not download this episode.'));
      return res.blob();
    },
  };
}
