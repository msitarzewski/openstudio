/**
 * Pure data model & cut/silence/filler/chapter/undo logic for the Episode Editor.
 * Designed to stay O(log N) for lookup and instantaneous on 20,000+ word transcripts.
 */

const MERGE_EPSILON_S = 0.02;
const MIN_CUT_S = 0.04;
const FILLER_REGEX = /^(um+|uh+|uhm+|er+|erm+|ah+|hmm+|mm+)$/i;

export function normalizeCuts(cuts, duration = Infinity) {
  if (!Array.isArray(cuts) || cuts.length === 0) return [];
  const maxDur = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : Infinity;
  const cleaned = [];
  for (const raw of cuts) {
    if (!raw || typeof raw.start !== 'number' || typeof raw.end !== 'number') continue;
    const start = Math.max(0, Math.min(maxDur, raw.start));
    const end = Math.max(0, Math.min(maxDur, raw.end));
    if (end - start >= MIN_CUT_S) {
      cleaned.push({ start: roundTime(start), end: roundTime(end) });
    }
  }
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged = [];
  for (const cut of cleaned) {
    const prev = merged[merged.length - 1];
    if (prev && cut.start <= prev.end + MERGE_EPSILON_S) {
      if (cut.end > prev.end) prev.end = cut.end;
    } else {
      merged.push({ ...cut });
    }
  }
  return merged;
}

export function roundTime(sec) {
  return Math.round(sec * 1000) / 1000;
}

export function addCuts(existingCuts, addedCuts, duration) {
  return normalizeCuts([...(existingCuts || []), ...(addedCuts || [])], duration);
}

export function addCut(existingCuts, start, end, duration) {
  return addCuts(existingCuts, [{ start, end }], duration);
}

/**
 * Nudge the start or end edge of cut `index` (e.g. by +/- 0.02s = 20ms).
 * Keeps cut length >= MIN_CUT_S and returns normalized cuts + updated index.
 */
export function nudgeCut(existingCuts, index, { startDelta = 0, endDelta = 0 }, duration) {
  if (!Array.isArray(existingCuts) || index < 0 || index >= existingCuts.length) {
    return { cuts: existingCuts || [], index: -1 };
  }
  const maxDur = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : Infinity;
  const target = existingCuts[index];
  let nextStart = roundTime(Math.max(0, Math.min(maxDur, target.start + startDelta)));
  let nextEnd = roundTime(Math.max(0, Math.min(maxDur, target.end + endDelta)));

  if (nextEnd - nextStart < MIN_CUT_S) {
    if (startDelta !== 0) {
      nextStart = roundTime(Math.max(0, nextEnd - MIN_CUT_S));
    } else {
      nextEnd = roundTime(Math.min(maxDur, nextStart + MIN_CUT_S));
    }
  }

  const replaced = existingCuts.map((c, i) => (
    i === index ? { start: nextStart, end: nextEnd } : { ...c }
  ));
  const normalized = normalizeCuts(replaced, duration);
  const mid = (nextStart + nextEnd) * 0.5;
  const nextIndex = findCutIndexAt(normalized, mid);
  return { cuts: normalized, index: nextIndex };
}

