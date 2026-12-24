/**
 * In-page accessible <dialog> modals:
 * - ConfirmDialog (end show, leave, remove guest — never window.confirm)
 * - InviteDialog (guest link one-press copy, listener link, explained co-host link)
 */

import { el, icon } from './dom.js';

const STATION_KEY_STORAGE = 'openstudio.stationKey';

function hasStoredStationKey() {
  try {
    return Boolean(localStorage.getItem(STATION_KEY_STORAGE));
  } catch {
    return false;
  }
}

function clearStoredStationKey() {
  try {
    localStorage.removeItem(STATION_KEY_STORAGE);
  } catch {
    // Ignore
  }
}

async function copyText(str) {
  if (!str) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch {
      // Fall through to execCommand fallback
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

export function createConfirmDialog() {
  const titleEl = el('h2', { className: 'dialog-title', id: 'confirm-dialog-title' });
  const bodyEl = el('p', { className: 'booth-subtitle', id: 'confirm-dialog-desc' });
  const cancelBtn = el('button', { type: 'button', className: 'btn btn-ghost' });
  const confirmBtn = el('button', { type: 'button', className: 'btn btn-live' });
  const closeBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close dialog',
  }, [icon('close')]);

  const dialog = el('dialog', {
    className: 'studio-dialog',
    'aria-labelledby': 'confirm-dialog-title',
    'aria-describedby': 'confirm-dialog-desc',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [titleEl, closeBtn]),
      el('div', { className: 'dialog-body' }, [bodyEl]),
      el('div', { className: 'dialog-footer' }, [cancelBtn, confirmBtn]),
    ]),
  ]);

  let pendingResolve = null;

  function finish(result) {
    if (dialog.open) dialog.close();
    if (pendingResolve) {
      const resolve = pendingResolve;
      pendingResolve = null;
      resolve(result);
    }
  }

  cancelBtn.addEventListener('click', () => finish(false));
  closeBtn.addEventListener('click', () => finish(false));
  confirmBtn.addEventListener('click', () => finish(true));
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault();
    finish(false);
  });
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) finish(false);
  });

  function ask({ title, message, cancelLabel = 'Cancel', confirmLabel = 'Confirm', danger = true }) {
    titleEl.textContent = title;
    bodyEl.textContent = message;
    cancelBtn.textContent = cancelLabel;
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? 'btn btn-live' : 'btn btn-primary';
    return new Promise((resolve) => {
      pendingResolve = resolve;
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
      cancelBtn.focus();
    });
  }

  return { element: dialog, ask };
}

