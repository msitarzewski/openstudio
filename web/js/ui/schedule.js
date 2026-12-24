/**
 * "Your station" owner dialog (reachable quietly from the lobby).
 * Two parts:
 *  - Schedule: GET/PUT /api/station/schedule ({ stationKey, shows })
 *  - Friends:  GET/PUT /api/station/friends  ({ stationKey, friends: [{ url, carry }] })
 *
 * Shares localStorage 'openstudio.stationKey' with claimStation and the episode editor.
 * Never loses in-progress entries when a save is refused.
 * Only accepts http(s) URLs; renders all external text via textContent only.
 */

import { clear, el, icon } from './dom.js';

const STATION_KEY_STORAGE = 'openstudio.stationKey';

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
    // Ignore storage errors
  }
}

function normalizeHttpUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }
  } catch {
    // Invalid URL
  }
  return null;
}

function defaultDateValue() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function defaultTimeValue() {
  const d = new Date();
  const nextHour = (d.getHours() + 1) % 24;
  return `${String(nextHour).padStart(2, '0')}:00`;
}

function formatScheduledTime(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  const datePart = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const timePart = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${datePart}, ${timePart}`;
}

async function readError(res, fallback) {
  try {
    const data = await res.json();
    if (data && typeof data.message === 'string' && data.message.trim()) return data.message.trim();
    if (data && typeof data.error === 'string' && data.error.trim()) return data.error.trim();
  } catch {
    // Non-JSON error
  }
  return fallback;
}

function friendStatusNote(friend) {
  if (friend.status === 'changed') {
    return {
      text: 'Someone else is answering at this address. Remove it and add it again if you trust them.',
      cls: 'is-danger',
    };
  }
  if (friend.status === 'unreachable') {
    return { text: 'Not answering right now', cls: 'is-warn' };
  }
  if (friend.status === 'checking') {
    return { text: 'Checking station\u2026', cls: 'is-muted' };
  }
  if (friend.carry && !friend.mayCarry) {
    return { text: 'They haven\u2019t allowed this yet', cls: 'is-warn' };
  }
  if (friend.carry && friend.mayCarry) {
    return { text: 'Ready to carry their live shows', cls: 'is-good' };
  }
  return null;
}

export function createScheduleDialog({ announce = () => {} } = {}) {
  let activeTab = 'schedule'; // 'schedule' | 'friends'
  let shows = [];
  let showsDirty = false;
  let friends = [];
  let friendsDirty = false;
  let lastTrigger = null;

  const closeBtn = el('button', {
    type: 'button',
    className: 'dialog-close',
    'aria-label': 'Close Your station',
    onclick: () => dialog.close(),
  }, [icon('close')]);

  // === TABS ===
  const scheduleTabBtn = el('button', {
    type: 'button',
    role: 'tab',
    id: 'station-tab-schedule',
    className: 'station-tab-btn',
    'aria-selected': 'true',
    'aria-controls': 'station-panel-schedule',
    text: 'Schedule',
    onclick: () => switchTab('schedule'),
  });
  const friendsTabBtn = el('button', {
    type: 'button',
    role: 'tab',
    id: 'station-tab-friends',
    className: 'station-tab-btn',
    'aria-selected': 'false',
    'aria-controls': 'station-panel-friends',
    text: 'Friends',
    onclick: () => switchTab('friends'),
  });

  const tabBar = el('div', {
    className: 'station-tabs',
    role: 'tablist',
    'aria-label': 'Station sections',
  }, [
    scheduleTabBtn,
    friendsTabBtn,
    el('a', {
      className: 'station-open-link',
      href: '/listen.html',
      target: '_blank',
      rel: 'noopener noreferrer',
      text: 'Open station page \u2192',
    }),
  ]);

  tabBar.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = activeTab === 'schedule' ? 'friends' : 'schedule';
      switchTab(next);
      (next === 'schedule' ? scheduleTabBtn : friendsTabBtn).focus();
    }
  });

  // === SCHEDULE PANEL ===
  const listEl = el('div', { className: 'schedule-list' });
  const emptyEl = el('p', {
    className: 'invite-section-desc',
    text: 'No shows scheduled yet. Add one below.',
    hidden: true,
  });
  const scheduleLoadStatus = el('p', { className: 'invite-section-desc', hidden: true });

  const titleInput = el('input', {
    id: 'schedule-add-title',
    type: 'text',
    className: 'input',
    maxlength: '120',
    placeholder: 'Late Night Vinyl Hour',
  });
  const dateInput = el('input', {
    id: 'schedule-add-date',
    type: 'date',
    className: 'input',
    value: defaultDateValue(),
  });
  const timeInput = el('input', {
    id: 'schedule-add-time',
    type: 'time',
    className: 'input',
    value: defaultTimeValue(),
  });
  const weeklyCheckbox = el('input', {
    id: 'schedule-add-weekly',
    type: 'checkbox',
    className: 'schedule-checkbox',
  });
  const addErrorEl = el('p', {
    className: 'schedule-error',
    role: 'alert',
    hidden: true,
  });

  const addShowForm = el('form', {
    className: 'schedule-add-form',
    onsubmit: (e) => {
      e.preventDefault();
      addErrorEl.hidden = true;
      const title = titleInput.value.trim();
      if (!title) {
        addErrorEl.hidden = false;
        addErrorEl.textContent = 'Give the show a title.';
        titleInput.focus();
        return;
      }
      const dateVal = dateInput.value;
      const timeVal = timeInput.value;
      if (!dateVal || !timeVal) {
        addErrorEl.hidden = false;
        addErrorEl.textContent = 'Choose a date and time.';
        return;
      }
      const [year, month, day] = dateVal.split('-').map(Number);
      const [hour, minute] = timeVal.split(':').map(Number);
      const at = new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
      if (!Number.isFinite(at)) {
        addErrorEl.hidden = false;
        addErrorEl.textContent = 'Enter a valid date and time.';
        return;
      }

      shows = [...shows, { title, at, weekly: Boolean(weeklyCheckbox.checked) }]
        .sort((a, b) => a.at - b.at);
      showsDirty = true;
      titleInput.value = '';
      weeklyCheckbox.checked = false;
      saveFeedbackEl.textContent = '';
      renderScheduleList();
      announce(`Added ${title} to the schedule. Press Save to publish.`);
      titleInput.focus();
    },
  }, [
    el('h3', { className: 'invite-section-title', text: 'Add a show' }),
    el('div', { className: 'field' }, [
      el('label', { className: 'field-label', for: 'schedule-add-title', text: 'Title' }),
      titleInput,
    ]),
    el('div', { className: 'schedule-datetime-row' }, [
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'schedule-add-date', text: 'Date' }),
        dateInput,
      ]),
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'schedule-add-time', text: 'Time (your timezone)' }),
        timeInput,
      ]),
    ]),
    el('label', { className: 'schedule-weekly-label', for: 'schedule-add-weekly' }, [
      weeklyCheckbox,
      el('span', { text: 'Every week' }),
    ]),
    addErrorEl,
    el('button', { type: 'submit', className: 'btn btn-sm', text: 'Add show' }),
  ]);

  const schedulePanel = el('div', {
    id: 'station-panel-schedule',
    role: 'tabpanel',
    'aria-labelledby': 'station-tab-schedule',
    className: 'station-tabpanel',
  }, [
    scheduleLoadStatus,
    el('section', { className: 'invite-section' }, [
      el('h3', { className: 'invite-section-title', text: 'Scheduled shows' }),
      emptyEl,
      listEl,
    ]),
    el('section', { className: 'invite-section' }, [addShowForm]),
  ]);

  // === FRIENDS PANEL ===
  const friendsLoadStatus = el('p', { className: 'invite-section-desc', hidden: true });
  const friendsListEl = el('div', { className: 'schedule-list' });
  const friendsEmptyEl = el('p', {
    className: 'invite-section-desc',
    text: 'No friend stations yet. Add another OpenStudio station below to list it on your page or carry its live shows.',
    hidden: true,
  });

  const friendUrlInput = el('input', {
    id: 'friend-add-url',
    type: 'url',
    className: 'input',
    placeholder: 'https://friend-radio.example',
  });
  const friendCarryCheckbox = el('input', {
    id: 'friend-add-carry',
    type: 'checkbox',
    className: 'schedule-checkbox',
  });
  const friendAddError = el('p', {
    className: 'schedule-error',
    role: 'alert',
    hidden: true,
  });

  const addFriendForm = el('form', {
    className: 'schedule-add-form',
    onsubmit: (e) => {
      e.preventDefault();
      friendAddError.hidden = true;
      const normalized = normalizeHttpUrl(friendUrlInput.value);
      if (!normalized) {
        friendAddError.hidden = false;
        friendAddError.textContent = 'Enter a valid http:// or https:// station address.';
        friendUrlInput.focus();
        return;
      }
      if (friends.some((f) => f.url === normalized)) {
        friendAddError.hidden = false;
        friendAddError.textContent = 'That station is already in your list.';
        friendUrlInput.focus();
        return;
      }
      friends = [
        ...friends,
        {
          url: normalized,
          name: '',
          description: '',
          carry: Boolean(friendCarryCheckbox.checked),
          mayCarry: false,
          status: 'checking',
          live: null,
        },
      ];
      friendsDirty = true;
      friendUrlInput.value = '';
      friendCarryCheckbox.checked = false;
      saveFeedbackEl.textContent = '';
      renderFriendsList();
      announce('Added station to your list. Press Save friends to publish.');
      friendUrlInput.focus();
    },
  }, [
    el('h3', { className: 'invite-section-title', text: 'Add a friend station' }),
    el('div', { className: 'field' }, [
      el('label', { className: 'field-label', for: 'friend-add-url', text: 'Station address' }),
      friendUrlInput,
    ]),
    el('label', { className: 'schedule-weekly-label', for: 'friend-add-carry' }, [
      friendCarryCheckbox,
      el('span', { text: 'Play their live shows here when we have none' }),
    ]),
    friendAddError,
    el('button', { type: 'submit', className: 'btn btn-sm', text: 'Add station' }),
  ]);

  const friendsPanel = el('div', {
    id: 'station-panel-friends',
    role: 'tabpanel',
    'aria-labelledby': 'station-tab-friends',
    className: 'station-tabpanel',
    hidden: true,
  }, [
    friendsLoadStatus,
    el('section', { className: 'invite-section' }, [
      el('h3', { className: 'invite-section-title', text: 'Friend stations' }),
      friendsEmptyEl,
      friendsListEl,
    ]),
    el('section', { className: 'invite-section' }, [addFriendForm]),
  ]);

  // === SHARED STATION KEY & SAVE FOOTER ===
  const keyInput = el('input', {
    id: 'schedule-station-key',
    type: 'password',
    className: 'input',
    autocomplete: 'off',
    placeholder: 'Paste your station key',
  });
  const keyErrorEl = el('p', {
    className: 'schedule-error',
    role: 'alert',
    hidden: true,
  });
  const keySection = el('form', {
    className: 'schedule-key-section',
    hidden: true,
    onsubmit: (e) => {
      e.preventDefault();
      if (activeTab === 'friends') saveFriends();
      else saveSchedule();
    },
  }, [
    el('p', {
      className: 'invite-section-desc',
      text: 'Saving station settings needs your station key (from the server log or data/station-key).',
    }),
    el('div', { className: 'field' }, [
      el('label', { className: 'field-label', for: 'schedule-station-key', text: 'Station key' }),
      keyInput,
    ]),
    keyErrorEl,
  ]);

  const saveFeedbackEl = el('div', { className: 'invite-feedback', 'aria-live': 'polite' });
  const saveBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary',
    text: 'Save schedule',
    onclick: () => (activeTab === 'friends' ? saveFriends() : saveSchedule()),
  });

  const dialog = el('dialog', {
    className: 'studio-dialog studio-dialog-wide',
    'aria-labelledby': 'schedule-dialog-title',
  }, [
    el('div', { className: 'dialog-inner' }, [
      el('div', { className: 'dialog-header' }, [
        el('h2', { className: 'dialog-title', id: 'schedule-dialog-title', text: 'Your station' }),
        closeBtn,
      ]),
      tabBar,
      el('div', { className: 'dialog-body' }, [
        schedulePanel,
        friendsPanel,
        keySection,
        saveFeedbackEl,
      ]),
      el('div', { className: 'dialog-footer' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-ghost',
          text: 'Close',
          onclick: () => dialog.close(),
        }),
        saveBtn,
      ]),
    ]),
  ]);

  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (lastTrigger && document.contains(lastTrigger)) {
      lastTrigger.focus();
    }
    lastTrigger = null;
  });

  function switchTab(tab) {
    activeTab = tab;
    const isSchedule = tab === 'schedule';
    scheduleTabBtn.setAttribute('aria-selected', String(isSchedule));
    friendsTabBtn.setAttribute('aria-selected', String(!isSchedule));
    schedulePanel.hidden = !isSchedule;
    friendsPanel.hidden = isSchedule;
    saveBtn.textContent = isSchedule ? 'Save schedule' : 'Save friends';
    saveFeedbackEl.textContent = '';
    keyErrorEl.hidden = true;
  }

  function renderScheduleList() {
    clear(listEl);
    emptyEl.hidden = shows.length > 0;
    shows.forEach((show, idx) => {
      const row = el('div', { className: 'schedule-row' }, [
        el('div', { className: 'schedule-row-info' }, [
          el('span', { className: 'schedule-row-title', text: show.title || 'Untitled show' }),
          el('div', { className: 'schedule-row-meta' }, [
            el('span', { className: 'schedule-row-time', text: formatScheduledTime(show.at) }),
            show.weekly ? el('span', { className: 'schedule-weekly-tag', text: 'Every week' }) : null,
          ]),
        ]),
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-ghost',
          text: 'Remove',
          'aria-label': `Remove ${show.title || 'show'} from schedule`,
          onclick: () => {
            shows = shows.filter((_, i) => i !== idx);
            showsDirty = true;
            saveFeedbackEl.textContent = '';
            renderScheduleList();
            announce(`Removed ${show.title || 'show'} from the schedule.`);
          },
        }),
      ]);
      listEl.appendChild(row);
    });
  }

  function renderFriendsList() {
    clear(friendsListEl);
    friendsEmptyEl.hidden = friends.length > 0;
    friends.forEach((friend, idx) => {
      const status = friendStatusNote(friend);
      const displayName = friend.name || friend.url;
      const carryToggleId = `friend-carry-${idx}`;
      const carryCheck = el('input', {
        id: carryToggleId,
        type: 'checkbox',
        className: 'schedule-checkbox',
        checked: Boolean(friend.carry),
        onchange: () => {
          friends = friends.map((item, i) => (
            i === idx ? { ...item, carry: Boolean(carryCheck.checked) } : item
          ));
          friendsDirty = true;
          saveFeedbackEl.textContent = '';
          renderFriendsList();
        },
      });

      const row = el('div', { className: 'friend-owner-row' }, [
        el('div', { className: 'friend-owner-top' }, [
          el('div', { className: 'schedule-row-info' }, [
            el('span', { className: 'schedule-row-title', text: displayName }),
            friend.name ? el('span', { className: 'friend-owner-url', text: friend.url }) : null,
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-ghost',
            text: 'Remove',
            'aria-label': `Remove ${displayName}`,
            onclick: () => {
              friends = friends.filter((_, i) => i !== idx);
              friendsDirty = true;
              saveFeedbackEl.textContent = '';
              renderFriendsList();
              announce(`Removed ${displayName}.`);
            },
          }),
        ]),
        status ? el('p', { className: `friend-status-note ${status.cls}`, text: status.text }) : null,
        el('label', { className: 'schedule-weekly-label friend-carry-label', for: carryToggleId }, [
          carryCheck,
          el('span', { text: 'Play their live shows here when we have none' }),
        ]),
      ]);
      friendsListEl.appendChild(row);
    });
  }

  async function saveWithStationKey(endpoint, payload, { label, onSuccess }) {
    keyErrorEl.hidden = true;
    saveFeedbackEl.textContent = '';

    let key = loadStationKey() || keyInput.value.trim();
    if (!key) {
      keySection.hidden = false;
      keyErrorEl.hidden = false;
      keyErrorEl.textContent = 'Enter your station key to save.';
      keySection.scrollIntoView({ block: 'nearest' });
      keyInput.focus();
      return;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving\u2026';
    try {
      const res = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stationKey: key, ...payload }),
      });
      if (!res.ok) {
        const msg = await readError(res, `Could not save ${label}.`);
        // Never lose entries when save is refused
        if (res.status === 401 || res.status === 403) {
          saveStationKey('');
          keyInput.value = '';
        }
        keySection.hidden = false;
        keyErrorEl.hidden = false;
        keyErrorEl.textContent = msg;
        keySection.scrollIntoView({ block: 'nearest' });
        keyInput.focus();
        announce(msg);
        return;
      }
      const data = await res.json();
      saveStationKey(key);
      keyInput.value = '';
      keySection.hidden = true;
      onSuccess(data);
    } catch {
      keySection.hidden = false;
      keyErrorEl.hidden = false;
      keyErrorEl.textContent = 'Could not reach the station. Your changes are still here — try again.';
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = activeTab === 'friends' ? 'Save friends' : 'Save schedule';
    }
  }

  function saveSchedule() {
    return saveWithStationKey('/api/station/schedule', { shows }, {
      label: 'the schedule',
      onSuccess: (data) => {
        if (Array.isArray(data?.shows)) {
          shows = data.shows.map((s) => ({
            title: String(s.title || ''),
            at: Number(s.at),
            weekly: Boolean(s.weekly),
          })).sort((a, b) => a.at - b.at);
        }
        showsDirty = false;
        renderScheduleList();
        saveFeedbackEl.textContent = 'Schedule saved.';
        announce('Schedule saved.');
      },
    });
  }

  function saveFriends() {
    const cleanFriends = friends.map(({ url, carry }) => ({ url, carry: Boolean(carry) }));
    return saveWithStationKey('/api/station/friends', { friends: cleanFriends }, {
      label: 'friends',
      onSuccess: (data) => {
        if (Array.isArray(data?.friends)) {
          friends = data.friends;
        }
        friendsDirty = false;
        renderFriendsList();
        saveFeedbackEl.textContent = 'Friends saved.';
        announce('Friends saved.');
      },
    });
  }

  async function loadSchedule() {
    if (showsDirty) {
      scheduleLoadStatus.hidden = true;
      return;
    }
    scheduleLoadStatus.hidden = false;
    scheduleLoadStatus.textContent = 'Loading schedule\u2026';
    try {
      const res = await fetch('/api/station/schedule', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        shows = Array.isArray(data?.shows)
          ? data.shows.map((s) => ({
            title: String(s.title || ''),
            at: Number(s.at),
            weekly: Boolean(s.weekly),
          })).sort((a, b) => a.at - b.at)
          : [];
        scheduleLoadStatus.hidden = true;
      } else {
        scheduleLoadStatus.textContent = 'Could not load the current schedule.';
      }
    } catch {
      scheduleLoadStatus.textContent = 'Could not reach the station to load the schedule.';
    }
    renderScheduleList();
  }

  async function loadFriends() {
    if (friendsDirty) {
      friendsLoadStatus.hidden = true;
      return;
    }
    friendsLoadStatus.hidden = false;
    friendsLoadStatus.textContent = 'Loading friend stations\u2026';
    try {
      const res = await fetch('/api/station/friends', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        friends = Array.isArray(data?.friends) ? data.friends : [];
        friendsLoadStatus.hidden = true;
      } else {
        friendsLoadStatus.textContent = 'Could not load friend stations.';
      }
    } catch {
      friendsLoadStatus.textContent = 'Could not reach the station to load friends.';
    }
    renderFriendsList();
  }

  async function open(triggerEl, initialTab = 'schedule') {
    lastTrigger = triggerEl || document.activeElement;
    addErrorEl.hidden = true;
    friendAddError.hidden = true;
    keyErrorEl.hidden = true;
    saveFeedbackEl.textContent = '';
    keySection.hidden = Boolean(loadStationKey());
    dateInput.value = defaultDateValue();
    timeInput.value = defaultTimeValue();
    switchTab(initialTab);

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }

    await Promise.all([loadSchedule(), loadFriends()]);
    if (activeTab === 'friends') {
      friendUrlInput.focus();
    } else {
      titleInput.focus();
    }
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  return { element: dialog, open, close };
}
