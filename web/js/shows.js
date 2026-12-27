/**
 * The shows hosted from this browser. The station never lists shows to anyone:
 * this list, kept here and nowhere else, is the only way back to a show, because
 * it has the token that its recordings ask for.
 */

const SHOWS_KEY = 'openstudio-shows';
const KEEP_SHOWS_MS = 7 * 24 * 3600 * 1000; // as long as the station keeps recordings

/** Those whose recordings the station still keeps, newest first: { roomId, token, peerId, startedAt } */
export function loadShows() {
  try {
    const shows = JSON.parse(localStorage.getItem(SHOWS_KEY));
    return shows.filter(({ startedAt }) => startedAt > Date.now() - KEEP_SHOWS_MS);
  } catch {
    return [];
  }
}

export function saveShow(show) {
  const shows = loadShows();
  const known = shows.find(({ roomId }) => roomId === show.roomId);
  write([
    { ...show, startedAt: known?.startedAt || show.startedAt },
    ...shows.filter(({ roomId }) => roomId !== show.roomId)
  ]);
}

/** Delete the recordings of everyone, and the unpublished episodes made from them, for good. */
export async function deleteShow({ roomId, token }) {
  const response = await fetch(`/api/takes/${roomId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` }
  }).catch(() => null);
  if (!response?.ok) {
    const { error } = await response?.json().catch(() => ({})) ?? {};
    throw new Error(error || 'The show could not be deleted. Try again in a moment.');
  }
  write(loadShows().filter((show) => show.roomId !== roomId));
}

function write(shows) {
  try {
    localStorage.setItem(SHOWS_KEY, JSON.stringify(shows));
  } catch { /* private mode: past shows are only reachable until this tab closes */ }
}