export function createInviteDialog({ studio, announce, onError }) {
  const closeBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close invite panel',
  }, [icon('close')]);

  const guestInput = el('input', {
    id: 'invite-guest-link',
    type: 'text',
    className: 'input',
    readonly: true,
    'aria-label': 'Guest invite link',
    placeholder: 'Preparing guest link…',
  });
  const guestCopyBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
  }, [icon('copy'), el('span', { text: 'Copy' })]);
  const guestFeedback = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });

  const listenInput = el('input', {
    id: 'invite-listen-link',
    type: 'text',
    className: 'input',
    readonly: true,
    'aria-label': 'Listener link',
  });
  const listenCopyBtn = el('button', {
    type: 'button',
    className: 'btn',
  }, [icon('copy'), el('span', { text: 'Copy' })]);
  const listenFeedback = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });

  // Quiet "Put on the station" control right next to the listener link (host & co-hosts)
  const stationOpenBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Put on the station',
  });
  const stationPromptRow = el('div', { className: 'station-claim-prompt' }, [
    el('span', {
      className: 'station-claim-hint',
      text: 'Want regular listeners to find this show at your permanent station address?',
    }),
    stationOpenBtn,
  ]);

  const claimTitleInput = el('input', {
    id: 'claim-station-title',
    type: 'text',
    className: 'input',
    maxlength: '120',
    placeholder: 'Title for tonight\u2019s show',
  });
  const claimTitleError = el('p', {
    className: 'schedule-error',
    role: 'alert',
    hidden: true,
  });
  const claimKeyInput = el('input', {
    id: 'claim-station-key',
    type: 'password',
    className: 'input',
    autocomplete: 'off',
    placeholder: 'Paste your station key',
  });
  const claimKeyError = el('p', {
    className: 'schedule-error',
    role: 'alert',
    hidden: true,
  });
  const claimKeyWrap = el('div', { className: 'field', hidden: true }, [
    el('label', { className: 'field-label', for: 'claim-station-key', text: 'Station key' }),
    el('p', {
      className: 'station-claim-hint',
      text: 'Find it in the server startup log or data/station-key. Remembered in this browser.',
    }),
    claimKeyInput,
    claimKeyError,
  ]);
  const claimSubmitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-sm btn-primary',
    text: 'Put on the station',
  });
  const claimCancelBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Cancel',
  });
  const claimForm = el('form', { className: 'station-claim-form', hidden: true }, [
    el('div', { className: 'field' }, [
      el('label', { className: 'field-label', for: 'claim-station-title', text: 'Show title' }),
      claimTitleInput,
      claimTitleError,
    ]),
    claimKeyWrap,
    el('div', { className: 'station-claim-actions' }, [claimSubmitBtn, claimCancelBtn]),
  ]);

  const stationAddrInput = el('input', {
    id: 'invite-station-link',
    type: 'text',
    className: 'input',
    readonly: true,
    'aria-label': 'Permanent station address',
    value: `${location.origin}/listen.html`,
  });
  const stationAddrCopyBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
  }, [icon('copy'), el('span', { text: 'Copy' })]);
  const stationFeedback = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });
  const stationLiveBox = el('div', { className: 'station-live-box', hidden: true }, [
    el('div', { className: 'station-live-badge' }, [
      el('span', { className: 'station-live-dot', 'aria-hidden': 'true' }),
      el('span', { text: 'On the station' }),
    ]),
    el('p', {
      className: 'station-claim-hint',
      text: 'Regular listeners can tune in at your permanent station address:',
    }),
    el('div', { className: 'invite-link-row' }, [stationAddrInput, stationAddrCopyBtn]),
    stationFeedback,
  ]);

  const stationClaimBlock = el('div', { className: 'station-claim-block' }, [
    stationPromptRow,
    claimForm,
    stationLiveBox,
  ]);

  const opsInput = el('input', {
    id: 'invite-ops-link',
    type: 'text',
    className: 'input',
    readonly: true,
    'aria-label': 'Co-host invite link',
    placeholder: 'Press copy to create a co-host link',
  });
  const opsCopyBtn = el('button', {
    type: 'button',
    className: 'btn',
  }, [icon('copy'), el('span', { text: 'Copy' })]);
  const opsFeedback = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });

  const dialog = el('dialog', {
    className: 'studio-dialog',
    'aria-labelledby': 'invite-dialog-title',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [
        el('h2', { className: 'dialog-title', id: 'invite-dialog-title', text: 'Invite to the show' }),
        closeBtn,
      ]),
      el('div', { className: 'dialog-body' }, [
        el('section', { className: 'invite-section' }, [
          el('h3', { className: 'invite-section-title', text: 'Guest link' }),
          el('p', {
            className: 'invite-section-desc',
            text: 'Send this to someone coming on air. They wait in the green room until you bring them in.',
          }),
          el('div', { className: 'invite-link-row' }, [guestInput, guestCopyBtn]),
          guestFeedback,
        ]),
        el('section', { className: 'invite-section' }, [
          el('h3', { className: 'invite-section-title', text: 'Listener link' }),
          el('p', {
            className: 'invite-section-desc',
            text: 'Share this with your audience so they can tune in live — listen-only, no microphone.',
          }),
          el('div', { className: 'invite-link-row' }, [listenInput, listenCopyBtn]),
          listenFeedback,
          stationClaimBlock,
        ]),
        el('details', { className: 'invite-section invite-details' }, [
          el('summary', { className: 'invite-details-summary', text: 'Need a co-host?' }),
          el('div', { className: 'invite-details-body' }, [
            el('p', {
              className: 'invite-section-desc',
              text: 'For someone helping you run the booth. Anyone with this link can mute people, adjust levels, and bring guests in from the green room.',
            }),
            el('div', { className: 'invite-link-row' }, [opsInput, opsCopyBtn]),
            opsFeedback,
          ]),
        ]),
      ]),
    ]),
  ]);

  let currentListenUrl = '';
  let cachedGuestUrl = '';
  let cachedOpsUrl = '';
  let claimFormOpen = false;
  let lastOnStation = false;

  function resolveUrl(raw) {
    if (!raw) return '';
    try {
      return new URL(raw, location.origin).href;
    } catch {
      return raw;
    }
  }

  async function handleCopyGuest() {
    guestCopyBtn.disabled = true;
    try {
      const url = cachedGuestUrl || resolveUrl(await studio.inviteLink('guest'));
      cachedGuestUrl = url;
      guestInput.value = url;
      const ok = await copyText(url);
      const msg = ok ? 'Guest link copied to clipboard.' : 'Link ready — select and copy above.';
      guestFeedback.textContent = msg;
      announce(msg);
    } catch (err) {
      onError(err.message || 'Could not create guest link.');
    } finally {
      guestCopyBtn.disabled = false;
    }
  }

  async function handleCopyListen() {
    if (!currentListenUrl) return;
    const ok = await copyText(currentListenUrl);
    const msg = ok ? 'Listener link copied to clipboard.' : 'Select and copy the listener link above.';
    listenFeedback.textContent = msg;
    announce(msg);
  }

  async function handleCopyOps() {
    opsCopyBtn.disabled = true;
    try {
      const url = cachedOpsUrl || resolveUrl(await studio.inviteLink('ops'));
      cachedOpsUrl = url;
      opsInput.value = url;
      const ok = await copyText(url);
      const msg = ok ? 'Co-host link copied to clipboard.' : 'Link ready — select and copy above.';
      opsFeedback.textContent = msg;
      announce(msg);
    } catch (err) {
      onError(err.message || 'Could not create co-host link.');
    } finally {
      opsCopyBtn.disabled = false;
    }
  }

  guestCopyBtn.addEventListener('click', handleCopyGuest);
  listenCopyBtn.addEventListener('click', handleCopyListen);
  opsCopyBtn.addEventListener('click', handleCopyOps);

  stationOpenBtn.addEventListener('click', () => {
    claimFormOpen = true;
    claimTitleError.hidden = true;
    claimKeyError.hidden = true;
    claimKeyWrap.hidden = hasStoredStationKey();
    stationPromptRow.hidden = true;
    claimForm.hidden = false;
    claimTitleInput.focus();
  });

  claimCancelBtn.addEventListener('click', () => {
    claimFormOpen = false;
    claimForm.hidden = true;
    stationPromptRow.hidden = lastOnStation;
    claimTitleError.hidden = true;
    claimKeyError.hidden = true;
  });

  claimForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (typeof studio.claimStation !== 'function') return;
    claimTitleError.hidden = true;
    claimKeyError.hidden = true;
    const title = claimTitleInput.value.trim();
    if (!title) {
      claimTitleError.hidden = false;
      claimTitleError.textContent = 'Enter a title for tonight\u2019s show.';
      claimTitleInput.focus();
      return;
    }

    const typedKey = claimKeyInput.value.trim();
    const args = typedKey ? { title, stationKey: typedKey } : { title };

    claimSubmitBtn.disabled = true;
    claimSubmitBtn.textContent = 'Connecting\u2026';
    try {
      await studio.claimStation(args);
      claimFormOpen = false;
      claimKeyInput.value = '';
      claimForm.hidden = true;
      stationPromptRow.hidden = true;
      stationLiveBox.hidden = false;
      stationFeedback.textContent = 'Your show is now live on the station.';
      announce('Your show is now live on the station.');
    } catch (err) {
      if (err && err.code === 'station') {
        if (!typedKey) clearStoredStationKey();
        claimKeyWrap.hidden = false;
        claimKeyError.hidden = false;
        claimKeyError.textContent = err.message || 'Enter your station key.';
        claimKeyInput.focus();
      } else {
        onError(err?.message || 'Could not put this show on the station.');
      }
    } finally {
      claimSubmitBtn.disabled = false;
      claimSubmitBtn.textContent = 'Put on the station';
    }
  });

  stationAddrCopyBtn.addEventListener('click', async () => {
    const ok = await copyText(stationAddrInput.value);
    const msg = ok ? 'Station address copied to clipboard.' : 'Select and copy the station address above.';
    stationFeedback.textContent = msg;
    announce(msg);
  });

  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  function update(state) {
    const roomId = state.room?.id || '';
    const listen = state.room?.listenUrl
      ? resolveUrl(state.room.listenUrl)
      : (roomId ? resolveUrl(`/listen.html?room=${encodeURIComponent(roomId)}`) : '');
    if (listen !== currentListenUrl) {
      currentListenUrl = listen;
      listenInput.value = listen;
      cachedGuestUrl = '';
      cachedOpsUrl = '';
      guestInput.value = '';
      opsInput.value = '';
    }
    listenCopyBtn.disabled = !currentListenUrl;

    const canClaim = typeof studio.claimStation === 'function'
      && (state.me?.role === 'host' || state.me?.role === 'ops');
    const onStation = Boolean(state.onStation);
    lastOnStation = onStation;
    stationClaimBlock.hidden = !canClaim;
    stationAddrInput.value = resolveUrl('/listen.html');

    if (onStation) {
      claimFormOpen = false;
      stationPromptRow.hidden = true;
      claimForm.hidden = true;
      stationLiveBox.hidden = false;
    } else {
      stationLiveBox.hidden = true;
      stationPromptRow.hidden = claimFormOpen;
      claimForm.hidden = !claimFormOpen;
    }
  }

  async function open(state) {
    claimFormOpen = false;
    claimKeyError.hidden = true;
    stationFeedback.textContent = '';
    update(state);
    guestFeedback.textContent = '';
    listenFeedback.textContent = '';
    opsFeedback.textContent = '';
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    guestCopyBtn.focus();
    // One press on Invite immediately copies the guest link and says so
    if (typeof studio.inviteLink === 'function') {
      await handleCopyGuest();
    }
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  return { element: dialog, open, close, update };
}

