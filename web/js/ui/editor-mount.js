/**
 * Episode Editor Orchestrator.
 * Wires Editor API, Model/Undo/Offline Drafts, Streaming Player, Canvas Waveform,
 * 20k-word Transcript, One-Press Cleanup Helpers, Chapters, Metadata, and Finish/Publish Dialog.
 */

import { clear, createBrand, el, icon } from './dom.js';
import {
  addCut,
  addCuts,
  computeCutSeconds,
  computeEditedDuration,
  createHistory,
  findCutIndexAt,
  formatPreciseTimecode,
  formatShortSeconds,
  formatTimecode,
  normalizeChapters,
  normalizeCuts,
  nudgeCut,
  previewFillerCuts,
  previewLongPauseCuts,
  restoreCutAt,
  roundTime,
} from './editor-model.js';
import { createClipDialog } from './clip.js';
import { createEditorPlayer } from './editor-player.js';
import { createWaveformView } from './editor-waveform.js';
import { createTranscriptView } from './editor-transcript.js';
import { deleteShow, loadShows } from '../shows.js';

const STATION_KEY_STORAGE = 'openstudio.stationKey';
const TOKEN_PREFIX = 'openstudio.episodeToken.';
const DRAFT_PREFIX = 'openstudio.episodeDraft.';
const SAVE_DEBOUNCE_MS = 700;
const POLL_INTERVAL_MS = 2000;
const RETENTION_SOON_DAYS = 14;
const MS_PER_DAY = 86_400_000;

function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

async function copyText(str) {
  if (!str) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fallback
    }
  }
  try {
    const tmp = document.createElement('textarea');
    tmp.value = str;
    tmp.setAttribute('readonly', '');
    tmp.style.position = 'fixed';
    tmp.style.left = '-9999px';
    document.body.appendChild(tmp);
    tmp.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(tmp);
    return ok;
  } catch {
    return false;
  }
}

function loadDraft(id) {
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + id);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveDraft(id, draft) {
  try {
    localStorage.setItem(DRAFT_PREFIX + id, JSON.stringify(draft));
  } catch {
    // Ignore quota errors
  }
}

function clearDraft(id) {
  try {
    localStorage.removeItem(DRAFT_PREFIX + id);
  } catch {
    // Ignore
  }
}

function forgetEpisodeToken(id) {
  if (!id) return;
  try {
    localStorage.removeItem(TOKEN_PREFIX + id);
  } catch {
    // Ignore
  }
}

function formatRetentionDate(epochMs) {
  try {
    return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' }).format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toDateString();
  }
}