export function formatPreciseTimecode(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '0:00.00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const whole = Math.floor(secs);
  const hundredths = String(Math.floor((secs - whole) * 100)).padStart(2, '0');
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(whole)}.${hundredths}`;
  return `${mins}:${pad(whole)}.${hundredths}`;
}

/**
 * Remove a cut that covers `time` (restoring the entire contiguous cut segment).
 */
export function restoreCutAt(cuts, time) {
  const idx = findCutIndexAt(cuts, time);
  if (idx === -1) return cuts;
  return cuts.filter((_, i) => i !== idx);
}

/**
 * Subtract a range [start, end] from existing cuts (restoring that slice).
 */
export function restoreRange(cuts, start, end, duration) {
  if (!Array.isArray(cuts) || cuts.length === 0) return [];
  const next = [];
  for (const cut of cuts) {
    if (cut.end <= start || cut.start >= end) {
      next.push({ ...cut });
    } else {
      if (cut.start < start) next.push({ start: cut.start, end: start });
      if (cut.end > end) next.push({ start: end, end: cut.end });
    }
  }
  return normalizeCuts(next, duration);
}

export function findCutIndexAt(cuts, time) {
  if (!Array.isArray(cuts) || cuts.length === 0) return -1;
  let lo = 0;
  let hi = cuts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cuts[mid];
    if (time < c.start - 0.005) {
      hi = mid - 1;
    } else if (time > c.end + 0.005) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

/**
 * O(log C) check whether a word is considered removed by cuts (midpoint inside cut).
 */
export function isWordCut(word, cuts) {
  if (!word || !cuts || cuts.length === 0) return false;
  const mid = (word.start + word.end) * 0.5;
  return findCutIndexAt(cuts, mid) !== -1;
}

/**
 * O(log N) binary search for active word at `time`.
 */
export function findWordIndexAtTime(words, time) {
  if (!Array.isArray(words) || words.length === 0) return -1;
  let lo = 0;
  let hi = words.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const w = words[mid];
    if (time < w.start) {
      hi = mid - 1;
    } else if (time > w.end) {
      best = mid;
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  // If we're slightly in a small pause right after a word, keep it only if within 0.25s
  if (best !== -1 && time - words[best].end <= 0.25) return best;
  return -1;
}

/**
 * Given a raw time in the uncut audio, return the next playable time
 * (if inside a cut or within lookahead of a cut, returns cut.end).
 */
export function findNextPlayableTime(time, cuts, lookahead = 0.04) {
  if (!Array.isArray(cuts) || cuts.length === 0) return null;
  let lo = 0;
  let hi = cuts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cuts[mid];
    if (time + lookahead < c.start) {
      hi = mid - 1;
    } else if (time >= c.end - 0.005) {
      lo = mid + 1;
    } else {
      return c.end;
    }
  }
  return null;
}

export function computeCutSeconds(cuts) {
  if (!Array.isArray(cuts)) return 0;
  let total = 0;
  for (const c of cuts) total += Math.max(0, c.end - c.start);
  return total;
}

export function computeEditedDuration(duration, cuts) {
  const dur = Number(duration) || 0;
  return Math.max(0, dur - computeCutSeconds(cuts));
}

export function normalizeChapters(chapters, duration = Infinity) {
  if (!Array.isArray(chapters)) return [];
  const maxDur = typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : Infinity;
  return chapters
    .filter((ch) => ch && typeof ch.at === 'number' && Number.isFinite(ch.at))
    .map((ch) => ({
      at: roundTime(Math.max(0, Math.min(maxDur, ch.at))),
      title: String(ch.title || '').trim() || 'Untitled chapter',
    }))
    .sort((a, b) => a.at - b.at);
}

/**
 * Preview filler-word removals ("um", "uh", etc.) not already cut.
 */
export function previewFillerCuts(words, existingCuts, duration) {
  if (!Array.isArray(words) || words.length === 0) {
    return { count: 0, savedSeconds: 0, newCuts: [] };
  }
  const newCuts = [];
  for (const word of words) {
    if (isWordCut(word, existingCuts)) continue;
    const bare = String(word.text || '').replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, '');
    if (FILLER_REGEX.test(bare)) {
      newCuts.push({ start: word.start, end: word.end });
    }
  }
  const before = computeCutSeconds(existingCuts);
  const merged = addCuts(existingCuts, newCuts, duration);
  const savedSeconds = Math.max(0, computeCutSeconds(merged) - before);
  return { count: newCuts.length, savedSeconds, newCuts };
}

/**
 * Preview shortening long pauses (> threshold) down to a natural breath (`keep`).
 */
export function previewLongPauseCuts(silences, existingCuts, duration, { threshold = 1.6, keep = 0.65 } = {}) {
  if (!Array.isArray(silences) || silences.length === 0) {
    return { count: 0, savedSeconds: 0, newCuts: [] };
  }
  const pad = keep * 0.5;
  const newCuts = [];
  for (const s of silences) {
    if (!s || typeof s.start !== 'number' || typeof s.end !== 'number') continue;
    const len = s.end - s.start;
    if (len < threshold) continue;
    const cutStart = roundTime(s.start + pad);
    const cutEnd = roundTime(s.end - pad);
    if (cutEnd - cutStart < 0.2) continue;
    // Skip if already fully covered by an existing cut
    const existingIdx = findCutIndexAt(existingCuts, (cutStart + cutEnd) * 0.5);
    if (existingIdx !== -1 && existingCuts[existingIdx].start <= cutStart && existingCuts[existingIdx].end >= cutEnd) {
      continue;
    }
    newCuts.push({ start: cutStart, end: cutEnd });
  }
  const before = computeCutSeconds(existingCuts);
  const merged = addCuts(existingCuts, newCuts, duration);
  const savedSeconds = Math.max(0, computeCutSeconds(merged) - before);
  return { count: newCuts.length, savedSeconds, newCuts };
}

export function formatTimecode(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (hrs > 0) return `${hrs}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

export function formatShortSeconds(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '0s';
  if (seconds < 60) return `${seconds.toFixed(1).replace(/\.0$/, '')}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/**
 * Snapshot Undo/Redo history stack.
 */
export function createHistory(maxSteps = 100) {
  const undoStack = [];
  const redoStack = [];

  function clone(snap) {
    return {
      title: snap.title,
      description: snap.description,
      author: snap.author,
      source: snap.source,
      cuts: (snap.cuts || []).map((c) => ({ start: c.start, end: c.end })),
      chapters: (snap.chapters || []).map((ch) => ({ at: ch.at, title: ch.title })),
    };
  }

  return {
    push(snapshot) {
      undoStack.push(clone(snapshot));
      if (undoStack.length > maxSteps) undoStack.shift();
      redoStack.length = 0;
    },
    undo(currentSnapshot) {
      if (undoStack.length === 0) return null;
      redoStack.push(clone(currentSnapshot));
      return undoStack.pop();
    },
    redo(currentSnapshot) {
      if (redoStack.length === 0) return null;
      undoStack.push(clone(currentSnapshot));
      return redoStack.pop();
    },
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    clear() {
      undoStack.length = 0;
      redoStack.length = 0;
    },
  };
}