/** Give an AI voice a chair at the table. */
export function createVoiceDialog({ studio, announce }) {
  const name = el('input', { type: 'text', className: 'input', id: 'voice-name', maxlength: '40', autocomplete: 'off', required: true, value: 'Juno' });
  const about = el('textarea', {
    className: 'input', id: 'voice-about', rows: '4', maxlength: '2000',
    placeholder: 'For example: our guest is a beekeeper from Austin. Her book came out in May 2026.',
  });
  const voices = el('div', { className: 'voice-choices', role: 'radiogroup', 'aria-label': 'Voice' },
    ['Delia', 'Russell', 'Maeve', 'Micah'].map((voice, i) => el('label', { className: 'voice-choice' }, [
      el('input', { type: 'radio', name: 'voice', value: voice, ...(i === 2 && { checked: true }) }),
      el('span', { text: voice }),
    ])));
  const problem = el('p', { className: 'voice-problem', role: 'alert', hidden: true });
  const submit = el('button', { type: 'submit', className: 'btn btn-primary' }, [el('span', { text: 'Give it a seat' })]);
  const closeBtn = el('button', { type: 'button', className: 'dialog-close', 'aria-label': 'Close', onclick: () => dialog.close() }, [icon('close')]);
  const form = el('form', { className: 'dialog-inner' }, [
    el('div', { className: 'dialog-header' }, [el('h2', { className: 'dialog-title', id: 'voice-title', text: 'Seat an AI voice' }), closeBtn]),
    el('div', { className: 'dialog-body' }, [
      el('p', { className: 'invite-section-desc', text: 'It listens to the show and answers when someone says its name. Everyone sees and hears that it is an AI. Talk over it and it stops.' }),
      el('div', { className: 'field' }, [el('label', { className: 'field-label', for: 'voice-name', text: 'Name' }), name]),
      el('div', { className: 'field' }, [el('span', { className: 'field-label', text: 'Voice' }), voices]),
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'voice-about', text: 'What it should know (optional)' }), about,
        el('p', { className: 'invite-section-desc', text: 'It states only facts it finds here or hears on the show. Otherwise it says it does not know.' }),
      ]),
      problem,
    ]),
    el('div', { className: 'dialog-footer' }, [submit]),
  ]);
  const dialog = el('dialog', { className: 'studio-dialog', 'aria-labelledby': 'voice-title' }, [form]);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    problem.hidden = true;
    submit.disabled = true;
    try {
      const { value: voice } = form.querySelector('input[name="voice"]:checked');
      await studio.seatVoice({ name: name.value.trim(), voice, about: about.value.trim() });
      announce(`${name.value.trim()}, an AI voice, is at the table.`);
      dialog.close();
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });

  return {
    element: dialog,
    open() {
      problem.hidden = true;
      dialog.showModal();
      name.select();
    },
    close: () => dialog.open && dialog.close(),
  };
}

