/**
 * Studio Top Bar (honest ON AIR beacon, elapsed time, listener count, program meter)
 * and Fixed Bottom Control Bar (large Mute, Sound Clips, Invite, Record, Leave).
 */

import { clear, createBrand, el, formatDuration, formatSeconds, icon } from './dom.js';

export function createControlsView({
  studio,
  confirmDialog,
  inviteDialog,
  onToggleCrew,
  onError,
  announce,
}) {
  // === TOP BAR ===
  const onAirLamp = el('span', { className: 'on-air-lamp', 'aria-hidden': 'true' });
  const onAirLabel = el('span', { className: 'on-air-label', text: 'Off air' });
  const onAirTimer = el('span', { className: 'on-air-timer' });
  const onAirListeners = el('span', { className: 'on-air-listeners' });
  const onAirMeta = el('span', { className: 'on-air-meta', hidden: true }, [
    onAirTimer,
    onAirListeners,
  ]);
  const onAirBeacon = el('div', {
    className: 'on-air-beacon status-off',
    role: 'status',
    'aria-live': 'polite',
  }, [onAirLamp, onAirLabel, onAirMeta]);

  const onAirToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm on-air-toggle',
    hidden: true,
    onclick: async () => {
      if (!latestState) return;
      onAirToggleBtn.disabled = true;
      try {
        if (latestState.onAir?.status === 'live') {
          await studio.goOffAir();
          announce('Show is now off air.');
        } else {
          await studio.goOnAir();
          announce('Going on air.');
        }
      } catch (err) {
        onError(err.message || 'Could not change broadcast state.');
      } finally {
        onAirToggleBtn.disabled = false;
      }
    },
  });

  const programMeterEl = el('div', {
    className: 'level-meter',
    role: 'meter',
    'aria-label': 'Broadcast audio level',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
  }, [el('div', { className: 'level-meter-fill' })]);

  const programMeterWrap = el('div', { className: 'program-meter-wrap' }, [
    el('span', { className: 'program-meter-label', text: 'LVL' }),
    programMeterEl,
  ]);

  const recLabelEl = el('span', { text: 'Recording' });
  const recTimerEl = el('span', { hidden: true });
  const recPill = el('div', {
    className: 'rec-pill',
    role: 'status',
    hidden: true,
    'aria-label': 'This show is being recorded',
  }, [
    el('span', { className: 'rec-dot', 'aria-hidden': 'true' }),
    recLabelEl,
    recTimerEl,
  ]);

  const crewBadge = el('span', { className: 'badge-count', hidden: true });
  const crewToggleBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm crew-trigger-mobile',
    'aria-label': 'Open crew notes',
    'aria-expanded': 'false',
    onclick: () => onToggleCrew(),
  }, [icon('crew'), el('span', { text: 'Crew' }), crewBadge]);

  const topbar = el('header', { className: 'studio-topbar' }, [
    el('div', { className: 'topbar-left' }, [createBrand({ showTagline: true })]),
    el('div', { className: 'topbar-center' }, [onAirBeacon, onAirToggleBtn]),
    el('div', { className: 'topbar-right' }, [programMeterWrap, recPill, crewToggleBtn]),
  ]);

  // === CLIPS POPOVER ===
  const fileInput = el('input', {
    id: 'clips-file-input',
    type: 'file',
    accept: 'audio/*',
    hidden: true,
    onchange: async () => {
      const file = fileInput.files?.[0];
      fileInput.value = '';
      if (!file) return;
      try {
        await studio.addCart(file);
        announce(`Added sound clip ${file.name}`);
      } catch (err) {
        onError(err.message || 'Could not load that audio clip.');
      }
    },
  });

  const clipsGrid = el('div', { className: 'clips-grid' });
  const clipsEmpty = el('p', {
    className: 'clips-empty',
    text: 'No sound clips yet. Add short audio files to play them live with keys 1 to 9.',
  });
  const addClipBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-primary',
    onclick: () => fileInput.click(),
  }, [icon('plus'), el('span', { text: 'Add sound clip' })]);

  const clipsCloseBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close sound clips',
    onclick: () => closePopovers(),
  }, [icon('close')]);

  const clipsPopover = el('section', {
    className: 'control-popover',
    'aria-label': 'Sound clips',
    hidden: true,
  }, [
    el('div', { className: 'popover-header' }, [
      el('h2', { className: 'popover-title', text: 'Sound clips (keys 1\u20139)' }),
      clipsCloseBtn,
    ]),
    el('div', { className: 'popover-body' }, [clipsEmpty, clipsGrid, addClipBtn, fileInput]),
  ]);

  // === MIC POPOVER ===
  const micSelect = el('select', {
    id: 'studio-mic-select',
    className: 'select',
    'aria-label': 'Choose microphone',
    onchange: async (e) => {
      try {
        await studio.setMic(e.target.value);
        announce('Switched microphone.');
      } catch (err) {
        onError(err.message || 'Could not switch microphone.');
      }
    },
  });

  const micPopoverClose = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close microphone selector',
    onclick: () => closePopovers(),
  }, [icon('close')]);

  const micPopover = el('section', {
    className: 'control-popover',
    'aria-label': 'Microphone settings',
    hidden: true,
  }, [
    el('div', { className: 'popover-header' }, [
      el('h2', { className: 'popover-title', text: 'Microphone' }),
      micPopoverClose,
    ]),
    el('div', { className: 'popover-body' }, [
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'studio-mic-select', text: 'Input device' }),
        micSelect,
      ]),
    ]),
  ]);

  // === FIXED BOTTOM CONTROL BAR ===
  const muteBtn = el('button', {
    type: 'button',
    className: 'btn mute-hero-btn',
    'aria-pressed': 'false',
    'aria-label': 'Mute your microphone',
    onclick: async () => {
      try {
        await studio.toggleMute();
      } catch (err) {
        onError(err.message || 'Could not change mute state.');
      }
    },
  });

  const micMenuBtn = el('button', {
    type: 'button',
    className: 'btn mic-switch-btn',
    'aria-label': 'Choose microphone',
    'aria-expanded': 'false',
    hidden: true,
    onclick: () => togglePopover('mic'),
  }, [icon('chevronDown')]);

  const muteGroup = el('div', { className: 'mute-group' }, [muteBtn, micMenuBtn]);

  const clipsBtn = el('button', {
    type: 'button',
    className: 'btn btn-bar-action',
    'aria-expanded': 'false',
    'aria-label': 'Sound clips',
    onclick: () => togglePopover('clips'),
  }, [icon('clips'), el('span', { text: 'Clips' })]);

  const inviteBtn = el('button', {
    type: 'button',
    className: 'btn btn-bar-action',
    'aria-label': 'Invite guests or share listener link',
    onclick: () => {
      closePopovers();
      if (latestState) inviteDialog.open(latestState);
    },
  }, [icon('invite'), el('span', { text: 'Invite' })]);

  const recordBtnLabel = el('span', { text: 'Record' });
  const recordBtn = el('button', {
    type: 'button',
    className: 'btn btn-bar-action btn-record',
    'aria-pressed': 'false',
    'aria-label': 'Start recording',
    onclick: async () => {
      if (!latestState) return;
      recordBtn.disabled = true;
      try {
        if (latestState.recording?.status === 'recording') {
          await studio.stopRecording();
          announce('Recording stopped.');
        } else {
          await studio.startRecording();
          announce('Recording started.');
        }
      } catch (err) {
        onError(err.message || 'Could not change recording state.');
      } finally {
        recordBtn.disabled = false;
      }
    },
  }, [icon('record'), recordBtnLabel]);

  const leaveBtnLabel = el('span', { text: 'Leave' });
  const leaveBtn = el('button', {
    type: 'button',
    className: 'btn btn-bar-action btn-leave',
    'aria-label': 'End show',
    onclick: async () => {
      closePopovers();
      const isHost = latestState?.me?.role === 'host';
      const ok = await confirmDialog.ask({
        title: isHost ? 'End this show?' : 'Leave the studio?',
        message: isHost
          ? 'Everyone will be disconnected and the live broadcast will stop. Any recording will be ready to download.'
          : 'You will disconnect from the studio.',
        cancelLabel: isHost ? 'Keep broadcasting' : 'Stay in studio',
        confirmLabel: isHost ? 'End show' : 'Leave',
        danger: true,
      });
      if (!ok) return;
      try {
        await studio.leave();
      } catch (err) {
        onError(err.message || 'Could not leave the studio.');
      }
    },
  }, [icon('leave'), leaveBtnLabel]);

  const controlBar = el('nav', {
    className: 'control-bar',
    'aria-label': 'Studio controls',
  }, [
    el('div', { className: 'control-bar-inner' }, [
      muteGroup,
      clipsBtn,
      inviteBtn,
      recordBtn,
      el('div', { className: 'control-bar-spacer', 'aria-hidden': 'true' }),
      leaveBtn,
    ]),
  ]);

  let latestState = null;
  let openPopover = null; // null | 'clips' | 'mic'
  let micsKey = '';

  function closePopovers() {
    openPopover = null;
    clipsPopover.hidden = true;
    micPopover.hidden = true;
    clipsBtn.setAttribute('aria-expanded', 'false');
    micMenuBtn.setAttribute('aria-expanded', 'false');
  }

  function togglePopover(which) {
    if (openPopover === which) {
      closePopovers();
      return;
    }
    closePopovers();
    openPopover = which;
    if (which === 'clips') {
      clipsPopover.hidden = false;
      clipsBtn.setAttribute('aria-expanded', 'true');
    } else if (which === 'mic') {
      micPopover.hidden = false;
      micMenuBtn.setAttribute('aria-expanded', 'true');
      micSelect.focus();
    }
  }

  function renderOnAir(state, canOperate) {
    const onAir = state.onAir || { status: 'off', since: null, listeners: null, message: null };
    const status = onAir.status || 'off';
    onAirBeacon.className = `on-air-beacon status-${status}`;

    if (status === 'live') {
      onAirLabel.textContent = 'ON AIR';
      onAirMeta.hidden = false;
      updateTimers(state);
      if (typeof onAir.listeners === 'number') {
        const count = onAir.listeners;
        onAirListeners.textContent = count === 1 ? '1 listener' : `${count} listeners`;
      } else {
        onAirListeners.textContent = 'Listeners unknown';
      }
    } else if (status === 'starting') {
      onAirLabel.textContent = 'Going on air…';
      onAirMeta.hidden = true;
    } else if (status === 'error') {
      onAirLabel.textContent = onAir.message || 'Broadcast issue';
      onAirMeta.hidden = true;
    } else {
      onAirLabel.textContent = 'Off air';
      onAirMeta.hidden = true;
    }

    onAirToggleBtn.hidden = !canOperate;
    if (canOperate) {
      if (status === 'live') {
        onAirToggleBtn.textContent = 'Go off air';
        onAirToggleBtn.className = 'btn btn-sm btn-ghost on-air-toggle';
        onAirToggleBtn.disabled = false;
      } else if (status === 'starting') {
        onAirToggleBtn.textContent = 'Starting…';
        onAirToggleBtn.className = 'btn btn-sm btn-ghost on-air-toggle';
        onAirToggleBtn.disabled = true;
      } else if (status === 'error') {
        onAirToggleBtn.textContent = 'Retry';
        onAirToggleBtn.className = 'btn btn-sm btn-primary on-air-toggle';
        onAirToggleBtn.disabled = false;
      } else {
        onAirToggleBtn.textContent = 'Go on air';
        onAirToggleBtn.className = 'btn btn-sm btn-primary on-air-toggle';
        onAirToggleBtn.disabled = false;
      }
    }
  }

  function renderClips(carts) {
    const list = Array.isArray(carts) ? carts : [];
    clipsEmpty.hidden = list.length > 0;
    clear(clipsGrid);
    list.forEach((cart, idx) => {
      const keyNum = idx < 9 ? String(idx + 1) : '';
      const clipLabel = cart.name || `Clip ${idx + 1}`;
      const btn = el('button', {
        type: 'button',
        className: `clip-btn${cart.playing ? ' is-playing' : ''}`,
        'aria-pressed': String(Boolean(cart.playing)),
        'aria-label': cart.playing ? `Stop ${clipLabel}` : `Play ${clipLabel}`,
        onclick: async () => {
          try {
            if (cart.playing) {
              await studio.stopCart(cart.id);
            } else {
              await studio.playCart(cart.id);
            }
          } catch (err) {
            onError(err.message || `Could not play ${clipLabel}.`);
          }
        },
      }, [
        keyNum ? el('span', { className: 'kbd-hint', text: keyNum, 'aria-hidden': 'true' }) : null,
        el('span', { className: 'clip-name', text: clipLabel }),
        cart.duration ? el('span', { className: 'clip-dur', text: formatSeconds(cart.duration) }) : null,
      ]);
      clipsGrid.appendChild(btn);
    });
  }

  function renderMics(state) {
    const mics = Array.isArray(state.mics) ? state.mics : [];
    const labeled = mics.filter((m) => m && m.label && m.label.trim());
    const hasMenu = labeled.length > 1;
    micMenuBtn.hidden = !hasMenu;
    muteGroup.classList.toggle('has-mic-menu', hasMenu);
    if (labeled.length === 0) return;

    const key = labeled.map((m) => `${m.deviceId}:${m.label}`).join('|');
    if (key !== micsKey) {
      micsKey = key;
      clear(micSelect);
      for (const mic of labeled) {
        micSelect.appendChild(el('option', { value: mic.deviceId, text: mic.label }));
      }
    }
    if (state.micId && micSelect.value !== state.micId) {
      micSelect.value = state.micId;
    }
  }

  function render(state, { crewOpen } = {}) {
    latestState = state;
    const role = state.me?.role || 'guest';
    const canOperate = role === 'host' || role === 'ops';
    const isHost = role === 'host';

    renderOnAir(state, canOperate);

    // Self mute state (prefer self person tile for guaranteed consistency)
    const selfPerson = (state.people || []).find((p) => p.isSelf);
    const muted = Boolean(selfPerson ? selfPerson.muted : state.me?.muted);
    const mutedByHost = muted && selfPerson?.mutedBy === 'producer';
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.classList.toggle('is-producer-muted', mutedByHost);
    muteBtn.setAttribute(
      'aria-label',
      muted ? 'Unmute your microphone (shortcut M)' : 'Mute your microphone (shortcut M)'
    );
    clear(muteBtn);
    muteBtn.appendChild(icon(muted ? 'micOff' : 'mic'));
    muteBtn.appendChild(
      el('span', { text: mutedByHost ? (state.me.staysMuted ? 'Muted by you and host' : 'Muted by host') : muted ? 'Muted' : 'Mute' })
    );
    muteBtn.appendChild(el('span', { className: 'kbd-hint', text: 'M', 'aria-hidden': 'true' }));

    // Host/co-host only controls
    inviteBtn.hidden = !canOperate;
    recordBtn.hidden = !canOperate;

    const isRecording = state.recording?.status === 'recording';
    recPill.hidden = !isRecording;
    recordBtn.classList.toggle('is-recording', isRecording);
    recordBtn.setAttribute('aria-pressed', String(isRecording));
    recordBtn.setAttribute('aria-label', isRecording ? 'Stop recording' : 'Start recording');
    recordBtnLabel.textContent = isRecording ? 'Stop rec' : 'Record';

    clear(leaveBtnLabel);
    if (isHost) {
      leaveBtnLabel.appendChild(document.createTextNode('End'));
      leaveBtnLabel.appendChild(el('span', { className: 'label-hide-xs', text: ' show' }));
    } else {
      leaveBtnLabel.textContent = 'Leave';
    }
    leaveBtn.setAttribute('aria-label', isHost ? 'End show' : 'Leave studio');

    // Crew mobile button (host/co-hosts only; guests never see Crew)
    crewToggleBtn.hidden = !canOperate;
    const cues = canOperate && Array.isArray(state.cues) ? state.cues : [];
    const hasUrgent = cues.some((c) => c.severity === 'urgent');
    crewBadge.hidden = cues.length === 0;
    crewBadge.textContent = String(cues.length);
    crewBadge.classList.toggle('is-urgent', hasUrgent);
    crewToggleBtn.setAttribute('aria-expanded', String(Boolean(crewOpen)));

    renderClips(state.carts);
    renderMics(state);
    updateTimers(state);
  }

  function updateTimers(state) {
    const s = state || latestState;
    if (!s) return;
    if (s.onAir?.status === 'live' && typeof s.onAir.since === 'number') {
      onAirTimer.textContent = formatDuration(Math.max(0, Date.now() - s.onAir.since));
    }
    if (s.recording?.status === 'recording') {
      const hasSince = typeof s.recording.since === 'number';
      recTimerEl.hidden = !hasSince;
      if (hasSince) {
        recLabelEl.textContent = 'REC';
        recTimerEl.textContent = formatDuration(Math.max(0, Date.now() - s.recording.since));
      } else {
        recLabelEl.textContent = 'Recording';
      }
    }
  }

  function updateProgramLevel(level) {
    const clamped = Math.max(0, Math.min(1, Number(level) || 0));
    programMeterEl.style.setProperty('--level', clamped.toFixed(3));
    programMeterEl.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
  }

  return {
    topbarElement: topbar,
    controlBarElement: controlBar,
    clipsPopoverElement: clipsPopover,
    micPopoverElement: micPopover,
    render,
    updateTimers,
    updateProgramLevel,
    closePopovers,
    hasOpenPopover: () => openPopover !== null,
  };
}
