/**
 * After-the-show wrap-up screen (phase: 'ended').
 * - Shows "That's a wrap" and honest show length
 * - Shows upload progress for this browser's recordings (keep page open / all sent)
 * - For hosts: primary "Edit this show" CTA, track quality indicators (studio original arriving vs internet copy), never blocks downloading
 * - For hosts: "Delete this show", after a question
 * - "Go live again"
 */

import { clear, createBrand, el, formatBytes, formatDuration, icon } from './dom.js';

function uploadPercent(upload) {
  if (!upload || typeof upload.total !== 'number' || upload.total <= 0) return null;
  const pct = Math.round((Math.max(0, Number(upload.sent) || 0) / upload.total) * 100);
  return Math.max(0, Math.min(100, pct));
}

function qualityCopy(quality) {
  switch (quality) {
    case 'mix':
      return { text: 'Full broadcast mix', cls: 'quality-mix' };
    case 'original':
      return { text: 'Studio quality', cls: 'quality-original' };
    case 'network':
      return { text: 'Internet copy · studio original arriving…', cls: 'quality-network' };
    case 'zip':
      return { text: 'Studio quality \u00b7 multiple parts', cls: 'quality-zip' };
    default:
      return null;
  }
}

export function createEndedView({ studio, confirmDialog, onGoLiveAgain, onError }) {
  const container = el('main', { className: 'center-screen', id: 'main-content' });

  const durationEl = el('div', { className: 'wrap-duration', hidden: true });
  const errorText = el('span', { className: 'banner-text' });
  const errorBanner = el('div', {
    className: 'banner banner-error',
    role: 'alert',
    hidden: true,
  }, [errorText]);

  // Upload progress card (shown when state.upload is present)
  const uploadText = el('p', { className: 'upload-card-text' });
  const uploadBarFill = el('div', { className: 'upload-progress-fill' });
  const uploadBar = el('div', {
    className: 'upload-progress',
    role: 'progressbar',
    'aria-label': 'Recording upload progress',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
  }, [uploadBarFill]);
  const uploadCard = el('section', {
    className: 'upload-card',
    role: 'status',
    'aria-live': 'polite',
    hidden: true,
  }, [uploadText, uploadBar]);

  // Host primary CTA: Edit this show
  const editBtnLabel = el('span', { text: 'Edit this show' });
  const editBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    hidden: true,
    onclick: async () => {
      if (typeof studio.editEpisode !== 'function') return;
      editBtn.disabled = true;
      editBtnLabel.textContent = 'Opening editor…';
      try {
        await studio.editEpisode();
      } catch (err) {
        onError(err?.message || 'Could not open the episode editor.');
        editBtn.disabled = false;
        editBtnLabel.textContent = 'Edit this show';
      }
    },
  }, [icon('scissors'), editBtnLabel]);

  const downloadAllBtn = el('button', {
    type: 'button',
    className: 'btn',
    hidden: true,
    onclick: async () => {
      downloadAllBtn.disabled = true;
      try {
        await studio.downloadRecording('all');
      } catch (err) {
        onError(err?.message || 'Could not download recordings.');
      } finally {
        downloadAllBtn.disabled = false;
      }
    },
  }, [icon('download'), el('span', { text: 'Download everything' })]);

  const qualityNoteEl = el('p', {
    className: 'quality-note',
    hidden: true,
    text: 'You can download right now, or wait a moment — each guest\u2019s studio-quality original is arriving and replaces the internet copy automatically.',
  });

  const trackListEl = el('div', { className: 'track-list' });
  const tracksStatusEl = el('p', { className: 'booth-subtitle', hidden: true });

  const backToLobbyBtn = el('button', {
    type: 'button',
    className: 'btn btn-ghost',
    text: 'Back to lobby',
    onclick: () => onGoLiveAgain(),
  });

  const deleteBtnLabel = el('span', { text: 'Delete this show' });
  const deleteBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    hidden: true,
    onclick: async () => {
      const ok = await confirmDialog.ask({
        title: 'Delete this show?',
        message: 'This deletes everyone\u2019s recordings from this station, and any episode you started from them. You cannot undo it.',
        cancelLabel: 'Keep it',
        confirmLabel: 'Delete show',
      });
      if (!ok) return;
      deleteBtn.disabled = true;
      deleteBtnLabel.textContent = 'Deleting\u2026';
      try {
        await studio.deleteShow();
        onGoLiveAgain();
      } catch (err) {
        onError(err?.message || 'Could not delete this show.');
        deleteBtn.disabled = false;
        deleteBtnLabel.textContent = 'Delete this show';
      }
    },
  }, [icon('trash'), deleteBtnLabel]);

  const card = el('section', {
    className: 'booth-card wrap-card',
    'aria-label': 'Show ended',
  }, [
    el('div', { className: 'wrap-header' }, [
      createBrand({ showTagline: false }),
      el('h1', { className: 'booth-title', text: 'That\u2019s a wrap' }),
      durationEl,
    ]),
    errorBanner,
    uploadCard,
    el('div', { className: 'wrap-actions' }, [editBtn]),
    qualityNoteEl,
    tracksStatusEl,
    trackListEl,
    el('div', { className: 'wrap-actions' }, [downloadAllBtn, backToLobbyBtn, deleteBtn]),
  ]);

  container.appendChild(card);

  function render(state, { showDurationMs, localError } = {}) {
    const isHost = state.me?.role === 'host';

    if (typeof showDurationMs === 'number' && showDurationMs > 0) {
      durationEl.hidden = false;
      durationEl.textContent = `Show length ${formatDuration(showDurationMs)}`;
    } else {
      durationEl.hidden = true;
    }

    const errMsg = localError || state.error?.message || '';
    errorBanner.hidden = !errMsg;
    errorText.textContent = errMsg;

    // Upload progress
    const upload = state.upload;
    if (upload) {
      uploadCard.hidden = false;
      const done = Boolean(upload.done);
      uploadCard.classList.toggle('is-done', done);
      if (done) {
        uploadText.textContent = 'All sent. You can close this page.';
        uploadBar.hidden = true;
      } else {
        const pct = uploadPercent(upload);
        uploadText.textContent = pct !== null
          ? `Sending your recording to the host\u2026 ${pct}%. Keep this page open.`
          : 'Sending your recording to the host\u2026 Keep this page open.';
        uploadBar.hidden = pct === null;
        if (pct !== null) {
          uploadBar.setAttribute('aria-valuenow', String(pct));
          uploadBarFill.style.width = `${pct}%`;
        }
      }
    } else {
      uploadCard.hidden = true;
    }

    const tracks = Array.isArray(state.recording?.tracks) ? state.recording.tracks : [];
    const recStatus = state.recording?.status || 'off';
    const hasNetwork = tracks.some((t) => t.quality === 'network');

    // Host primary action: Edit this show (when host has a show/recording and editEpisode exists)
    const canEdit = isHost && typeof studio.editEpisode === 'function' && (tracks.length > 0 || recStatus === 'ready');
    editBtn.hidden = !canEdit;
    downloadAllBtn.className = canEdit ? 'btn' : 'btn btn-primary';

    deleteBtn.hidden = !isHost || typeof studio.deleteShow !== 'function' || recStatus === 'recording';

    qualityNoteEl.hidden = !hasNetwork;
    clear(trackListEl);

    if (tracks.length > 0) {
      tracksStatusEl.hidden = true;
      const hasMultipleOrZip = tracks.length > 1 || tracks.some((t) => t.quality === 'zip');
      downloadAllBtn.hidden = !hasMultipleOrZip;
      for (const track of tracks) {
        const trackName = `${track.name || 'Track'}${track.ai ? ' (AI voice)' : ''}`;
        const q = qualityCopy(track.quality);
        const sizeText = typeof track.size === 'number' ? formatBytes(track.size) : 'Ready';
        const metaChildren = [el('span', { className: 'track-size', text: sizeText })];
        if (q) {
          metaChildren.push(el('span', { className: `track-quality ${q.cls}`, text: q.text }));
        }
        const rightAction = track.quality === 'zip'
          ? el('span', { className: 'track-zip-tag', text: 'In Download everything' })
          : el('button', {
            type: 'button',
            className: 'btn btn-sm',
            'aria-label': `Download ${trackName}`,
            onclick: async () => {
              try {
                await studio.downloadRecording(track.id);
              } catch (err) {
                onError(err?.message || `Could not download ${trackName}.`);
              }
            },
          }, [icon('download'), el('span', { text: 'Download' })]);
        const row = el('div', { className: 'track-row' }, [
          el('div', { className: 'track-info' }, [
            el('span', { className: 'track-name', text: trackName }),
            el('div', { className: 'track-meta' }, metaChildren),
          ]),
          rightAction,
        ]);
        trackListEl.appendChild(row);
      }
    } else if (recStatus === 'recording') {
      downloadAllBtn.hidden = true;
      tracksStatusEl.hidden = false;
      tracksStatusEl.textContent = 'Finishing your recording\u2026';
    } else if (!isHost && upload) {
      downloadAllBtn.hidden = true;
      tracksStatusEl.hidden = true;
    } else {
      downloadAllBtn.hidden = true;
      tracksStatusEl.hidden = false;
      tracksStatusEl.textContent = isHost
        ? 'No recording was saved for this show.'
        : 'Thanks for being on the show.';
    }
  }

  return { element: container, render };
}