export function createCrewAccessDialog({ studio, announce, onError }) {
  const closeBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close AI crew member dialog',
  }, [icon('close')]);

  const instructionsBox = el('pre', {
    className: 'crew-instructions-code',
    id: 'crew-instructions-text',
    tabindex: '0',
    'aria-label': 'Agent instructions',
  });

  const copyBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    disabled: true,
  }, [icon('copy'), el('span', { text: 'Copy agent instructions' })]);

  const feedbackEl = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });
  const statusEl = el('p', { className: 'invite-section-desc', hidden: true });

  const dialog = el('dialog', {
    className: 'studio-dialog studio-dialog-wide',
    'aria-labelledby': 'crew-access-title',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [
        el('h2', { className: 'dialog-title', id: 'crew-access-title', text: 'Add an AI crew member' }),
        closeBtn,
      ]),
      el('div', { className: 'dialog-body' }, [
        el('p', {
          className: 'invite-section-desc',
          text: 'Paste these instructions into any AI agent (Claude, Gemini, Copilot, or a script). It can watch the studio and send you suggestions here, but it can never mute anyone, change levels, or touch the show on its own.',
        }),
        statusEl,
        instructionsBox,
        el('div', { className: 'crew-access-actions' }, [copyBtn]),
        feedbackEl,
      ]),
    ]),
  ]);

  let currentText = '';

  function buildInstructions({ url, token }) {
    const cleanUrl = String(url || '').replace(/\/+$/, '');
    return [
      'You are joining an OpenStudio live radio broadcast as a crew member.',
      'You can watch the studio and suggest cues to the host; you never change the show directly.',
      '',
      `Base URL: ${cleanUrl}`,
      `Bearer token: ${token}`,
      '',
      'Always send the token in the Authorization header (never put it in a URL):',
      `  Authorization: Bearer ${token}`,
      '',
      'Endpoints:',
      '1. Current studio snapshot (GET):',
      `   curl -H "Authorization: Bearer ${token}" "${cleanUrl}/state"`,
      '',
      '2. Live event stream (GET, Server-Sent Events):',
      `   curl -N -H "Authorization: Bearer ${token}" "${cleanUrl}/events"`,
      '',
      '3. Send a cue to the host (POST):',
      `   curl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" \\`,
      `     "${cleanUrl}/cues" \\`,
      '     -d \'{"from":"Producer","severity":"info","text":"Ask about the new album."}\'',
      '',
      'Speak up only when something genuinely helps the host. Keep cues short and plain.',
    ].join('\n');
  }

  copyBtn.addEventListener('click', async () => {
    if (!currentText) return;
    const ok = await copyText(currentText);
    const msg = ok
      ? 'Agent instructions copied to clipboard.'
      : 'Select and copy the instructions above.';
    feedbackEl.textContent = msg;
    announce(msg);
  });

  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  async function open() {
    currentText = '';
    instructionsBox.textContent = '';
    instructionsBox.hidden = true;
    feedbackEl.textContent = '';
    statusEl.hidden = false;
    statusEl.textContent = 'Creating a private pass for your AI crew member…';
    copyBtn.disabled = true;

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }

    try {
      const access = await studio.crewAccess();
      currentText = buildInstructions(access);
      instructionsBox.textContent = currentText;
      instructionsBox.hidden = false;
      statusEl.hidden = true;
      copyBtn.disabled = false;
      copyBtn.focus();
    } catch (err) {
      statusEl.textContent = err?.message || 'Could not create crew access right now.';
      onError(err?.message || 'Could not create crew access right now.');
    }
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  return { element: dialog, open, close };
}

