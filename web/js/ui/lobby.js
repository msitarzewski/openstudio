/**
 * Pre-show screens:
 * - Host lobby (phase: 'lobby', joiningExisting: false)
 * - Guest lobby (phase: 'lobby', joiningExisting: true)
 * - Joining transition (phase: 'joining')
 * - Guest green room (phase: 'waiting')
 */

import { clear, createBrand, el, icon } from './dom.js';

const NAME_STORAGE_KEY = 'openstudio.name';

function loadSavedName() {
  try {
    return localStorage.getItem(NAME_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function saveName(name) {
  try {
    localStorage.setItem(NAME_STORAGE_KEY, name);
  } catch {
    // Ignore storage quota / private mode errors
  }
}

function formatPastShowDate(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return 'Recent show';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today, ${timeStr}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${timeStr}`;
  const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${dateStr}, ${timeStr}`;
}

export function createLobbyView({ studio, confirmDialog, onOpenSchedule, onError }) {
  const container = el('main', { className: 'center-screen', id: 'main-content' });

  let renderedMode = null; // 'host-lobby' | 'guest-lobby' | 'joining' | 'waiting'
  let nameInput = null;
  let submitBtn = null;
  let micSection = null;
  let micSelect = null;
  let micMeterEl = null;
  let serverPill = null;
  let serverPillText = null;
  let uploadNote = null;
  let pastShowsSection = null;
  let pastShowsList = null;
  let pastShowsToggle = null;
  let showAllPast = false;
  let pastShowsKey = '';
  let openingShowId = null;
  let deletingShowId = null;
  let errorBanner = null;
  let errorText = null;
  let waitingMuteBtn = null;
  let waitingMuteText = null;
  let busy = false;
  let currentMicsKey = '';

  function buildMicCheck() {
    micSelect = el('select', {
      className: 'select',
      id: 'lobby-mic-select',
      'aria-label': 'Microphone',
      onchange: async (e) => {
        try {
          await studio.setMic(e.target.value);
        } catch (err) {
          onError(err.message || 'Could not switch microphone.');
        }
      },
    });
    micMeterEl = el('div', {
      className: 'level-meter mic-check-meter',
      role: 'meter',
      'aria-label': 'Microphone level',
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': '0',
    }, [el('div', { className: 'level-meter-fill' })]);

    micSection = el('div', { className: 'mic-check', hidden: true }, [
      el('label', { className: 'field-label', for: 'lobby-mic-select', text: 'Microphone' }),
      el('div', { className: 'mic-check-row' }, [micSelect]),
      micMeterEl,
    ]);
    return micSection;
  }

  function buildErrorBanner() {
    errorText = el('span', { className: 'banner-text' });
    errorBanner = el('div', {
      className: 'banner banner-error',
      role: 'alert',
      hidden: true,
    }, [errorText]);
    return errorBanner;
  }

  function buildServerPill() {
    serverPillText = el('span');
    serverPill = el('div', { className: 'server-pill', hidden: true }, [
      el('span', { className: 'server-dot', 'aria-hidden': 'true' }),
      serverPillText,
    ]);
    return serverPill;
  }

  function buildUploadNote() {
    uploadNote = el('p', {
      className: 'lobby-upload-note',
      role: 'status',
      'aria-live': 'polite',
      hidden: true,
    });
    return uploadNote;
  }

  function buildPastShows() {
    pastShowsList = el('div', { className: 'past-shows-list' });
    pastShowsToggle = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-ghost past-shows-toggle',
      hidden: true,
      onclick: () => {
        showAllPast = !showAllPast;
        pastShowsKey = '';
        if (studio.state) syncPastShows(studio.state);
      },
    });
    pastShowsSection = el('section', {
      className: 'past-shows',
      'aria-label': 'Your recent shows',
      hidden: true,
    }, [
      el('h2', { className: 'past-shows-heading', text: 'Your recent shows' }),
      pastShowsList,
      pastShowsToggle,
    ]);
    return pastShowsSection;
  }

  function buildLobby(isGuest, returningAs) {
    clear(container);
    currentMicsKey = '';
    pastShowsKey = '';
    showAllPast = false;

    const isReturningHost = isGuest && returningAs === 'host';
    const initialName = loadSavedName();
    nameInput = el('input', {
      id: 'booth-name',
      type: 'text',
      className: 'input',
      autocomplete: 'name',
      maxlength: '48',
      placeholder: isGuest ? 'Your name' : 'Your name on air',
      value: initialName,
      oninput: () => saveName(nameInput.value.trim()),
    });

    const btnLabel = isReturningHost ? 'Rejoin show' : isGuest ? 'Join the show' : 'Go live';
    submitBtn = el('button', {
      type: 'submit',
      className: 'go-live-btn',
      text: btnLabel,
    });

    const form = el('form', {
      className: 'booth-form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (busy) return;
        const name = nameInput.value.trim() || (isGuest ? 'Guest' : 'Host');
        saveName(name);
        busy = true;
        submitBtn.disabled = true;
        submitBtn.textContent = isGuest ? 'Joining…' : 'Starting…';
        try {
          if (isGuest) {
            await studio.join({ name });
          } else {
            await studio.start({ name });
          }
        } catch (err) {
          onError(err.message || 'Could not open your microphone.');
        } finally {
          busy = false;
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = btnLabel;
          }
        }
      },
    }, [
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'booth-name', text: 'Your name' }),
        nameInput,
      ]),
      submitBtn,
      el('p', {
        className: 'booth-hint',
        text: isReturningHost
          ? 'Your microphone opens and your show goes on as you left it.'
          : isGuest
            ? 'You wait in the green room until the host brings you in. If you go straight in, your microphone stays muted until you unmute it.'
            : 'Your microphone opens, you get a link to share, and it is recorded.',
      }),
    ]);

    const headerChildren = [createBrand({ showTagline: true })];
    if (isGuest) {
      headerChildren.push(
        el('h1', {
          className: 'booth-title',
          text: isReturningHost ? 'Welcome back to your show' : 'You\u2019re invited to the show',
        })
      );
    }

    const card = el('section', {
      className: 'booth-card',
      'aria-label': isGuest ? 'Join the show' : 'Start a broadcast',
    }, [
      el('div', { className: 'booth-header' }, headerChildren),
      buildServerPill(),
      buildErrorBanner(),
      form,
      buildMicCheck(),
      buildUploadNote(),
      !isGuest ? buildPastShows() : null,
      !isGuest && typeof onOpenSchedule === 'function'
        ? el('div', { className: 'lobby-footer-links' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-ghost',
            text: 'Your station',
            onclick: (e) => onOpenSchedule(e.currentTarget),
          }),
        ])
        : null,
    ]);

    container.appendChild(card);
  }

  function buildJoining(isGuest) {
    clear(container);
    currentMicsKey = '';
    const card = el('section', { className: 'booth-card', 'aria-live': 'polite' }, [
      el('div', { className: 'booth-header' }, [createBrand({ showTagline: true })]),
      el('div', { className: 'standby-beacon', 'aria-hidden': 'true' }, [icon('radio')]),
      el('h1', {
        className: 'booth-title',
        text: isGuest ? 'Connecting to the studio…' : 'Opening the booth…',
      }),
      el('p', {
        className: 'booth-subtitle',
        text: 'Allow microphone access if your browser asks.',
      }),
      buildErrorBanner(),
    ]);
    container.appendChild(card);
  }

  function buildWaiting() {
    clear(container);
    currentMicsKey = '';
    waitingMuteText = el('span', { text: 'Mute' });
    waitingMuteBtn = el('button', {
      type: 'button',
      className: 'btn',
      'aria-pressed': 'false',
      onclick: () => studio.toggleMute(),
    }, [icon('mic'), waitingMuteText]);

    const leaveBtn = el('button', {
      type: 'button',
      className: 'btn btn-ghost',
      text: 'Leave',
      onclick: () => studio.leave(),
    });

    const card = el('section', { className: 'booth-card', 'aria-label': 'Green room' }, [
      el('div', { className: 'booth-header' }, [createBrand({ showTagline: false })]),
      el('div', { className: 'standby-beacon', 'aria-hidden': 'true' }, [icon('mic')]),
      el('h1', { className: 'booth-title', text: 'You\u2019re in the green room.' }),
      el('p', {
        className: 'booth-subtitle',
        text: 'The host will bring you in.',
      }),
      buildErrorBanner(),
      el('div', { className: 'waiting-actions' }, [waitingMuteBtn, leaveBtn]),
      buildMicCheck(),
    ]);

    container.appendChild(card);
  }

  function syncMics(state) {
    if (!micSection || !micSelect) return;
    const mics = Array.isArray(state.mics) ? state.mics : [];
    const hasLabels = mics.some((m) => m && m.label && m.label.trim().length > 0);
    micSection.hidden = !hasLabels;
    if (!hasLabels) return;

    const key = mics.map((m) => `${m.deviceId}:${m.label}`).join('|');
    if (key !== currentMicsKey) {
      currentMicsKey = key;
      clear(micSelect);
      for (const mic of mics) {
        micSelect.appendChild(
          el('option', { value: mic.deviceId, text: mic.label || 'Microphone' })
        );
      }
    }
    if (state.micId && micSelect.value !== state.micId) {
      micSelect.value = state.micId;
    }
  }

  async function deletePastShow(id, label) {
    const ok = await confirmDialog.ask({
      title: 'Delete this show?',
      message: `${label}. This deletes everyone\u2019s recordings from this station, and any episode you started from them. You cannot undo it.`,
      cancelLabel: 'Keep it',
      confirmLabel: 'Delete show',
    });
    if (!ok || openingShowId || deletingShowId) return;
    onError('');
    deletingShowId = id;
    syncPastShows(studio.state);
    try {
      await studio.deletePastShow(id);
    } catch (err) {
      onError(err?.message || 'Could not delete this show.');
    } finally {
      deletingShowId = null;
      if (studio.state.phase === 'lobby') {
        syncPastShows(studio.state);
        // The button that had the focus is gone
        (pastShowsList?.querySelector('.past-show-delete') || nameInput)?.focus();
      }
    }
  }

  function syncPastShows(state) {
    if (!pastShowsSection || !pastShowsList || !pastShowsToggle) return;
    const list = Array.isArray(state.pastShows) ? state.pastShows : [];
    if (list.length === 0 || state.joiningExisting) {
      pastShowsSection.hidden = true;
      clear(pastShowsList);
      pastShowsKey = '';
      return;
    }

    pastShowsSection.hidden = false;
    const key = `${showAllPast ? 'all' : 'top'}:${openingShowId || ''}:${deletingShowId || ''}:${list.map((s) => `${s.id}@${s.startedAt}`).join('|')}`;
    if (key === pastShowsKey) return;
    pastShowsKey = key;

    clear(pastShowsList);
    const visible = showAllPast ? list : list.slice(0, 3);
    for (const show of visible) {
      const label = formatPastShowDate(show.startedAt);
      const isOpening = openingShowId === show.id;
      const btn = el('button', {
        type: 'button',
        className: 'past-show-row',
        disabled: Boolean(openingShowId || deletingShowId),
        'aria-label': `Open recordings from ${label}`,
        onclick: async () => {
          if (typeof studio.openPastShow !== 'function' || openingShowId || deletingShowId) return;
          openingShowId = show.id;
          pastShowsKey = '';
          syncPastShows(studio.state || state);
          try {
            await studio.openPastShow(show.id);
          } catch (err) {
            onError(err?.message || 'Could not open that show.');
          } finally {
            openingShowId = null;
            pastShowsKey = '';
            if (studio.state?.phase === 'lobby') syncPastShows(studio.state);
          }
        },
      }, [
        el('span', { className: 'past-show-date', text: label }),
        el('span', { className: 'past-show-action', text: isOpening ? 'Opening\u2026' : deletingShowId === show.id ? 'Deleting\u2026' : 'Open' }),
      ]);
      const deleteBtn = el('button', {
        type: 'button',
        className: 'past-show-delete',
        disabled: Boolean(openingShowId || deletingShowId),
        'aria-label': `Delete the show from ${label}`,
        title: 'Delete this show',
        onclick: () => deletePastShow(show.id, label),
      }, [icon('trash')]);
      pastShowsList.appendChild(el('div', { className: 'past-show-item' }, [btn, deleteBtn]));
    }

    if (list.length > 3) {
      pastShowsToggle.hidden = false;
      pastShowsToggle.textContent = showAllPast ? 'Show fewer' : `Show all (${list.length})`;
    } else {
      pastShowsToggle.hidden = true;
    }
  }

  function render(state, localError) {
    const mode = state.phase === 'waiting'
      ? 'waiting'
      : state.phase === 'joining'
        ? 'joining'
        : state.joiningExisting
          ? (state.returningAs === 'host' ? 'returning-host' : 'guest-lobby')
          : 'host-lobby';

    if (mode !== renderedMode) {
      renderedMode = mode;
      if (mode === 'waiting') {
        buildWaiting();
      } else if (mode === 'joining') {
        buildJoining(state.joiningExisting);
      } else {
        buildLobby(mode !== 'host-lobby', state.returningAs);
      }
    }

    if (serverPill && serverPillText) {
      if (state.server === 'offline') {
        serverPill.hidden = false;
        serverPill.classList.add('is-offline');
        serverPillText.textContent = 'Studio server offline — retrying…';
      } else if (state.server === 'connecting') {
        serverPill.hidden = false;
        serverPill.classList.remove('is-offline');
        serverPillText.textContent = 'Connecting to studio…';
      } else {
        serverPill.hidden = true;
      }
    }

    if (submitBtn && !busy) {
      submitBtn.disabled = state.server === 'offline';
    }

    if (uploadNote) {
      const upload = state.upload;
      if (upload && !upload.done) {
        const pct = typeof upload.total === 'number' && upload.total > 0
          ? Math.min(100, Math.max(0, Math.round((upload.sent / upload.total) * 100)))
          : null;
        uploadNote.hidden = false;
        uploadNote.textContent = pct !== null
          ? `Finishing an upload from an earlier show\u2026 ${pct}%`
          : 'Finishing an upload from an earlier show\u2026';
      } else if (upload && upload.done) {
        uploadNote.hidden = false;
        uploadNote.textContent = 'Recording from your earlier show finished uploading.';
      } else {
        uploadNote.hidden = true;
      }
    }

    const errMsg = localError || state.error?.message || '';
    if (errorBanner && errorText) {
      errorBanner.hidden = !errMsg;
      errorText.textContent = errMsg;
    }

    if (waitingMuteBtn && waitingMuteText && state.me) {
      const muted = Boolean(state.me.muted);
      waitingMuteBtn.setAttribute('aria-pressed', String(muted));
      waitingMuteBtn.className = muted ? 'btn btn-primary' : 'btn';
      clear(waitingMuteBtn);
      waitingMuteBtn.appendChild(icon(muted ? 'micOff' : 'mic'));
      waitingMuteText.textContent = muted ? 'Muted' : 'Mic ready';
      waitingMuteBtn.appendChild(waitingMuteText);
    }

    syncMics(state);
    syncPastShows(state);
  }

  function updateLevel(level) {
    if (!micMeterEl || micSection?.hidden) return;
    const clamped = Math.max(0, Math.min(1, Number(level) || 0));
    micMeterEl.style.setProperty('--level', clamped.toFixed(3));
    micMeterEl.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  }

  function reset() {
    renderedMode = null;
  }

  return { element: container, render, updateLevel, reset };
}