function loadStationKey() {
  try {
    return localStorage.getItem(STATION_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function saveStationKey(key) {
  try {
    localStorage.setItem(STATION_KEY_STORAGE, key);
  } catch {
    // Ignore
  }
}

export function mountEditorApp({ api, episodeId, token, root, onDeleted }) {
  const politeRegion = document.getElementById('live-polite');
  let politeTimer = null;
  function announce(msg) {
    if (!politeRegion || !msg) return;
    politeRegion.textContent = '';
    clearTimeout(politeTimer);
    politeTimer = setTimeout(() => {
      politeRegion.textContent = msg;
    }, 30);
  }

  let episode = null;
  let draft = {
    title: '',
    description: '',
    author: '',
    source: 'mix',
    cuts: [],
    chapters: [],
  };
  let saveState = 'saved'; // 'saved' | 'saving' | 'dirty' | 'offline' | 'error'
  let saveError = '';
  let saveTimer = null;
  let pollTimer = null;
  let dirtySinceRender = false;
  let activePreview = null; // null | { kind, title, detail, cuts }
  let activeCutIndex = -1; // selected cut for 20ms nudging & play-around
  let isPlaying = false;

  const history = createHistory(100);

  // === TOP BAR ===
  const saveStatusText = el('span', { className: 'editor-save-text', text: 'Saved' });
  const saveRetryBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Retry',
    hidden: true,
    onclick: () => flushSave(),
  });
  const saveStatusWrap = el('div', {
    className: 'editor-save-status',
    role: 'status',
    'aria-live': 'polite',
  }, [saveStatusText, saveRetryBtn]);

  const undoBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    disabled: true,
    'aria-label': 'Undo last edit',
    text: 'Undo',
    onclick: () => performUndo(),
  });

  const redoBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    disabled: true,
    'aria-label': 'Redo edit',
    text: 'Redo',
    onclick: () => performRedo(),
  });

  const finishBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    text: 'Finish episode',
    onclick: () => openFinishDialog(),
  });

  const topbarTitleEl = el('span', { className: 'editor-topbar-title' });

  const topbar = el('header', { className: 'editor-topbar' }, [
    el('div', { className: 'editor-topbar-left' }, [
      el('a', { href: '/', className: 'brand', 'aria-label': 'Back to OpenStudio' }, [
        createBrand({ showTagline: false }),
      ]),
      topbarTitleEl,
      saveStatusWrap,
    ]),
    el('div', { className: 'editor-topbar-right' }, [
      el('div', { className: 'editor-undo-group' }, [undoBtn, redoBtn]),
      finishBtn,
    ]),
  ]);

  // === INLINE ERROR BANNER ===
  const errorText = el('span', { className: 'banner-text' });
  const errorDismiss = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Dismiss',
    onclick: () => {
      errorBanner.hidden = true;
    },
  });
  const errorBanner = el('div', {
    className: 'banner banner-error',
    role: 'alert',
    hidden: true,
  }, [errorText, errorDismiss]);

  function showError(msg) {
    if (!msg) return;
    errorBanner.hidden = false;
    errorText.textContent = msg;
    announce(msg);
  }

  // === PLAYBACK TRANSPORT ===
  const playBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary editor-play-btn',
    'aria-pressed': 'false',
    'aria-label': 'Play edited episode (Space)',
    onclick: () => player.togglePlay(),
  });

  function renderPlayButton(playing) {
    playBtn.setAttribute('aria-pressed', String(playing));
    playBtn.setAttribute('aria-label', playing ? 'Pause playback (Space)' : 'Play edited episode (Space)');
    clear(playBtn);
    playBtn.appendChild(icon(playing ? 'pause' : 'play'));
    playBtn.appendChild(el('span', { text: playing ? 'Pause' : 'Play' }));
  }
  renderPlayButton(false);

  const back10Btn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Back 10 seconds',
    text: '-10s',
    onclick: () => player.skipBy(-10),
  });

  const fwd10Btn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Forward 10 seconds',
    text: '+10s',
    onclick: () => player.skipBy(10),
  });

  const speedSelect = el('select', {
    id: 'editor-speed',
    className: 'select editor-speed-select',
    'aria-label': 'Playback speed',
    onchange: () => player.setRate(Number(speedSelect.value)),
  }, [
    el('option', { value: '1', text: '1\u00d7' }),
    el('option', { value: '1.25', text: '1.25\u00d7' }),
    el('option', { value: '1.5', text: '1.5\u00d7' }),
    el('option', { value: '2', text: '2\u00d7' }),
  ]);

  const timeNowEl = el('span', { className: 'editor-time-now', text: '0:00' });
  const timeTotalEl = el('span', { className: 'editor-time-total', text: '0:00 edited' });

  // === ONE-PRESS HELPERS TOOLBAR ===
  const removeUmsBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    text: 'Remove ums',
    onclick: () => previewHelper('ums'),
  });

  const shortenPausesBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    text: 'Shorten long pauses',
    onclick: () => previewHelper('pauses'),
  });

  const addChapterHereBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    text: 'Start a chapter here',
    onclick: () => addChapterAt(player.getCurrentTime()),
  });

  const findWordBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Find',
    'aria-label': 'Find a word in transcript (shortcut /)',
    onclick: () => transcriptView.focusFind(),
  });

  const helperPreviewText = el('span', { className: 'helper-preview-text' });
  const helperApplyBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-primary',
    text: 'Apply',
    onclick: () => applyActivePreview(),
  });
  const helperCancelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Cancel',
    onclick: () => {
      activePreview = null;
      renderHelperPreview();
    },
  });
  const helperPreviewBar = el('div', {
    className: 'helper-preview-bar',
    role: 'region',
    'aria-label': 'Cleanup preview',
    hidden: true,
  }, [
    helperPreviewText,
    el('div', { className: 'helper-preview-actions' }, [helperApplyBtn, helperCancelBtn]),
  ]);

  const transportBar = el('div', { className: 'editor-transport' }, [
    el('div', { className: 'editor-transport-left' }, [
      playBtn,
      back10Btn,
      fwd10Btn,
      speedSelect,
      el('div', { className: 'editor-time-readout' }, [timeNowEl, timeTotalEl]),
    ]),
    el('div', { className: 'editor-transport-helpers' }, [
      findWordBtn,
      removeUmsBtn,
      shortenPausesBtn,
      addChapterHereBtn,
    ]),
    helperPreviewBar, // inside, so it is never hidden behind this sticky bar
  ]);

  // === CUT FINE-TUNE BAR (+/- 20ms NUDGE + PLAY AROUND THE CUT) ===
  const nudgeStartVal = el('span', { className: 'cut-nudge-time' });
  const nudgeEndVal = el('span', { className: 'cut-nudge-time' });
  const nudgeSummaryEl = el('span', { className: 'cut-nudge-summary' });

  const nudgeStartMinus = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: '\u221220ms',
    'aria-label': 'Move cut start 20 milliseconds earlier (key [)',
    onclick: () => nudgeActiveCut({ startDelta: -0.02 }),
  });
  const nudgeStartPlus = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: '+20ms',
    'aria-label': 'Move cut start 20 milliseconds later (key ])',
    onclick: () => nudgeActiveCut({ startDelta: 0.02 }),
  });
  const nudgeEndMinus = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: '\u221220ms',
    'aria-label': 'Move cut end 20 milliseconds earlier (key ,)',
    onclick: () => nudgeActiveCut({ endDelta: -0.02 }),
  });
  const nudgeEndPlus = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: '+20ms',
    'aria-label': 'Move cut end 20 milliseconds later (key .)',
    onclick: () => nudgeActiveCut({ endDelta: 0.02 }),
  });

  const playAroundBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-primary',
    text: 'Play around the cut',
    'aria-label': 'Play around the cut to hear the join (key P)',
    onclick: () => playAroundActiveCut(),
  });
  const restoreActiveCutBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Bring back',
    onclick: () => {
      const c = draft.cuts[activeCutIndex];
      if (!c) return;
      activeCutIndex = -1;
      applyRestoreAt((c.start + c.end) * 0.5);
    },
  });
  const closeFineTuneBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Done',
    'aria-label': 'Close cut fine-tuning',
    onclick: () => {
      activeCutIndex = -1;
      renderEditor();
    },
  });

  const cutFineTuneBar = el('section', {
    className: 'cut-finetune-bar',
    'aria-label': 'Fine-tune cut boundaries',
    hidden: true,
  }, [
    el('div', { className: 'cut-finetune-top' }, [
      nudgeSummaryEl,
      el('div', { className: 'cut-finetune-actions' }, [
        playAroundBtn,
        restoreActiveCutBtn,
        closeFineTuneBtn,
      ]),
    ]),
    el('div', { className: 'cut-finetune-edges' }, [
      el('div', { className: 'cut-edge-group' }, [
        el('span', { className: 'field-label', text: 'Start ([ / ])' }),
        el('div', { className: 'cut-edge-controls' }, [nudgeStartMinus, nudgeStartVal, nudgeStartPlus]),
      ]),
      el('div', { className: 'cut-edge-group' }, [
        el('span', { className: 'field-label', text: 'End (, / .)' }),
        el('div', { className: 'cut-edge-controls' }, [nudgeEndMinus, nudgeEndVal, nudgeEndPlus]),
      ]),
    ]),
  ]);

  // === WAVEFORM & TRANSCRIPT ===
  const waveformView = createWaveformView({
    onScrub: (t) => player.seek(t),
    onPlayFrom: (t) => player.playFrom(t),
    onCutRange: (start, end) => applyCutRange(start, end),
    onRestoreCutAt: (t) => applyRestoreAt(t),
    onSelectCut: (idx) => {
      activeCutIndex = idx;
      renderEditor();
      cutFineTuneBar.scrollIntoView({ behavior: 'smooth', block: 'center' });
      playAroundBtn.focus({ preventScroll: true });
      announce('Selected cut for fine-tuning. Use [ and ] for start, comma and period for end, P to hear the join.');
    },
    onAddChapter: (at) => addChapterAt(at),
  });

  const transcriptView = createTranscriptView({
    onPlayFrom: (t) => player.playFrom(t),
    onCutRange: (start, end) => applyCutRange(start, end),
    onRestoreAt: (t) => applyRestoreAt(t),
    onAddChapter: (at) => addChapterAt(at, { focusNew: true }),
    onMakeClip: (passage) => openClip(passage),
    announce,
  });

  const clipDialog = createClipDialog({
    getEpisode: () => ({ ...episode, cuts: draft.cuts }),
    audioUrl: () => api.audioUrl(episodeId, token),
    announce,
  });
  document.body.appendChild(clipDialog.element);

  function openClip({ start, end, title }) {
    player.pause();
    clipDialog.open({ start, end, title: title || draft.title || '' });
  }

  // What the producer thought worth a clip while the show was on
  const momentsList = el('ul', { className: 'moments-list' });
  const momentsPanel = el('section', { className: 'inspector-section', 'aria-labelledby': 'moments-heading', hidden: true }, [
    el('h2', { className: 'inspector-heading', id: 'moments-heading', text: 'Worth a clip' }),
    momentsList,
  ]);

  function renderMoments() {
    const moments = episode?.moments || [];
    momentsPanel.hidden = !moments.length;
    clear(momentsList);
    momentsList.append(...moments.map((moment) => el('li', {}, [
      el('div', {}, [
        el('p', { className: 'moment-title', text: moment.title }),
        el('p', { className: 'invite-section-desc', text: `${formatTimecode(moment.start)}, ${formatShortSeconds(moment.end - moment.start)}` }),
      ]),
      el('button', { type: 'button', className: 'btn btn-sm btn-ghost', text: 'Listen', 'aria-label': `Listen to ${moment.title}`, onclick: () => player.playFrom(moment.start) }),
      el('button', { type: 'button', className: 'btn btn-sm', text: 'Make video', 'aria-label': `Make a video of ${moment.title}`, onclick: () => openClip(moment) }),
    ])));
  }

  const player = createEditorPlayer({
    onTime: (t) => {
      timeNowEl.textContent = formatTimecode(t);
      waveformView.setTime(t);
      transcriptView.setTime(t, { isPlaying });
    },
    onPlayState: (playing) => {
      isPlaying = playing;
      renderPlayButton(playing);
    },
    onError: (msg) => showError(msg),
  });

  // === RIGHT INSPECTOR (DETAILS, CHAPTERS, CUTS) ===
  const titleInput = el('input', {
    id: 'episode-title',
    type: 'text',
    className: 'input',
    maxlength: '160',
    placeholder: 'Episode title',
    oninput: () => updateMetadata({ title: titleInput.value }),
  });

  const descInput = el('textarea', {
    id: 'episode-description',
    className: 'input editor-textarea',
    rows: '3',
    maxlength: '2000',
    placeholder: 'What is this episode about?',
    oninput: () => updateMetadata({ description: descInput.value }),
  });

  const authorInput = el('input', {
    id: 'episode-author',
    type: 'text',
    className: 'input',
    maxlength: '120',
    placeholder: 'Host or station name',
    oninput: () => updateMetadata({ author: authorInput.value }),
  });

  const sourceSelect = el('select', {
    id: 'episode-source',
    className: 'select',
    onchange: () => updateMetadata({ source: sourceSelect.value }),
  }, [
    el('option', { value: 'mix', text: 'Broadcast mix (as heard live)' }),
    el('option', { value: 'originals', text: 'Clean studio originals (remixed)' }),
  ]);

  const chaptersListEl = el('div', { className: 'inspector-list' });
  const cutsSummaryEl = el('p', { className: 'inspector-note' });
  const cutsListEl = el('div', { className: 'inspector-list' });
  const retentionNoticeEl = el('p', { className: 'editor-retention-note', hidden: true });

  const deleteEpisodeBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost editor-delete-btn',
    text: 'Delete\u2026',
    onclick: () => openDeleteDialog(),
  });

  // === AI NOTES SUGGESTIONS (TITLE, SUMMARY, CHAPTERS — ASYNC + CANCELLABLE) ===
  let notesSuggestion = null; // null | { title, description, chapters }
  let notesAbortController = null;
  let notesTimer = null;
  let notesStartedAt = 0;

  const suggestNotesBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm suggest-notes-btn',
    text: 'Suggest title, summary and chapters',
    onclick: () => requestNotesSuggestion(),
  });
  const suggestNotesError = el('p', {
    className: 'suggest-notes-error',
    role: 'alert',
    hidden: true,
  });

  const suggestWaitElapsed = el('span', { className: 'suggest-wait-elapsed', text: '0:00' });
  const suggestCancelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Cancel',
    onclick: () => cancelNotesSuggestion(),
  });
  const suggestWaitCard = el('div', {
    className: 'suggest-wait-card',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  }, [
    el('div', { className: 'suggest-wait-top' }, [
      el('span', { className: 'suggest-wait-dot', 'aria-hidden': 'true' }),
      el('span', { className: 'suggest-wait-title', text: 'Writing suggestions\u2026' }),
      suggestWaitElapsed,
    ]),
    el('p', {
      className: 'inspector-note',
      text: 'The local language model can take a minute or more. You can keep editing while it works.',
    }),
    suggestCancelBtn,
  ]);

  const suggestNotesCard = el('div', {
    className: 'suggest-notes-card',
    role: 'region',
    'aria-label': 'Suggested episode notes',
    hidden: true,
  });

  function stopNotesWaiting() {
    clearInterval(notesTimer);
    notesTimer = null;
    notesAbortController = null;
    suggestWaitCard.hidden = true;
    suggestNotesBtn.hidden = false;
    suggestNotesBtn.disabled = false;
  }

  function cancelNotesSuggestion() {
    if (notesAbortController) {
      notesAbortController.abort();
    }
    stopNotesWaiting();
    announce('Cancelled suggestions.');
  }

  async function requestNotesSuggestion() {
    if (!episode || typeof api.suggestNotes !== 'function' || notesAbortController) return;
    notesAbortController = new AbortController();
    notesStartedAt = Date.now();
    suggestNotesBtn.hidden = true;
    suggestNotesError.hidden = true;
    suggestNotesError.textContent = '';
    suggestWaitElapsed.textContent = '0:00';
    suggestWaitCard.hidden = false;
    notesTimer = setInterval(() => {
      suggestWaitElapsed.textContent = formatTimecode((Date.now() - notesStartedAt) / 1000);
    }, 1000);
    announce('Writing suggestions. This may take a minute; you can keep editing.');

    try {
      const data = await api.suggestNotes(episodeId, token, { signal: notesAbortController.signal });
      stopNotesWaiting();
      notesSuggestion = {
        title: typeof data?.title === 'string' ? data.title.trim() : '',
        description: typeof data?.description === 'string' ? data.description.trim() : '',
        chapters: Array.isArray(data?.chapters)
          ? normalizeChapters(data.chapters, episode.duration)
          : [],
      };
      renderNotesSuggestion();
      announce('Suggestions ready to review.');
    } catch (err) {
      const wasAborted = err?.name === 'AbortError' || notesAbortController?.signal?.aborted;
      stopNotesWaiting();
      if (wasAborted) return;
      suggestNotesError.hidden = false;
      suggestNotesError.textContent = err?.message || 'Could not generate suggestions right now.';
      announce(suggestNotesError.textContent);
    }
  }

  function renderNotesSuggestion() {
    clear(suggestNotesCard);
    if (!notesSuggestion) {
      suggestNotesCard.hidden = true;
      return;
    }
    const { title, description, chapters } = notesSuggestion;
    const hasAny = Boolean(title || description || chapters.length > 0);
    if (!hasAny) {
      suggestNotesCard.hidden = true;
      suggestNotesError.hidden = false;
      suggestNotesError.textContent = 'No suggestions came back for this episode.';
      return;
    }

    suggestNotesCard.hidden = false;
    suggestNotesCard.appendChild(
      el('div', { className: 'suggest-notes-head' }, [
        el('span', { className: 'suggest-notes-heading', text: 'Suggestions (undoable)' }),
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost',
          text: 'Dismiss',
          onclick: () => {
            notesSuggestion = null;
            renderNotesSuggestion();
          },
        }),
      ])
    );

    if (title) {
      suggestNotesCard.appendChild(
        el('div', { className: 'suggest-notes-part' }, [
          el('span', { className: 'field-label', text: 'Title' }),
          el('p', { className: 'suggest-notes-value', text: title }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            text: 'Apply title',
            onclick: () => {
              commitEdit(() => {
                draft.title = title;
              }, 'Applied suggested title.');
            },
          }),
        ])
      );
    }

    if (description) {
      suggestNotesCard.appendChild(
        el('div', { className: 'suggest-notes-part' }, [
          el('span', { className: 'field-label', text: 'Summary' }),
          el('p', { className: 'suggest-notes-value', text: description }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            text: 'Apply summary',
            onclick: () => {
              commitEdit(() => {
                draft.description = description;
              }, 'Applied suggested summary.');
            },
          }),
        ])
      );
    }

    if (chapters.length > 0) {
      const chList = el('ul', { className: 'suggest-chapters-list' });
      for (const ch of chapters) {
        chList.appendChild(
          el('li', { className: 'suggest-chapter-item' }, [
            el('span', { className: 'suggest-chapter-time', text: formatTimecode(ch.at) }),
            el('span', { text: ch.title }),
          ])
        );
      }
      suggestNotesCard.appendChild(
        el('div', { className: 'suggest-notes-part' }, [
          el('span', { className: 'field-label', text: `Chapters (${chapters.length})` }),
          chList,
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            text: 'Apply chapters',
            onclick: () => {
              commitEdit(() => {
                draft.chapters = chapters.map((c) => ({ ...c }));
              }, 'Applied suggested chapters.');
            },
          }),
        ])
      );
    }

    suggestNotesCard.appendChild(
      el('button', {
        type: 'button',
        className: 'btn btn-sm btn-primary suggest-apply-all',
        text: 'Apply all',
        onclick: () => {
          commitEdit(() => {
            if (title) draft.title = title;
            if (description) draft.description = description;
            if (chapters.length > 0) draft.chapters = chapters.map((c) => ({ ...c }));
          }, 'Applied suggested title, summary and chapters.');
          notesSuggestion = null;
          renderNotesSuggestion();
        },
      })
    );
  }

  const inspector = el('aside', {
    className: 'editor-inspector',
    'aria-label': 'Episode details and chapters',
  }, [
    el('section', { className: 'inspector-section' }, [
      el('h2', { className: 'inspector-heading', text: 'Episode details' }),
      suggestNotesBtn,
      suggestWaitCard,
      suggestNotesError,
      suggestNotesCard,
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'episode-title', text: 'Title' }),
        titleInput,
      ]),
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'episode-description', text: 'Description' }),
        descInput,
      ]),
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'episode-author', text: 'Author' }),
        authorInput,
      ]),
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'episode-source', text: 'Audio source' }),
        sourceSelect,
      ]),
      retentionNoticeEl,
    ]),
    momentsPanel,
    el('section', { className: 'inspector-section' }, [
      el('div', { className: 'inspector-heading-row' }, [
        el('h2', { className: 'inspector-heading', text: 'Chapters' }),
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost',
          text: '+ Here',
          'aria-label': 'Add chapter at current playhead',
          onclick: () => addChapterAt(player.getCurrentTime()),
        }),
      ]),
      chaptersListEl,
    ]),
    el('section', { className: 'inspector-section' }, [
      el('h2', { className: 'inspector-heading', text: 'Removed parts' }),
      cutsSummaryEl,
      cutsListEl,
    ]),
    el('details', { className: 'editor-kbd-details' }, [
      el('summary', { className: 'editor-kbd-summary', text: 'Keyboard shortcuts' }),
      el('ul', { className: 'editor-kbd-list' }, [
        el('li', { text: 'Space \u2014 Play / pause' }),
        el('li', { text: '/ \u2014 Find a word' }),
        el('li', { text: 'Arrows / Shift+Arrows \u2014 Move & select words' }),
        el('li', { text: 'Delete \u2014 Cut selected words' }),
        el('li', { text: 'Enter \u2014 Play word or bring back cut' }),
        el('li', { text: '[ ] and , . \u2014 Nudge cut start / end 20ms' }),
        el('li', { text: 'P \u2014 Play around the selected cut' }),
        el('li', { text: 'C \u2014 Start a chapter at focused word' }),
        el('li', { text: 'Ctrl/Cmd+Z \u2014 Undo' }),
      ]),
    ]),
    el('div', { className: 'editor-danger-footer' }, [deleteEpisodeBtn]),
  ]);

  // === FINISH / DOWNLOAD / PUBLISH DIALOG ===
  const finishCloseBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close finish dialog',
    onclick: () => finishDialog.close(),
  }, [icon('close')]);

  const renderStatusText = el('p', { className: 'invite-section-desc' });
  const renderProgressFill = el('div', { className: 'upload-progress-fill' });
  const renderProgressBar = el('div', {
    className: 'upload-progress',
    role: 'progressbar',
    'aria-label': 'Episode rendering progress',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
    hidden: true,
  }, [renderProgressFill]);

  const downloadMp3Btn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    hidden: true,
    onclick: async () => {
      downloadMp3Btn.disabled = true;
      try {
        const url = URL.createObjectURL(await api.downloadFile(episodeId, token));
        const name = (draft.title || 'episode').replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'episode';
        el('a', { href: url, download: `${name}.mp3` }).click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      } catch (error) {
        renderStatusText.textContent = error.message || 'Could not download this episode.';
      } finally {
        downloadMp3Btn.disabled = false;
      }
    },
  }, [icon('download'), el('span', { text: 'Download MP3' })]);

  const rerenderBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Render again with latest edits',
    hidden: true,
    onclick: () => startRender(),
  });

  // Publish section
  const stationKeyInput = el('input', {
    id: 'station-key-input',
    type: 'password',
    className: 'input',
    autocomplete: 'off',
    placeholder: 'Paste your station key',
    value: loadStationKey(),
  });

  const stationKeyWrap = el('div', { className: 'publish-key-box', hidden: true }, [
    el('p', {
      className: 'invite-section-desc',
      text: 'Publishing requires your station key so only the station owner can add episodes to the feed. You can find it in the server startup log or in the file data/station-key on the machine running OpenStudio.',
    }),
    el('div', { className: 'field' }, [
      el('label', { className: 'field-label', for: 'station-key-input', text: 'Station key' }),
      stationKeyInput,
    ]),
  ]);

  const publishActionBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: 'Publish to podcast feed',
    onclick: () => handlePublishClick(),
  });

  const publishFeedback = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });
  const publishErrorEl = el('p', { className: 'banner-text publish-error', role: 'alert', hidden: true });

  const feedInput = el('input', {
    id: 'podcast-feed-url',
    type: 'text',
    className: 'input',
    readonly: true,
    'aria-label': 'Podcast feed link',
  });
  const feedCopyBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
  }, [icon('copy'), el('span', { text: 'Copy feed' })]);
  feedCopyBtn.addEventListener('click', async () => {
    const ok = await copyText(feedInput.value);
    const msg = ok ? 'Podcast feed link copied.' : 'Select and copy the feed link above.';
    publishFeedback.textContent = msg;
    announce(msg);
  });

  const unpublishBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-leave',
    text: 'Remove from feed',
    onclick: () => handleUnpublishClick(),
  });

  const voicesLink = el('a', { target: '_blank', rel: 'noopener', text: 'See the signed record' });
  const voicesNote = el('p', { className: 'invite-section-desc', hidden: true }, [
    'Your station signed a record of which voices were the studio\u2019s AI. ', voicesLink,
  ]);

  const publishedBox = el('div', { className: 'published-box', hidden: true }, [
    el('p', {
      className: 'invite-section-desc',
      text: 'Published! Share this RSS feed link with Apple Podcasts, Pocket Casts, or any podcast app.',
    }),
    el('div', { className: 'invite-link-row' }, [feedInput, feedCopyBtn]),
    voicesNote,
    el('div', { className: 'published-actions' }, [unpublishBtn]),
  ]);

  const publishSection = el('section', { className: 'invite-section', hidden: true }, [
    el('h3', { className: 'invite-section-title', text: 'Publish' }),
    stationKeyWrap,
    publishActionBtn,
    publishErrorEl,
    publishedBox,
    publishFeedback,
  ]);

  const finishDialog = el('dialog', {
    className: 'studio-dialog studio-dialog-wide',
    'aria-labelledby': 'finish-dialog-title',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [
        el('h2', { className: 'dialog-title', id: 'finish-dialog-title', text: 'Finish episode' }),
        finishCloseBtn,
      ]),
      el('div', { className: 'dialog-body' }, [
        el('section', { className: 'invite-section' }, [
          el('h3', { className: 'invite-section-title', text: 'Download' }),
          renderStatusText,
          renderProgressBar,
          el('div', { className: 'finish-download-row' }, [downloadMp3Btn, rerenderBtn]),
        ]),
        publishSection,
      ]),
    ]),
  ]);

  let lastFocusedBeforeFinish = null;

  finishDialog.addEventListener('close', () => {
    const returnEl = lastFocusedBeforeFinish && document.contains(lastFocusedBeforeFinish)
      ? lastFocusedBeforeFinish
      : finishBtn;
    lastFocusedBeforeFinish = null;
    returnEl.focus();
  });

  finishDialog.addEventListener('click', (e) => {
    if (e.target === finishDialog) finishDialog.close();
  });

  document.body.appendChild(finishDialog);

  // === DELETE EPISODE CONFIRMATION DIALOG ===
  const deleteCloseBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close delete confirmation',
    onclick: () => deleteDialog.close(),
  }, [icon('close')]);

  const deleteTitleEl = el('h2', { className: 'dialog-title', id: 'delete-dialog-title' });
  const deleteMessageEl = el('p', { className: 'invite-section-desc' });
  const deleteErrorEl = el('p', {
    className: 'banner-text publish-error',
    role: 'alert',
    hidden: true,
  });

  const deleteCancelBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost',
    text: 'Keep it',
    onclick: () => deleteDialog.close(),
  });

  const deleteEditBtn = el('button', {
    type: 'button',
    className: 'btn',
    text: 'Delete only this edit',
    onclick: () => handleConfirmDelete(false),
  });

  const deleteConfirmBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    text: 'Delete show',
    onclick: () => handleConfirmDelete(true),
  });

  const deleteDialog = el('dialog', {
    className: 'studio-dialog',
    'aria-labelledby': 'delete-dialog-title',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [
        deleteTitleEl,
        deleteCloseBtn,
      ]),
      el('div', { className: 'dialog-body' }, [
        deleteMessageEl,
        deleteErrorEl,
      ]),
      el('div', { className: 'dialog-footer' }, [
        deleteCancelBtn,
        deleteEditBtn,
        deleteConfirmBtn,
      ]),
    ]),
  ]);

  let lastFocusedBeforeDelete = null;

  deleteDialog.addEventListener('close', () => {
    const returnEl = lastFocusedBeforeDelete && document.contains(lastFocusedBeforeDelete)
      ? lastFocusedBeforeDelete
      : deleteEpisodeBtn;
    lastFocusedBeforeDelete = null;
    if (document.contains(returnEl)) returnEl.focus();
  });

  deleteDialog.addEventListener('click', (e) => {
    if (e.target === deleteDialog && !deleteConfirmBtn.disabled) {
      deleteDialog.close();
    }
  });

  document.body.appendChild(deleteDialog);

  // === PREPARING / LOADING VIEW ===
  const loadingTitle = el('h1', { className: 'booth-title', text: 'Opening your episode\u2026' });
  const loadingDesc = el('p', { className: 'booth-subtitle', text: 'Loading audio and transcript.' });
  const loadingBarFill = el('div', { className: 'upload-progress-fill' });
  const loadingBar = el('div', {
    className: 'upload-progress',
    role: 'progressbar',
    'aria-label': 'Episode preparation progress',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
    hidden: true,
  }, [loadingBarFill]);

  const loadingScreen = el('main', { className: 'center-screen', id: 'main-content' }, [
    el('section', { className: 'booth-card' }, [
      createBrand({ showTagline: true }),
      loadingTitle,
      loadingDesc,
      loadingBar,
    ]),
  ]);

  // === MAIN EDITOR WORKSPACE ===
  const editorShell = el('div', { className: 'editor-shell' }, [
    topbar,
    el('div', { className: 'editor-workspace' }, [
      el('main', { className: 'editor-main', id: 'main-content' }, [
        errorBanner,
        transportBar,
        waveformView.element,
        cutFineTuneBar,
        transcriptView.element,
      ]),
      inspector,
    ]),
  ]);

  let mountedMode = null; // 'loading' | 'editor'

  function showShell(mode) {
    if (mountedMode === mode) return;
    mountedMode = mode;
    clear(root);
    root.appendChild(mode === 'editor' ? editorShell : loadingScreen);
  }

  // === STATE MUTATIONS & AUTO-SAVE ===
  function currentSnapshot() {
    return {
      title: draft.title,
      description: draft.description,
      author: draft.author,
      source: draft.source,
      cuts: draft.cuts,
      chapters: draft.chapters,
    };
  }

  function applySnapshot(snap) {
    draft = {
      title: snap.title || '',
      description: snap.description || '',
      author: snap.author || '',
      source: snap.source || 'mix',
      cuts: normalizeCuts(snap.cuts, episode?.duration),
      chapters: normalizeChapters(snap.chapters, episode?.duration),
    };
    dirtySinceRender = true;
    scheduleSave();
    renderEditor();
  }

  function commitEdit(mutator, announcement) {
    history.push(currentSnapshot());
    mutator();
    draft.cuts = normalizeCuts(draft.cuts, episode?.duration);
    draft.chapters = normalizeChapters(draft.chapters, episode?.duration);
    dirtySinceRender = true;
    activePreview = null;
    scheduleSave();
    renderEditor();
    if (announcement) announce(announcement);
  }

  function applyCutRange(start, end) {
    commitEdit(() => {
      draft.cuts = addCut(draft.cuts, start, end, episode?.duration);
      const mid = (start + end) * 0.5;
      activeCutIndex = findCutIndexAt(draft.cuts, mid);
    }, 'Removed selected section.');
  }

  function applyRestoreAt(time) {
    activeCutIndex = -1;
    commitEdit(() => {
      draft.cuts = restoreCutAt(draft.cuts, time);
    }, 'Brought removed section back.');
  }

  function nudgeActiveCut(deltas) {
    if (activeCutIndex < 0 || activeCutIndex >= draft.cuts.length) return;
    history.push(currentSnapshot());
    const result = nudgeCut(draft.cuts, activeCutIndex, deltas, episode?.duration);
    draft.cuts = result.cuts;
    activeCutIndex = result.index;
    dirtySinceRender = true;
    scheduleSave();
    renderEditor();
    const updated = draft.cuts[activeCutIndex];
    if (updated) {
      announce(`Cut adjusted to ${formatPreciseTimecode(updated.start)} to ${formatPreciseTimecode(updated.end)}.`);
    }
  }

  function playAroundActiveCut() {
    const cut = draft.cuts[activeCutIndex];
    if (!cut) return;
    player.playAround(cut.start, cut.end);
  }

  function renderCutFineTune() {
    if (activeCutIndex < 0 || activeCutIndex >= draft.cuts.length) {
      activeCutIndex = -1;
      cutFineTuneBar.hidden = true;
      return;
    }
    const cut = draft.cuts[activeCutIndex];
    cutFineTuneBar.hidden = false;
    nudgeStartVal.textContent = formatPreciseTimecode(cut.start);
    nudgeEndVal.textContent = formatPreciseTimecode(cut.end);
    nudgeSummaryEl.textContent = `Fine-tuning cut (${formatShortSeconds(cut.end - cut.start)} removed)`;
  }

  function addChapterAt(time, { focusNew = false } = {}) {
    const at = roundTime(Math.max(0, Math.min(episode?.duration || Infinity, Number(time) || 0)));
    const nextNum = draft.chapters.length + 1;
    const title = `Chapter ${nextNum}`;
    commitEdit(() => {
      draft.chapters = [...draft.chapters, { at, title }];
    }, `Added chapter at ${formatTimecode(at)}.`);
    if (focusNew) {
      const idx = draft.chapters.findIndex((ch) => ch.at === at && ch.title === title);
      if (idx !== -1) {
        const input = document.getElementById(`chapter-title-${idx}`);
        if (input) {
          input.focus();
          input.select();
        }
      }
    }
  }

  let metadataPushedForBurst = false;
  let metadataBurstTimer = null;
  function updateMetadata(patch) {
    if (!metadataPushedForBurst) {
      history.push(currentSnapshot());
      metadataPushedForBurst = true;
    }
    clearTimeout(metadataBurstTimer);
    metadataBurstTimer = setTimeout(() => {
      metadataPushedForBurst = false;
    }, 1200);
    Object.assign(draft, patch);
    dirtySinceRender = true;
    scheduleSave();
    renderSaveStatus();
    renderUndoButtons();
  }

  function performUndo() {
    const prev = history.undo(currentSnapshot());
    if (!prev) return;
    applySnapshot(prev);
    announce('Undid last edit.');
  }

  function performRedo() {
    const next = history.redo(currentSnapshot());
    if (!next) return;
    applySnapshot(next);
    announce('Redid edit.');
  }

  function previewHelper(kind) {
    if (!episode) return;
    if (kind === 'ums') {
      const res = previewFillerCuts(episode.words, draft.cuts, episode.duration);
      if (res.count === 0) {
        activePreview = {
          kind,
          text: 'No filler words ("um", "uh") left to remove.',
          cuts: [],
        };
      } else {
        activePreview = {
          kind,
          text: `Found ${res.count} filler ${res.count === 1 ? 'word' : 'words'} ("um", "uh") \u2014 saves ${formatShortSeconds(res.savedSeconds)}. You can always undo.`,
          cuts: res.newCuts,
        };
      }
    } else if (kind === 'pauses') {
      const res = previewLongPauseCuts(episode.silences, draft.cuts, episode.duration);
      if (res.count === 0) {
        activePreview = {
          kind,
          text: 'No long pauses over 1.6s left to shorten.',
          cuts: [],
        };
      } else {
        activePreview = {
          kind,
          text: `Found ${res.count} long ${res.count === 1 ? 'pause' : 'pauses'} \u2014 saves ${formatShortSeconds(res.savedSeconds)}. You can always undo.`,
          cuts: res.newCuts,
        };
      }
    }
    renderHelperPreview();
  }

  function applyActivePreview() {
    if (!activePreview || !activePreview.cuts.length) {
      activePreview = null;
      renderHelperPreview();
      return;
    }
    const cutsToAdd = activePreview.cuts;
    const msg = activePreview.kind === 'ums' ? 'Removed filler words.' : 'Shortened long pauses.';
    commitEdit(() => {
      draft.cuts = addCuts(draft.cuts, cutsToAdd, episode?.duration);
    }, msg);
  }

  function renderHelperPreview() {
    if (!activePreview) {
      helperPreviewBar.hidden = true;
      return;
    }
    helperPreviewBar.hidden = false;
    helperPreviewText.textContent = activePreview.text;
    helperApplyBtn.hidden = activePreview.cuts.length === 0;
  }

  function scheduleSave() {
    saveState = navigator.onLine === false ? 'offline' : 'dirty';
    saveDraft(episodeId, { ...currentSnapshot(), savedAt: Date.now() });
    renderSaveStatus();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flushSave(), SAVE_DEBOUNCE_MS);
  }

  async function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!episode) return;
    if (navigator.onLine === false) {
      saveState = 'offline';
      renderSaveStatus();
      return;
    }
    saveState = 'saving';
    saveError = '';
    renderSaveStatus();
    try {
      const updated = await api.patchEpisode(episodeId, token, currentSnapshot());
      episode = { ...episode, ...updated };
      saveState = 'saved';
      clearDraft(episodeId);
      renderSaveStatus();
      renderRetentionNotice();
    } catch (err) {
      saveState = err?.offline ? 'offline' : 'error';
      saveError = err?.message || 'Could not save changes.';
      renderSaveStatus();
    }
  }

  function renderSaveStatus() {
    saveRetryBtn.hidden = saveState !== 'error' && saveState !== 'offline';
    saveStatusWrap.dataset.state = saveState;
    if (saveState === 'saved') {
      saveStatusText.textContent = 'Saved';
    } else if (saveState === 'saving') {
      saveStatusText.textContent = 'Saving\u2026';
    } else if (saveState === 'dirty') {
      saveStatusText.textContent = 'Unsaved changes';
    } else if (saveState === 'offline') {
      saveStatusText.textContent = 'Offline \u2014 kept in this browser';
    } else {
      saveStatusText.textContent = saveError || 'Could not save';
    }
  }

  function renderUndoButtons() {
    undoBtn.disabled = !history.canUndo();
    redoBtn.disabled = !history.canRedo();
  }

  function renderChaptersList() {
    clear(chaptersListEl);
    if (draft.chapters.length === 0) {
      chaptersListEl.appendChild(
        el('p', {
          className: 'inspector-note',
          text: 'No chapters yet. Click "Start a chapter here" at any moment.',
        })
      );
      return;
    }
    draft.chapters.forEach((ch, idx) => {
      const input = el('input', {
        id: `chapter-title-${idx}`,
        type: 'text',
        className: 'input chapter-title-input',
        value: ch.title,
        'aria-label': `Chapter title at ${formatTimecode(ch.at)}`,
        onchange: () => {
          commitEdit(() => {
            draft.chapters = draft.chapters.map((item, i) => (
              i === idx ? { ...item, title: input.value.trim() || 'Untitled chapter' } : item
            ));
          });
        },
      });
      const row = el('div', { className: 'chapter-row' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost chapter-time-btn',
          text: formatTimecode(ch.at),
          'aria-label': `Jump to chapter at ${formatTimecode(ch.at)}`,
          onclick: () => player.playFrom(ch.at),
        }),
        input,
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost',
          'aria-label': `Remove chapter ${ch.title}`,
          onclick: () => {
            commitEdit(() => {
              draft.chapters = draft.chapters.filter((_, i) => i !== idx);
            }, 'Removed chapter.');
          },
        }, [icon('close')]),
      ]);
      chaptersListEl.appendChild(row);
    });
  }

  function renderCutsList() {
    clear(cutsListEl);
    const totalCut = computeCutSeconds(draft.cuts);
    if (draft.cuts.length === 0) {
      cutsSummaryEl.textContent = 'Nothing removed yet. Select words or drag the waveform to cut.';
      return;
    }
    cutsSummaryEl.textContent = `${draft.cuts.length} ${draft.cuts.length === 1 ? 'cut' : 'cuts'} \u00b7 ${formatShortSeconds(totalCut)} trimmed (original audio is never touched).`;
    draft.cuts.slice(0, 24).forEach((cut, idx) => {
      const label = `${formatTimecode(cut.start)} \u2013 ${formatTimecode(cut.end)}`;
      const isSelected = idx === activeCutIndex;
      cutsListEl.appendChild(
        el('div', { className: `cut-row${isSelected ? ' is-selected' : ''}` }, [
          el('span', { className: 'cut-row-range', text: `${label} (${formatShortSeconds(cut.end - cut.start)})` }),
          el('div', { className: 'cut-row-actions' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-sm btn-ghost',
              text: 'Fine-tune',
              'aria-label': `Fine-tune cut ${label}`,
              onclick: () => {
                activeCutIndex = idx;
                renderEditor();
                cutFineTuneBar.scrollIntoView({ behavior: 'smooth', block: 'center' });
                playAroundBtn.focus({ preventScroll: true });
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-sm btn-ghost',
              text: 'Bring back',
              'aria-label': `Bring back removed section ${label}`,
              onclick: () => applyRestoreAt((cut.start + cut.end) * 0.5),
            }),
          ]),
        ])
      );
    });
    if (draft.cuts.length > 24) {
      cutsListEl.appendChild(
        el('p', {
          className: 'inspector-note',
          text: `And ${draft.cuts.length - 24} more cuts. Click any struck word in the transcript to bring it back.`,
        })
      );
    }
  }

  function renderRetentionNotice() {
    const raw = episode?.deletesAt;
    if (raw === null || raw === undefined) {
      retentionNoticeEl.hidden = true;
      retentionNoticeEl.textContent = '';
      retentionNoticeEl.classList.remove('is-soon');
      return;
    }
    const deletesAt = Number(raw);
    if (!Number.isFinite(deletesAt)) {
      retentionNoticeEl.hidden = true;
      retentionNoticeEl.textContent = '';
      retentionNoticeEl.classList.remove('is-soon');
      return;
    }

    const daysLeft = Math.ceil((deletesAt - Date.now()) / MS_PER_DAY);
    const dateStr = formatRetentionDate(deletesAt);
    const isSoon = daysLeft < RETENTION_SOON_DAYS;
    retentionNoticeEl.hidden = false;
    retentionNoticeEl.classList.toggle('is-soon', isSoon);
    if (isSoon) {
      const lead = daysLeft <= 1
        ? 'Less than a day left. '
        : `${daysLeft} days left. `;
      retentionNoticeEl.textContent = `${lead}Kept until ${dateStr}. Every visit extends this. Published episodes are kept.`;
    } else {
      retentionNoticeEl.textContent = `Kept until ${dateStr}. Every visit extends this. Published episodes are kept.`;
    }
  }

  function renderEditor() {
    if (!episode) return;
    const edited = computeEditedDuration(episode.duration, draft.cuts);
    const uncut = Number(episode.duration) || 0;
    timeTotalEl.textContent = draft.cuts.length > 0
      ? `${formatTimecode(edited)} edited (${formatTimecode(uncut)} raw)`
      : `${formatTimecode(uncut)} total`;

    if (document.activeElement !== titleInput) titleInput.value = draft.title;
    topbarTitleEl.textContent = draft.title || 'Untitled episode';
    if (document.activeElement !== descInput) descInput.value = draft.description;
    if (document.activeElement !== authorInput) authorInput.value = draft.author;
    if (sourceSelect.value !== draft.source) sourceSelect.value = draft.source;

    const hasTranscript = episode.transcript === 'ready';
    findWordBtn.hidden = !hasTranscript;
    removeUmsBtn.hidden = !hasTranscript;
    shortenPausesBtn.hidden = !Array.isArray(episode.silences) || episode.silences.length === 0;

    player.setCuts(draft.cuts, episode.duration);
    waveformView.setData({
      peaks: episode.peaks,
      duration: episode.duration,
      cuts: draft.cuts,
      chapters: draft.chapters,
      isPrimary: !hasTranscript,
      activeCutIndex,
    });
    renderCutFineTune();
    renderRetentionNotice();
    transcriptView.render(episode, draft.cuts, draft.chapters);
    renderChaptersList();
    renderCutsList();
    renderHelperPreview();
    renderSaveStatus();
    renderUndoButtons();
  }

  // === FINISH / RENDER / PUBLISH FLOW ===
  function renderFinishDialog() {
    if (!episode) return;
    publishErrorEl.hidden = true;
    publishFeedback.textContent = '';

    const status = episode.status;
    if (status === 'rendering') {
      const pct = typeof episode.progress === 'number'
        ? Math.max(0, Math.min(100, Math.round(episode.progress * 100)))
        : null;
      renderStatusText.textContent = pct !== null
        ? `Mixing your finished episode\u2026 ${pct}%`
        : 'Mixing your finished episode\u2026';
      renderProgressBar.hidden = false;
      renderProgressBar.setAttribute('aria-valuenow', String(pct ?? 0));
      renderProgressFill.style.width = `${pct ?? 15}%`;
      downloadMp3Btn.hidden = true;
      rerenderBtn.hidden = true;
      publishSection.hidden = true;
    } else if (status === 'rendered') {
      renderStatusText.textContent = dirtySinceRender
        ? 'Your finished MP3 is ready. You made edits after rendering — render again to include them.'
        : 'Your finished MP3 is ready to download or publish.';
      renderProgressBar.hidden = true;
      downloadMp3Btn.hidden = false;
      rerenderBtn.hidden = !dirtySinceRender;
      publishSection.hidden = false;

      const isPublished = Boolean(episode.published);
      publishedBox.hidden = !isPublished;
      publishActionBtn.hidden = isPublished;
      stationKeyWrap.hidden = isPublished || Boolean(loadStationKey());
      if (isPublished) {
        const { voicesUrl } = episode.published;
        voicesNote.hidden = !voicesUrl;
        if (voicesUrl) voicesLink.href = voicesUrl;
        const rawFeed = episode.feedUrl || '/podcast.xml';
        try {
          feedInput.value = new URL(rawFeed, location.origin).href;
        } catch {
          feedInput.value = rawFeed;
        }
      }
    } else if (status === 'failed') {
      renderStatusText.textContent = episode.message || 'Something went wrong while finishing the episode.';
      renderProgressBar.hidden = true;
      downloadMp3Btn.hidden = true;
      rerenderBtn.hidden = false;
      rerenderBtn.textContent = 'Try again';
      publishSection.hidden = true;
    } else {
      renderStatusText.textContent = 'Ready to mix your finished MP3.';
      renderProgressBar.hidden = true;
      downloadMp3Btn.hidden = true;
      rerenderBtn.hidden = false;
      rerenderBtn.textContent = 'Render episode';
      publishSection.hidden = true;
    }
  }

  async function startRender() {
    if (saveState !== 'saved') {
      await flushSave();
    }
    try {
      const updated = await api.renderEpisode(episodeId, token);
      episode = { ...episode, ...updated };
      dirtySinceRender = false;
      renderFinishDialog();
      if (episode.status === 'rendering') {
        startPolling();
      }
    } catch (err) {
      renderStatusText.textContent = err?.message || 'Could not start rendering.';
      renderProgressBar.hidden = true;
      rerenderBtn.hidden = false;
    }
  }

  async function openFinishDialog() {
    if (!episode) return;
    lastFocusedBeforeFinish = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : finishBtn;
    if (typeof finishDialog.showModal === 'function') {
      finishDialog.showModal();
    } else {
      finishDialog.setAttribute('open', '');
    }
    renderFinishDialog();
    if (!downloadMp3Btn.hidden) {
      downloadMp3Btn.focus();
    }
    if (episode.status !== 'rendered' && episode.status !== 'rendering') {
      await startRender();
    } else if (episode.status === 'rendered' && dirtySinceRender) {
      await startRender();
    }
  }

  async function handlePublishClick() {
    publishErrorEl.hidden = true;
    let key = loadStationKey();
    if (!key) {
      if (stationKeyWrap.hidden) {
        stationKeyWrap.hidden = false;
        stationKeyInput.focus();
        return;
      }
      key = stationKeyInput.value.trim();
      if (!key) {
        publishErrorEl.hidden = false;
        publishErrorEl.textContent = 'Enter your station key to publish.';
        stationKeyInput.focus();
        return;
      }
    }

    publishActionBtn.disabled = true;
    publishActionBtn.textContent = 'Publishing\u2026';
    try {
      const updated = await api.publishEpisode(episodeId, token, key);
      saveStationKey(key);
      episode = { ...episode, ...updated };
      renderFinishDialog();
      renderRetentionNotice();
      announce('Episode published to the podcast feed.');
    } catch (err) {
      // If station key was rejected, clear saved key and prompt again
      if (err?.status === 401 || err?.status === 403) {
        saveStationKey('');
        stationKeyWrap.hidden = false;
        stationKeyInput.value = '';
        stationKeyInput.focus();
      }
      publishErrorEl.hidden = false;
      publishErrorEl.textContent = err?.message || 'Could not publish this episode.';
    } finally {
      publishActionBtn.disabled = false;
      publishActionBtn.textContent = 'Publish to podcast feed';
    }
  }

  async function handleUnpublishClick() {
    publishErrorEl.hidden = true;
    let key = loadStationKey() || stationKeyInput.value.trim();
    if (!key) {
      stationKeyWrap.hidden = false;
      stationKeyInput.focus();
      publishErrorEl.hidden = false;
      publishErrorEl.textContent = 'Enter your station key to remove this episode from the feed.';
      return;
    }
    unpublishBtn.disabled = true;
    try {
      const updated = await api.unpublishEpisode(episodeId, token, key);
      saveStationKey(key);
      episode = { ...episode, ...updated };
      renderFinishDialog();
      renderRetentionNotice();
      announce('Removed episode from the podcast feed.');
    } catch (err) {
      publishErrorEl.hidden = false;
      publishErrorEl.textContent = err?.message || 'Could not remove from the feed.';
    } finally {
      unpublishBtn.disabled = false;
    }
  }

  function openDeleteDialog() {
    if (!episode) return;
    lastFocusedBeforeDelete = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : deleteEpisodeBtn;
    const episodeName = (draft.title || episode.title || '').trim() || 'Untitled episode';
    // Only the browser that hosted the show can delete its recordings
    const wholeShow = Boolean(hostedShow());
    deleteEditBtn.hidden = !wholeShow;
    deleteConfirmBtn.textContent = wholeShow ? 'Delete show' : 'Delete this edit';
    deleteTitleEl.textContent = wholeShow ? 'Delete this show?' : 'Delete this edit?';
    deleteMessageEl.textContent = wholeShow
      ? `Delete everything about \u201c${episodeName}\u201d: everyone\u2019s recordings, the transcript and the edits? Or delete only this edit, and keep the recordings with your recent shows? You cannot undo either.`
      : `Delete the edit \u201c${episodeName}\u201d, with its audio and transcript? You cannot undo it. Only the browser that hosted the show can delete the original recordings. The station deletes them by itself after a while.`;
    deleteErrorEl.hidden = true;
    deleteErrorEl.textContent = '';
    setDeleting(false);

    if (typeof deleteDialog.showModal === 'function') {
      deleteDialog.showModal();
    } else {
      deleteDialog.setAttribute('open', '');
    }
    deleteCancelBtn.focus();
  }

  const hostedShow = () => loadShows().find(({ roomId }) => roomId === episode?.show);

  function setDeleting(busy) {
    for (const button of [deleteConfirmBtn, deleteEditBtn, deleteCancelBtn]) button.disabled = busy;
  }

  async function handleConfirmDelete(everything) {
    if (!episode) return;
    const show = everything && hostedShow();
    const pressed = everything ? deleteConfirmBtn : deleteEditBtn;
    const label = pressed.textContent;
    deleteErrorEl.hidden = true;
    deleteErrorEl.textContent = '';
    setDeleting(true);
    pressed.textContent = 'Deleting\u2026';
    clearTimeout(saveTimer);
    saveTimer = null;

    try {
      if (show) await deleteShow(show); // and its episodes with it
      else await api.deleteEpisode(episodeId, token);
      stopPolling();
      if (notesAbortController) notesAbortController.abort();
      clearInterval(notesTimer);
      forgetEpisodeToken(episodeId);
      clearDraft(episodeId);
      deleteDialog.close();
      if (typeof onDeleted === 'function') {
        onDeleted();
      } else {
        location.assign('/');
      }
    } catch (err) {
      deleteErrorEl.hidden = false;
      deleteErrorEl.textContent = err?.message || 'Could not delete this episode.';
      setDeleting(false);
      pressed.textContent = label;
      deleteCancelBtn.focus();
      announce(deleteErrorEl.textContent);
    }
  }

  // === LOADING & POLLING ===
  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      try {
        const fresh = await api.getEpisode(episodeId, token);
        // Preserve local unsaved edits if any
        const hadUnsaved = saveState !== 'saved';
        episode = fresh;
        if (!hadUnsaved) {
          syncDraftFromEpisode(fresh);
        }
        handleEpisodeLoaded();
      } catch {
        // Keep polling gently if still preparing/rendering
        if (episode && (episode.status === 'preparing' || episode.status === 'rendering' || episode.transcript === 'preparing')) {
          startPolling();
        }
      }
    }, POLL_INTERVAL_MS);
  }

  function syncDraftFromEpisode(ep) {
    draft = {
      title: ep.title || '',
      description: ep.description || '',
      author: ep.author || '',
      source: ep.source || 'mix',
      cuts: normalizeCuts(ep.cuts, ep.duration),
      chapters: normalizeChapters(ep.chapters, ep.duration),
    };
  }

  function handleEpisodeLoaded() {
    if (!episode) return;
    if (episode.status === 'preparing') {
      showShell('loading');
      const pct = typeof episode.progress === 'number'
        ? Math.max(0, Math.min(100, Math.round(episode.progress * 100)))
        : null;
      loadingTitle.textContent = pct !== null
        ? `Preparing your show\u2026 ${pct}%`
        : 'Preparing your show\u2026';
      loadingDesc.textContent = 'Building the waveform and transcript. This stays open and updates on its own.';
      loadingBar.hidden = false;
      loadingBar.setAttribute('aria-valuenow', String(pct ?? 0));
      loadingBarFill.style.width = `${pct ?? 18}%`;
      startPolling();
      return;
    }

    if (episode.status === 'failed' && !episode.duration) {
      showShell('loading');
      loadingTitle.textContent = 'Could not prepare this episode';
      loadingDesc.textContent = episode.message || 'Try going back to the studio and opening the editor again.';
      loadingBar.hidden = true;
      return;
    }

    showShell('editor');
    player.setSource(api.audioUrl(episodeId, token), episode.duration);
    renderMoments();
    renderEditor();
    if (finishDialog.open) renderFinishDialog();

    if (episode.status === 'rendering' || episode.transcript === 'preparing') {
      startPolling();
    }
  }

  async function init() {
    if (!episodeId || !token) {
      showShell('loading');
      loadingTitle.textContent = 'Open this episode from the studio';
      loadingDesc.textContent = 'This link is missing the episode ID or access pass. Open it from the host\u2019s wrap-up screen.';
      loadingBar.hidden = true;
      return;
    }

    showShell('loading');
    try {
      episode = await api.getEpisode(episodeId, token);
      syncDraftFromEpisode(episode);
      // Restore offline local draft if one was saved earlier
      const pending = loadDraft(episodeId);
      if (pending) {
        draft = {
          title: pending.title ?? draft.title,
          description: pending.description ?? draft.description,
          author: pending.author ?? draft.author,
          source: pending.source ?? draft.source,
          cuts: normalizeCuts(pending.cuts ?? draft.cuts, episode.duration),
          chapters: normalizeChapters(pending.chapters ?? draft.chapters, episode.duration),
        };
        saveState = 'dirty';
        scheduleSave();
      }
      handleEpisodeLoaded();
    } catch (err) {
      showShell('loading');
      loadingTitle.textContent = 'Could not open this episode';
      loadingDesc.textContent = err?.message || 'Check that OpenStudio is running and reload the page.';
      loadingBar.hidden = true;
    }
  }

  // === KEYBOARD SHORTCUTS ===
  const onKeyDown = (e) => {
    if (finishDialog.open || deleteDialog.open || clipDialog.element.open) return;

    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === 'z' && !e.shiftKey) {
        if (!isTypingTarget(e.target)) {
          e.preventDefault();
          performUndo();
        }
        return;
      }
      if ((key === 'z' && e.shiftKey) || key === 'y') {
        if (!isTypingTarget(e.target)) {
          e.preventDefault();
          performRedo();
        }
        return;
      }
      if (key === 'enter') {
        e.preventDefault();
        openFinishDialog();
        return;
      }
    }

    if (isTypingTarget(e.target)) return;

    if (e.key === '/' && !mod && !e.altKey) {
      if (transcriptView.focusFind()) {
        e.preventDefault();
      }
      return;
    }

    // 20ms cut fine-tuning shortcuts when a cut is selected
    if (activeCutIndex >= 0 && activeCutIndex < draft.cuts.length && !mod && !e.altKey) {
      if (e.key === '[') {
        e.preventDefault();
        nudgeActiveCut({ startDelta: -0.02 });
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        nudgeActiveCut({ startDelta: 0.02 });
        return;
      }
      if (e.key === ',') {
        e.preventDefault();
        nudgeActiveCut({ endDelta: -0.02 });
        return;
      }
      if (e.key === '.') {
        e.preventDefault();
        nudgeActiveCut({ endDelta: 0.02 });
        return;
      }
      if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        playAroundActiveCut();
        return;
      }
      if (e.key === 'Escape' && !transcriptView.hasSelection()) {
        e.preventDefault();
        activeCutIndex = -1;
        renderEditor();
        return;
      }
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && transcriptView.hasSelection()) {
      e.preventDefault();
      transcriptView.cutCurrentSelection();
      return;
    }

    if (e.key === ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      player.togglePlay();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  const onOnline = () => {
    if (saveState === 'offline' || saveState === 'error' || saveState === 'dirty') {
      flushSave();
    }
  };
  window.addEventListener('online', onOnline);

  const onOffline = () => {
    if (saveState !== 'saved') {
      saveState = 'offline';
      renderSaveStatus();
    }
  };
  window.addEventListener('offline', onOffline);

  init();

  return {
    openFinishDialog,
    destroy() {
      stopPolling();
      if (notesAbortController) notesAbortController.abort();
      clearInterval(notesTimer);
      clearTimeout(saveTimer);
      clearTimeout(politeTimer);
      clearTimeout(metadataBurstTimer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      player.destroy();
      waveformView.destroy();
      transcriptView.destroy();
      finishDialog.remove();
      clipDialog.element.remove();
      deleteDialog.remove();
    },
  };
}
