/**
 * High-performance 20,000-word Transcript View for the Episode Editor.
 * - Paragraphs grouped by speaker with names and timestamps (textContent only, never innerHTML)
 * - Cross-speaker cut clarity: seamless contiguous cut runs, dimmed all-cut speaker turns,
 *   non-selectable speaker headers so drags across two speakers select only spoken words
 * - Touch-friendly selection on phones (fixed bottom thumb bar + touchend sync)
 * - Full keyboard-only editing: Find word (/), roving tabindex word cursor (Arrows),
 *   Shift+Arrows range selection, Delete/Backspace to cut, Enter to play/restore, C to add chapter
 */

import { clear, el, icon } from './dom.js';
import {
  findWordIndexAtTime,
  formatShortSeconds,
  formatTimecode,
  isWordCut,
} from './editor-model.js';

export function createTranscriptView({
  onPlayFrom,
  onCutRange,
  onRestoreAt,
  onAddChapter,
  onMakeClip,
  announce = () => {},
}) {
  // === FIND BAR (KEYBOARD-FIRST WORD SEARCH) ===
  const findInput = el('input', {
    id: 'transcript-find',
    type: 'search',
    className: 'input transcript-find-input',
    placeholder: 'Find a word (press /)',
    'aria-label': 'Find a word in transcript',
  });
  const findCountEl = el('span', { className: 'transcript-find-count', 'aria-live': 'polite' });
  const findPrevBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Previous match',
    text: 'Prev',
    disabled: true,
    onclick: () => stepFind(-1),
  });
  const findNextBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Next match',
    text: 'Next',
    disabled: true,
    onclick: () => stepFind(1),
  });
  const findJumpBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    'aria-label': 'Jump focus to matched word',
    text: 'Jump',
    disabled: true,
    onclick: () => focusCurrentMatch(),
  });

  const findCloseBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Close find',
    text: 'Done',
    onclick: () => closeFind(),
  });

  const findBar = el('div', { className: 'transcript-find-bar', hidden: true }, [
    el('div', { className: 'transcript-find-row' }, [
      findInput,
      findCountEl,
      findPrevBtn,
      findNextBtn,
      findJumpBtn,
      findCloseBtn,
    ]),
  ]);

  function closeFind() {
    findBar.hidden = true;
    clearMatchHighlight();
    if (findCursor >= 0 && findMatches.length > 0) {
      focusCurrentMatch();
    } else if (words.length > 0) {
      setRovingFocus(focusedWordIdx, { moveFocus: true });
    }
  }

  // === SELECTION ACTION BAR (STICKY DESKTOP / FIXED BOTTOM THUMB BAR ON PHONES) ===
  const selectionLabel = el('span', { className: 'transcript-sel-label' });
  const cutSelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-live',
  }, [icon('scissors'), el('span', { text: 'Cut selection' })]);
  const chapterSelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    text: 'Start a chapter here',
  });
  const clipSelBtn = el('button', { type: 'button', className: 'btn btn-sm', text: 'Make a video clip' });
  const playSelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Listen',
  });
  const clearSelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Clear',
  });

  const selectionBar = el('div', {
    className: 'transcript-sel-bar',
    role: 'region',
    'aria-label': 'Selected words actions',
    hidden: true,
  }, [
    selectionLabel,
    el('div', { className: 'transcript-sel-actions' }, [
      cutSelBtn,
      chapterSelBtn,
      clipSelBtn,
      playSelBtn,
      clearSelBtn,
    ]),
  ]);

  const bodyEl = el('div', {
    className: 'transcript-body',
    'aria-label': 'Episode transcript',
  });

  const container = el('section', { className: 'transcript-section' }, [
    findBar,
    selectionBar,
    bodyEl,
  ]);

  let words = [];
  let speakerNames = new Map();
  let wordSpans = [];
  let paraMeta = []; // [{ paraEl, removedTag, startIdx, endIdx }]
  let cutFlags = new Uint8Array(0);
  let activeWordIdx = -1;
  let focusedWordIdx = 0;
  let kbdAnchorIdx = null; // non-null during Shift+Arrow keyboard selection
  let kbdHighlightedRange = null; // { lo, hi }
  let renderedWordsRef = null;
  let renderedChaptersKey = '';
  let currentSelection = null; // null | { startIdx, endIdx, start, end }

  // Find state
  let findMatches = [];
  let findCursor = -1;
  let prevMatchSpan = null;

  function clearKbdHighlight() {
    if (!kbdHighlightedRange) return;
    for (let i = kbdHighlightedRange.lo; i <= kbdHighlightedRange.hi; i += 1) {
      wordSpans[i]?.classList.remove('is-kbd-selected');
    }
    kbdHighlightedRange = null;
  }

  function setKbdSelection(lo, hi) {
    clearKbdHighlight();
    const startWord = words[lo];
    const endWord = words[hi];
    if (!startWord || !endWord) return;
    for (let i = lo; i <= hi; i += 1) {
      wordSpans[i]?.classList.add('is-kbd-selected');
    }
    kbdHighlightedRange = { lo, hi };
    currentSelection = {
      startIdx: lo,
      endIdx: hi,
      start: startWord.start,
      end: endWord.end,
    };
    const count = hi - lo + 1;
    const dur = Math.max(0, endWord.end - startWord.start);
    const label = `${count} ${count === 1 ? 'word' : 'words'} selected (${formatShortSeconds(dur)})`;
    selectionLabel.textContent = label;
    selectionBar.hidden = false;
    announce(label);
  }

  function clearAllSelections() {
    currentSelection = null;
    kbdAnchorIdx = null;
    clearKbdHighlight();
    selectionBar.hidden = true;
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore
    }
  }

  function setRovingFocus(idx, { moveFocus = false, scroll = false } = {}) {
    if (words.length === 0) return;
    const clamped = Math.max(0, Math.min(words.length - 1, idx));
    const prevSpan = wordSpans[focusedWordIdx];
    if (prevSpan) prevSpan.tabIndex = -1;
    focusedWordIdx = clamped;
    const nextSpan = wordSpans[focusedWordIdx];
    if (nextSpan) {
      nextSpan.tabIndex = 0;
      if (moveFocus) nextSpan.focus({ preventScroll: !scroll });
      if (scroll) nextSpan.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // === FIND LOGIC ===
  function clearMatchHighlight() {
    if (prevMatchSpan) {
      prevMatchSpan.classList.remove('is-match');
      prevMatchSpan = null;
    }
  }

  function runFind() {
    clearMatchHighlight();
    const query = findInput.value.trim().toLowerCase();
    findMatches = [];
    findCursor = -1;
    if (!query || words.length === 0) {
      findCountEl.textContent = '';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
      findJumpBtn.disabled = true;
      return;
    }
    for (let i = 0; i < words.length; i += 1) {
      if (String(words[i].text || '').toLowerCase().includes(query)) {
        findMatches.push(i);
      }
    }
    if (findMatches.length === 0) {
      findCountEl.textContent = 'No match';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
      findJumpBtn.disabled = true;
      return;
    }
    findCursor = 0;
    findPrevBtn.disabled = false;
    findNextBtn.disabled = false;
    findJumpBtn.disabled = false;
    highlightCurrentMatch();
  }

  function highlightCurrentMatch() {
    clearMatchHighlight();
    if (findCursor < 0 || findCursor >= findMatches.length) return;
    const wordIdx = findMatches[findCursor];
    const span = wordSpans[wordIdx];
    findCountEl.textContent = `${findCursor + 1} of ${findMatches.length}`;
    if (span) {
      span.classList.add('is-match');
      prevMatchSpan = span;
      span.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setRovingFocus(wordIdx, { moveFocus: false });
    }
  }

  function stepFind(delta) {
    if (findMatches.length === 0) return;
    findCursor = (findCursor + delta + findMatches.length) % findMatches.length;
    highlightCurrentMatch();
  }

  function focusCurrentMatch() {
    if (findCursor < 0 || findCursor >= findMatches.length) return;
    const wordIdx = findMatches[findCursor];
    setRovingFocus(wordIdx, { moveFocus: true, scroll: true });
    const w = words[wordIdx];
    if (w) announce(`Focused word "${w.text}" at ${formatTimecode(w.start)}`);
  }

  findInput.addEventListener('input', () => runFind());
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (findMatches.length === 0) {
        runFind();
      } else if (e.shiftKey) {
        stepFind(-1);
      } else {
        stepFind(1);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFind();
    }
  });

  // === SELECTION BAR ACTIONS ===
  cutSelBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    const { start, end, endIdx } = currentSelection;
    clearAllSelections();
    onCutRange(start, end);
    setRovingFocus(Math.min(words.length - 1, endIdx + 1), { moveFocus: false });
  });

  chapterSelBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    const at = currentSelection.start;
    clearAllSelections();
    onAddChapter(at);
  });

  clipSelBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    const { start, end } = currentSelection;
    onMakeClip({ start, end });
  });

  playSelBtn.addEventListener('click', () => {
    if (!currentSelection) return;
    onPlayFrom(currentSelection.start);
  });

  clearSelBtn.addEventListener('click', () => clearAllSelections());

  function wordIndexFromNode(node) {
    let cur = node;
    while (cur && cur !== bodyEl) {
      if (cur instanceof Element && cur.classList.contains('w')) {
        const idx = Number(cur.dataset.i);
        return Number.isInteger(idx) ? idx : -1;
      }
      cur = cur.parentNode;
    }
    return -1;
  }

  function updateSelectionFromBrowser() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      if (!kbdHighlightedRange) {
        currentSelection = null;
        selectionBar.hidden = true;
      }
      return;
    }
    const range = sel.getRangeAt(0);
    if (!bodyEl.contains(range.commonAncestorContainer)) {
      if (!kbdHighlightedRange) {
        currentSelection = null;
        selectionBar.hidden = true;
      }
      return;
    }

    // Native browser selection supersedes keyboard selection
    clearKbdHighlight();
    kbdAnchorIdx = null;

    let startIdx = wordIndexFromNode(range.startContainer);
    let endIdx = wordIndexFromNode(range.endContainer);

    // Cross-paragraph / touch-handle fallback: scan only paragraphs that intersect range
    if (startIdx === -1 || endIdx === -1) {
      for (const p of paraMeta) {
        if (!range.intersectsNode(p.paraEl)) continue;
        for (let i = p.startIdx; i <= p.endIdx; i += 1) {
          const span = wordSpans[i];
          if (span && range.intersectsNode(span)) {
            if (startIdx === -1 || i < startIdx) startIdx = i;
            if (endIdx === -1 || i > endIdx) endIdx = i;
          }
        }
      }
    }

    if (startIdx === -1 || endIdx === -1) {
      currentSelection = null;
      selectionBar.hidden = true;
      return;
    }

    const lo = Math.min(startIdx, endIdx);
    const hi = Math.max(startIdx, endIdx);
    const startWord = words[lo];
    const endWord = words[hi];
    if (!startWord || !endWord) {
      currentSelection = null;
      selectionBar.hidden = true;
      return;
    }

    currentSelection = {
      startIdx: lo,
      endIdx: hi,
      start: startWord.start,
      end: endWord.end,
    };
    const wordCount = hi - lo + 1;
    const dur = Math.max(0, endWord.end - startWord.start);
    selectionLabel.textContent = `${wordCount} ${wordCount === 1 ? 'word' : 'words'} selected (${formatShortSeconds(dur)})`;
    selectionBar.hidden = false;
  }

  const onSelectionChange = () => updateSelectionFromBrowser();
  document.addEventListener('selectionchange', onSelectionChange);
  bodyEl.addEventListener('touchend', () => {
    setTimeout(() => updateSelectionFromBrowser(), 40);
  }, { passive: true });

  // Single delegated click listener for all 20,000+ words and paragraph buttons
  bodyEl.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;

    const chapterBtn = target.closest('[data-chapter-at]');
    if (chapterBtn) {
      const at = Number(chapterBtn.getAttribute('data-chapter-at'));
      if (Number.isFinite(at)) onAddChapter(at);
      return;
    }

    const wordEl = target.closest('.w');
    if (!wordEl) return;

    // If user just dragged a text selection, keep the selection instead of triggering click
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) return;

    const idx = Number(wordEl.dataset.i);
    const word = words[idx];
    if (!word) return;

    clearKbdHighlight();
    kbdAnchorIdx = null;
    setRovingFocus(idx, { moveFocus: false });

    if (cutFlags[idx] === 1) {
      onRestoreAt((word.start + word.end) * 0.5);
    } else {
      onPlayFrom(word.start);
    }
  });

  // Full keyboard navigation & editing directly on words
  bodyEl.addEventListener('keydown', (e) => {
    const target = e.target;
    if (!(target instanceof Element) || !target.classList.contains('w')) return;
    const idx = Number(target.dataset.i);
    if (!Number.isInteger(idx) || !words[idx]) return;

    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const nextIdx = Math.max(0, Math.min(words.length - 1, idx + delta));
      if (e.shiftKey) {
        if (kbdAnchorIdx === null) kbdAnchorIdx = idx;
        setRovingFocus(nextIdx, { moveFocus: true, scroll: true });
        setKbdSelection(Math.min(kbdAnchorIdx, nextIdx), Math.max(kbdAnchorIdx, nextIdx));
      } else {
        clearAllSelections();
        setRovingFocus(nextIdx, { moveFocus: true, scroll: true });
      }
      return;
    }

    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const pIdx = paraMeta.findIndex((p) => idx >= p.startIdx && idx <= p.endIdx);
      const nextPIdx = Math.max(0, Math.min(paraMeta.length - 1, pIdx + (e.key === 'ArrowDown' ? 1 : -1)));
      const nextWordIdx = paraMeta[nextPIdx]?.startIdx ?? idx;
      if (e.shiftKey) {
        if (kbdAnchorIdx === null) kbdAnchorIdx = idx;
        setRovingFocus(nextWordIdx, { moveFocus: true, scroll: true });
        setKbdSelection(Math.min(kbdAnchorIdx, nextWordIdx), Math.max(kbdAnchorIdx, nextWordIdx));
      } else {
        clearAllSelections();
        setRovingFocus(nextWordIdx, { moveFocus: true, scroll: true });
      }
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const w = words[idx];
      if (cutFlags[idx] === 1) {
        onRestoreAt((w.start + w.end) * 0.5);
      } else {
        onPlayFrom(w.start);
      }
      return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      if (currentSelection) {
        const { start, end, endIdx } = currentSelection;
        clearAllSelections();
        onCutRange(start, end);
        setRovingFocus(Math.min(words.length - 1, endIdx + 1), { moveFocus: true });
      } else {
        const w = words[idx];
        onCutRange(w.start, w.end);
        setRovingFocus(Math.min(words.length - 1, idx + 1), { moveFocus: true });
      }
      return;
    }

    if ((e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      onAddChapter(words[idx].start);
      return;
    }

    if (e.key === 'Escape' && currentSelection) {
      e.preventDefault();
      clearAllSelections();
    }
  });

  function buildParagraphs(episodeWords, speakers, chapters) {
    clear(bodyEl);
    clearMatchHighlight();
    clearAllSelections();
    words = episodeWords || [];
    speakerNames = new Map((speakers || []).map((s) => [s.id, `${s.name || 'Speaker'}${s.ai ? ' (AI voice)' : ''}`]));
    wordSpans = new Array(words.length);
    paraMeta = [];
    cutFlags = new Uint8Array(words.length);
    activeWordIdx = -1;
    focusedWordIdx = 0;

    if (words.length === 0) {
      findBar.hidden = true;
      bodyEl.appendChild(
        el('div', { className: 'transcript-empty' }, [
          el('p', { text: 'No spoken words were detected in this recording.' }),
        ])
      );
      return;
    }

    // Group consecutive words by speaker (break long monologues every ~120 words for readability)
    const groups = [];
    let current = null;
    for (let i = 0; i < words.length; i += 1) {
      const w = words[i];
      const speakerId = w.speaker || 'speaker';
      const pauseGap = current && i > 0 ? w.start - words[i - 1].end : 0;
      const shouldBreak = !current
        || current.speakerId !== speakerId
        || (current.endIdx - current.startIdx >= 110 && /[.!?]$/.test(words[i - 1].text || ''))
        || pauseGap > 4.0;
      if (shouldBreak) {
        current = { speakerId, startTime: w.start, startIdx: i, endIdx: i };
        groups.push(current);
      } else {
        current.endIdx = i;
      }
    }

    const sortedChapters = [...(chapters || [])].sort((a, b) => a.at - b.at);
    let nextChapterIdx = 0;

    const frag = document.createDocumentFragment();
    for (const group of groups) {
      while (nextChapterIdx < sortedChapters.length && sortedChapters[nextChapterIdx].at <= group.startTime + 0.5) {
        const ch = sortedChapters[nextChapterIdx];
        nextChapterIdx += 1;
        frag.appendChild(
          el('div', { className: 'transcript-chapter-marker' }, [
            el('span', { className: 'transcript-chapter-time', text: formatTimecode(ch.at) }),
            el('span', { className: 'transcript-chapter-title', text: ch.title || 'Chapter' }),
          ])
        );
      }

      const name = speakerNames.get(group.speakerId) || group.speakerId || 'Speaker';
      const paraText = el('p', { className: 'transcript-words' });

      for (let i = group.startIdx; i <= group.endIdx; i += 1) {
        const w = words[i];
        const span = document.createElement('span');
        span.className = 'w';
        span.dataset.i = String(i);
        span.tabIndex = i === 0 ? 0 : -1;
        span.textContent = w.text;
        wordSpans[i] = span;
        paraText.appendChild(span);
        if (i < group.endIdx) {
          paraText.appendChild(document.createTextNode(' '));
        }
      }

      const removedTag = el('span', {
        className: 'transcript-para-removed-tag',
        text: 'Removed',
        hidden: true,
      });

      const para = el('article', { className: 'transcript-para' }, [
        el('div', { className: 'transcript-para-head' }, [
          el('div', { className: 'transcript-speaker-meta' }, [
            el('span', { className: 'transcript-speaker', text: name }),
            el('span', { className: 'transcript-time', text: formatTimecode(group.startTime) }),
            removedTag,
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-sm transcript-chapter-btn',
            'data-chapter-at': String(group.startTime),
            'aria-label': `Start a chapter at ${formatTimecode(group.startTime)}`,
            text: '+ Chapter',
          }),
        ]),
        paraText,
      ]);

      paraMeta.push({
        paraEl: para,
        removedTag,
        startIdx: group.startIdx,
        endIdx: group.endIdx,
      });
      frag.appendChild(para);
    }

    while (nextChapterIdx < sortedChapters.length) {
      const ch = sortedChapters[nextChapterIdx];
      nextChapterIdx += 1;
      frag.appendChild(
        el('div', { className: 'transcript-chapter-marker' }, [
          el('span', { className: 'transcript-chapter-time', text: formatTimecode(ch.at) }),
          el('span', { className: 'transcript-chapter-title', text: ch.title || 'Chapter' }),
        ])
      );
    }

    bodyEl.appendChild(frag);
    if (findInput.value.trim()) runFind();
  }

  function syncCuts(cuts) {
    // 1. Update per-word cutFlags
    for (let i = 0; i < words.length; i += 1) {
      const nextCut = isWordCut(words[i], cuts) ? 1 : 0;
      if (nextCut !== cutFlags[i]) {
        cutFlags[i] = nextCut;
        const span = wordSpans[i];
        if (span) {
          span.classList.toggle('is-cut', nextCut === 1);
          if (nextCut === 1) {
            span.setAttribute('title', 'Removed — click or press Enter to bring back');
          } else {
            span.removeAttribute('title');
          }
        }
      }
    }

    // 2. Update per-paragraph all-cut visual state & contiguous cut run boundaries
    for (const p of paraMeta) {
      let cutInPara = 0;
      const total = p.endIdx - p.startIdx + 1;
      for (let i = p.startIdx; i <= p.endIdx; i += 1) {
        const span = wordSpans[i];
        if (!span) continue;
        const isCut = cutFlags[i] === 1;
        if (isCut) cutInPara += 1;
        const prevCut = i > p.startIdx && cutFlags[i - 1] === 1;
        const nextCut = i < p.endIdx && cutFlags[i + 1] === 1;
        span.classList.toggle('is-cut-start', isCut && !prevCut);
        span.classList.toggle('is-cut-end', isCut && !nextCut);
      }
      const allCut = total > 0 && cutInPara === total;
      p.paraEl.classList.toggle('is-all-cut', allCut);
      p.removedTag.hidden = !allCut;
    }
  }

  function renderUnavailable(mode, message) {
    clear(bodyEl);
    findBar.hidden = true;
    words = [];
    wordSpans = [];
    paraMeta = [];
    cutFlags = new Uint8Array(0);
    activeWordIdx = -1;
    renderedWordsRef = null;
    clearAllSelections();

    const title = mode === 'preparing'
      ? 'Writing the transcript\u2026'
      : 'Edit right from the waveform above';
    const desc = mode === 'preparing'
      ? 'Your transcript is being prepared. You can already listen, scrub, cut sections on the waveform, and add chapters.'
      : (message || 'Automatic transcripts are not turned on for this station. You can still do everything here: drag across the waveform above to cut sections, click anywhere to listen, add chapters, and publish your finished episode.');

    bodyEl.appendChild(
      el('div', { className: 'transcript-fallback' }, [
        el('h2', { className: 'transcript-fallback-title', text: title }),
        el('p', { className: 'transcript-fallback-copy', text: desc }),
      ])
    );
  }

  return {
    element: container,
    render(episode, cuts, chapters) {
      const transcriptState = episode.transcript || 'unavailable';
      if (transcriptState !== 'ready') {
        renderUnavailable(transcriptState, episode.message);
        return;
      }
      const nextChaptersKey = (chapters || []).map((c) => `${c.at}:${c.title}`).join('|');
      if (renderedWordsRef !== episode.words || renderedChaptersKey !== nextChaptersKey) {
        renderedWordsRef = episode.words;
        renderedChaptersKey = nextChaptersKey;
        buildParagraphs(episode.words, episode.speakers, chapters);
      }
      syncCuts(cuts);
    },
    setTime(sec, { isPlaying = false } = {}) {
      if (words.length === 0) return;
      const nextIdx = findWordIndexAtTime(words, sec);
      if (nextIdx === activeWordIdx) return;
      if (activeWordIdx !== -1 && wordSpans[activeWordIdx]) {
        wordSpans[activeWordIdx].classList.remove('is-active');
      }
      activeWordIdx = nextIdx;
      if (activeWordIdx !== -1 && wordSpans[activeWordIdx]) {
        const span = wordSpans[activeWordIdx];
        span.classList.add('is-active');
        if (isPlaying) {
          const rect = span.getBoundingClientRect();
          if (rect.top < 120 || rect.bottom > window.innerHeight - 90) {
            span.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        }
      }
    },
    focusFind() {
      if (words.length === 0) return false;
      findBar.hidden = false;
      findInput.focus();
      findInput.select();
      return true;
    },
    cutCurrentSelection() {
      if (!currentSelection) return false;
      const { start, end, endIdx } = currentSelection;
      clearAllSelections();
      onCutRange(start, end);
      setRovingFocus(Math.min(words.length - 1, endIdx + 1), { moveFocus: true });
      return true;
    },
    hasSelection: () => Boolean(currentSelection),
    destroy() {
      document.removeEventListener('selectionchange', onSelectionChange);
    },
  };
}
