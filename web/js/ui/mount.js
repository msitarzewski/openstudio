/**
 * Studio UI Orchestrator.
 * Connects any Studio-contract instance to the DOM views:
 * - Renders screen transitions on 'change'
 * - Moves meters and voice rings directly on 'levels' (zero DOM re-render)
 * - Drives keyboard shortcuts (M for mute, 1-9 for sound clips, Escape for overlays)
 * - Announces waiting guests and urgent cues via aria-live regions
 */

import { clear, el } from './dom.js';
import { createConfirmDialog, createCrewAccessDialog, createInviteDialog, createVoiceDialog } from './dialogs.js';
import { createScheduleDialog } from './schedule.js';
import { createLobbyView } from './lobby.js';
import { createStageView } from './stage.js';
import { createControlsView } from './controls.js';
import { createCrewView } from './crew.js';
import { createEndedView } from './ended.js';

function isTypingTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

export function mountStudioApp(studio, root) {
  if (!studio || !root) {
    throw new Error('mountStudioApp requires a studio instance and a root element');
  }

  const politeRegion = document.getElementById('live-polite');
  const assertiveRegion = document.getElementById('live-assertive');

  let politeTimer = null;
  let assertiveTimer = null;

  function announce(message, { urgent = false } = {}) {
    const region = urgent ? assertiveRegion : politeRegion;
    if (!region || !message) return;
    // Clear then set so repeated messages re-trigger screen readers
    region.textContent = '';
    const set = () => {
      region.textContent = message;
    };
    if (urgent) {
      clearTimeout(assertiveTimer);
      assertiveTimer = setTimeout(set, 30);
    } else {
      clearTimeout(politeTimer);
      politeTimer = setTimeout(set, 30);
    }
  }

  let localError = '';
  let localErrorTimer = null;
  function showError(message) {
    localError = message || '';
    clearTimeout(localErrorTimer);
    if (localError) {
      announce(localError, { urgent: true });
      localErrorTimer = setTimeout(() => {
        localError = '';
        render();
      }, 8000);
    }
    render();
  }

  let crewSheetOpen = false;
  let activeScreen = null; // 'lobby' | 'studio' | 'ended'
  let studioEnteredAt = null;
  let lastLiveSince = null;
  let finalShowDurationMs = null;

  const announcedWaitingIds = new Set();
  const announcedUrgentCueIds = new Set();

  const confirmDialog = createConfirmDialog();
  const inviteDialog = createInviteDialog({ studio, announce, onError: showError });
  const crewAccessDialog = createCrewAccessDialog({ studio, announce, onError: showError });
  const voiceDialog = createVoiceDialog({ studio, announce });
  const scheduleDialog = createScheduleDialog({ announce });

  const lobbyView = createLobbyView({
    studio,
    confirmDialog,
    onOpenSchedule: (triggerEl) => scheduleDialog.open(triggerEl),
    onError: showError,
  });
  const stageView = createStageView({ studio, confirmDialog, onError: showError });
  const crewView = createCrewView({
    studio,
    onCloseSheet: () => {
      crewSheetOpen = false;
      render();
    },
    onAddCrewAgent: () => {
      crewSheetOpen = false;
      crewAccessDialog.open();
    },
    onSeatVoice: () => {
      crewSheetOpen = false;
      voiceDialog.open();
    },
    onError: showError,
  });
  const controlsView = createControlsView({
    studio,
    confirmDialog,
    inviteDialog,
    onToggleCrew: () => {
      crewSheetOpen = !crewSheetOpen;
      render();
    },
    onError: showError,
    announce,
  });
  const endedView = createEndedView({
    studio,
    confirmDialog,
    onGoLiveAgain: () => {
      // Return to a fresh lobby without stale room params
      if (typeof studio.reset === 'function') {
        studio.reset();
        return;
      }
      location.assign(location.pathname);
    },
    onError: showError,
  });

  // Studio-level inline error / offline banner
  const studioAlertText = el('span', { className: 'banner-text' });
  const studioAlertDismiss = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Dismiss',
    onclick: () => {
      localError = '';
      if (studio.state.error?.code === 'voice') studio.clearError();
      render();
    },
  });
  const studioAlertBanner = el('div', {
    className: 'banner banner-error',
    role: 'alert',
    hidden: true,
  }, [studioAlertText, studioAlertDismiss]);

  // What was just done by voice, for a few seconds
  const directionText = el('span');
  const directionUndo = el('button', { type: 'button', className: 'btn btn-sm', text: 'Undo' });
  const directionBanner = el('div', { className: 'direction', hidden: true }, [directionText, directionUndo]);
  let directionShown = null;
  let directionTimer = null;
  function renderDirection(direction) {
    if (!direction || direction.id === directionShown) return;
    directionShown = direction.id;
    directionBanner.hidden = false;
    directionText.textContent = direction.text;
    announce(direction.text);
    directionUndo.hidden = !direction.undo;
    directionUndo.onclick = () => {
      directionBanner.hidden = true;
      Promise.resolve(direction.undo()).catch((err) => showError(err.message));
    };
    clearTimeout(directionTimer);
    directionTimer = setTimeout(() => { directionBanner.hidden = true; }, 7000);
  }

  // Persistent studio shell container
  const studioBodyEl = el('div', { className: 'studio-body' }, [
    el('main', { className: 'studio-main', id: 'main-content' }, [
      studioAlertBanner,
      crewView.urgentBannerElement,
      stageView.greenroomElement,
      directionBanner,
      stageView.wordsElement,
      stageView.stageElement,
    ]),
    crewView.railElement,
  ]);

  const studioShell = el('div', { className: 'studio-shell' }, [
    controlsView.topbarElement,
    studioBodyEl,
    controlsView.clipsPopoverElement,
    controlsView.micPopoverElement,
    controlsView.controlBarElement,
  ]);

  // Dialogs live in document body so they survive screen swaps cleanly
  document.body.appendChild(confirmDialog.element);
  document.body.appendChild(inviteDialog.element);
  document.body.appendChild(crewAccessDialog.element);
  document.body.appendChild(voiceDialog.element);
  document.body.appendChild(scheduleDialog.element);

  function trackAnnouncements(state) {
    const canOperate = state.me?.role === 'host' || state.me?.role === 'ops';
    if (canOperate && Array.isArray(state.waiting)) {
      const currentIds = new Set(state.waiting.map((w) => w.peerId));
      for (const guest of state.waiting) {
        if (!announcedWaitingIds.has(guest.peerId)) {
          announcedWaitingIds.add(guest.peerId);
          announce(`${guest.name || 'A guest'} is waiting in the green room.`);
        }
      }
      for (const id of announcedWaitingIds) {
        if (!currentIds.has(id)) announcedWaitingIds.delete(id);
      }
    }

    if (canOperate && Array.isArray(state.cues)) {
      const currentCueIds = new Set(state.cues.map((c) => c.id));
      for (const cue of state.cues) {
        if (cue.severity === 'urgent' && !announcedUrgentCueIds.has(cue.id)) {
          announcedUrgentCueIds.add(cue.id);
          announce(`Urgent from ${cue.from || 'Crew'}: ${cue.text || ''}`, { urgent: true });
        }
      }
      for (const id of announcedUrgentCueIds) {
        if (!currentCueIds.has(id)) announcedUrgentCueIds.delete(id);
      }
    }
  }

  function render() {
    const state = studio.state;
    if (!state) return;

    const phase = state.phase || 'lobby';
    const isLive = phase === 'studio' && state.onAir?.status === 'live';
    document.body.classList.toggle('is-live', isLive);

    // Track honest elapsed show duration for wrap-up screen
    if (phase === 'studio') {
      if (studioEnteredAt === null) studioEnteredAt = Date.now();
      if (typeof state.onAir?.since === 'number') {
        lastLiveSince = state.onAir.since;
      }
      finalShowDurationMs = null;
    } else if (phase === 'ended') {
      if ('endedAfterMs' in state) {
        finalShowDurationMs = typeof state.endedAfterMs === 'number' && state.endedAfterMs > 0
          ? state.endedAfterMs
          : null;
      } else if (finalShowDurationMs === null) {
        const origin = lastLiveSince || state.recording?.since || studioEnteredAt;
        if (typeof origin === 'number') {
          finalShowDurationMs = Math.max(0, Date.now() - origin);
        }
      }
    } else if (phase === 'lobby') {
      studioEnteredAt = null;
      lastLiveSince = null;
      finalShowDurationMs = null;
      crewSheetOpen = false;
    }

    const nextScreen = phase === 'studio' ? 'studio' : phase === 'ended' ? 'ended' : 'lobby';
    if (nextScreen !== activeScreen) {
      activeScreen = nextScreen;
      controlsView.closePopovers();
      inviteDialog.close();
      crewAccessDialog.close();
      voiceDialog.close();
      scheduleDialog.close();
      clear(root);
      if (nextScreen === 'studio') {
        root.appendChild(studioShell);
      } else if (nextScreen === 'ended') {
        root.appendChild(endedView.element);
      } else {
        lobbyView.reset();
        root.appendChild(lobbyView.element);
      }
    }

    if (nextScreen === 'studio') {
      const canOperate = state.me?.role === 'host' || state.me?.role === 'ops';
      studioBodyEl.classList.toggle('is-guest', !canOperate);

      const serverMsg = state.server === 'offline'
        ? 'Lost connection to the studio server — reconnecting…'
        : '';
      const alertMsg = localError || state.error?.message || serverMsg;
      studioAlertBanner.hidden = !alertMsg;
      studioAlertText.textContent = alertMsg;
      studioAlertDismiss.hidden = !localError && state.error?.code !== 'voice';

      stageView.render(state);
      controlsView.render(state, { crewOpen: crewSheetOpen });
      crewView.render(state, { sheetOpen: crewSheetOpen });
      inviteDialog.update(state);
      renderDirection(state.direction);
      trackAnnouncements(state);
    } else if (nextScreen === 'ended') {
      endedView.render(state, {
        showDurationMs: finalShowDurationMs,
        localError,
      });
    } else {
      lobbyView.render(state, localError);
    }
  }

  // Listen to state changes
  const onChange = () => render();
  studio.addEventListener('change', onChange);

  // Listen to 20Hz levels — NEVER re-render the tree!
  const onLevels = (e) => {
    const map = e.detail;
    if (!map || typeof map.get !== 'function') return;
    const state = studio.state;
    if (!state) return;

    if (activeScreen === 'studio') {
      stageView.updateLevels(map);
      controlsView.updateProgramLevel(map.get('program') ?? 0);
    } else if (activeScreen === 'lobby') {
      const selfId = state.me?.peerId;
      const lvl = (selfId && map.get(selfId)) ?? map.get('program') ?? 0;
      lobbyView.updateLevel(lvl);
    }
  };
  studio.addEventListener('levels', onLevels);

  // 1-second timer tick for live elapsed time & recording timer (textContent only)
  const tickInterval = setInterval(() => {
    if (activeScreen === 'studio') {
      controlsView.updateTimers(studio.state);
    }
  }, 1000);

  // Keyboard shortcuts: M = mute, 1-9 = sound clips, Escape = close overlays
  const onKeyDown = (e) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTypingTarget(e.target)) return;
    if (confirmDialog.element.open || inviteDialog.element.open || crewAccessDialog.element.open || voiceDialog.element.open || scheduleDialog.element.open) return;

    const state = studio.state;
    if (!state) return;

    if (e.key === 'Escape') {
      if (stageView.closeControls()) {
        e.preventDefault();
      } else if (controlsView.hasOpenPopover()) {
        controlsView.closePopovers();
        e.preventDefault();
      } else if (crewSheetOpen) {
        crewSheetOpen = false;
        render();
        e.preventDefault();
      }
      return;
    }

    if (state.phase !== 'studio' && state.phase !== 'waiting') return;

    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault();
      Promise.resolve(studio.toggleMute()).catch((err) => {
        showError(err?.message || 'Could not change mute state.');
      });
      return;
    }

    // H silences the AI voice at once
    if ((e.key === 'h' || e.key === 'H') && state.voice && (state.me?.role === 'host' || state.me?.role === 'ops')) {
      e.preventDefault();
      studio.hushVoice().catch((err) => showError(err.message));
      return;
    }

    if (state.phase === 'studio' && e.key >= '1' && e.key <= '9') {
      const idx = Number(e.key) - 1;
      const clip = state.carts?.[idx];
      if (!clip) return;
      e.preventDefault();
      const action = clip.playing ? studio.stopCart(clip.id) : studio.playCart(clip.id);
      Promise.resolve(action).catch((err) => {
        showError(err?.message || 'Could not play sound clip.');
      });
    }
  };
  window.addEventListener('keydown', onKeyDown);

  const onResize = () => {
    if (activeScreen === 'studio' && studio.state) {
      crewView.render(studio.state, { sheetOpen: crewSheetOpen });
    }
  };
  window.addEventListener('resize', onResize);

  const onPointerDown = (e) => {
    if (!controlsView.hasOpenPopover()) return;
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (
      controlsView.clipsPopoverElement.contains(target) ||
      controlsView.micPopoverElement.contains(target) ||
      controlsView.controlBarElement.contains(target)
    ) {
      return;
    }
    controlsView.closePopovers();
  };
  document.addEventListener('pointerdown', onPointerDown);

  // Warn before closing ONLY while an upload is unfinished on the ended screen
  const onBeforeUnload = (e) => {
    const s = studio.state;
    if (s && s.phase === 'ended' && s.upload && !s.upload.done) {
      e.preventDefault();
      e.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);

  // Initial render
  render();

  return {
    destroy() {
      studio.removeEventListener('change', onChange);
      studio.removeEventListener('levels', onLevels);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('pointerdown', onPointerDown);
      clearInterval(tickInterval);
      clearTimeout(localErrorTimer);
      clearTimeout(directionTimer);
      clearTimeout(politeTimer);
      clearTimeout(assertiveTimer);
      confirmDialog.element.remove();
      inviteDialog.element.remove();
      crewAccessDialog.element.remove();
      voiceDialog.element.remove();
      scheduleDialog.element.remove();
    },
  };
}
