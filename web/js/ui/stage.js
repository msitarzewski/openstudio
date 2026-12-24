/**
 * Studio Stage:
 * - Host/Co-host Green Room waiting strip
 * - Adaptive people grid (1 to 5 people + compact 6..15 people)
 * - Tactile person tiles with voice-reactive ring driven directly by 'levels'
 */

import { clear, el, icon, initialsFor, linkWords, roleWords } from './dom.js';

export function createStageView({ studio, confirmDialog, onError }) {
  const greenroomList = el('div', { className: 'greenroom-list' });
  const greenroomStrip = el('section', {
    className: 'greenroom-strip',
    'aria-label': 'People waiting in the green room',
    hidden: true,
  }, [
    el('div', { className: 'greenroom-header' }, [
      el('span', { text: 'Green room' }),
    ]),
    greenroomList,
  ]);

  const grid = el('div', {
    className: 'stage-grid',
    role: 'list',
    'aria-label': 'People in the studio',
  });

  const stageWrap = el('section', {
    className: 'stage-wrap',
    'aria-label': 'Studio stage',
  }, [grid]);

  // Cache of rendered person tiles keyed by peerId (preserves focus, slider drag, and avoids re-render)
  const tiles = new Map();
  let draggingPeerId = null;

  function createTile(person, canOperate) {
    const ringEl = el('div', { className: 'person-voice-ring', 'aria-hidden': 'true' });
    const avatarEl = el('div', { className: 'person-avatar', 'aria-hidden': 'true' });
    const nameEl = el('span', { className: 'person-name' });
    const youEl = el('span', { className: 'person-badge', text: 'You', hidden: true });
    const roleEl = el('span', { className: 'person-badge' });

    const muteStateEl = el('span', { className: 'person-mute-state' });
    const linkDotEl = el('span', { className: 'link-dot', 'aria-hidden': 'true' });
    const linkTextEl = el('span');
    const linkStateEl = el('span', { className: 'person-link-state' }, [linkDotEl, linkTextEl]);

    const tileEl = el('article', {
      className: 'person-tile',
      role: 'listitem',
      dataset: { peerId: person.peerId, speaking: 'false' },
    }, [
      el('div', { className: 'person-head' }, [
        el('div', { className: 'person-ring-wrap' }, [ringEl, avatarEl]),
        el('div', { className: 'person-identity' }, [
          el('div', { className: 'person-name-row' }, [nameEl, youEl, roleEl]),
          el('div', { className: 'person-meta' }, [muteStateEl, linkStateEl]),
        ]),
      ]),
    ]);

    const refs = {
      tileEl,
      avatarEl,
      nameEl,
      youEl,
      roleEl,
      muteStateEl,
      linkStateEl,
      linkTextEl,
      controlsEl: null,
      gainSlider: null,
      gainValueEl: null,
      muteBtn: null,
      removeBtn: null,
      hasControls: false,
      lastPerson: person,
    };

    if (canOperate) {
      attachControls(refs);
    }

    return refs;
  }

  function attachControls(refs) {
    if (refs.hasControls) return;

    const gainValueEl = el('span', { className: 'person-gain-value', text: '100%' });
    const gainSlider = el('input', {
      id: `gain-${refs.lastPerson.peerId}`,
      type: 'range',
      className: 'fader',
      min: '0',
      max: '200',
      step: '1',
      value: '100',
      onpointerdown: () => {
        draggingPeerId = refs.lastPerson.peerId;
      },
      onpointerup: () => {
        if (draggingPeerId === refs.lastPerson.peerId) draggingPeerId = null;
      },
      onblur: () => {
        if (draggingPeerId === refs.lastPerson.peerId) draggingPeerId = null;
      },
      oninput: () => {
        const val = Number(gainSlider.value);
        gainValueEl.textContent = `${val}%`;
        try {
          studio.setPersonGain(refs.lastPerson.peerId, val);
        } catch (err) {
          onError(err.message || 'Could not change volume.');
        }
      },
    });

    const muteBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm person-mute-btn',
      'aria-pressed': 'false',
      onclick: async () => {
        const p = refs.lastPerson;
        try {
          if (p.isSelf) {
            await studio.toggleMute();
          } else {
            await studio.setPersonMuted(p.peerId, !p.muted);
          }
        } catch (err) {
          onError(err.message || 'Could not change mute state.');
        }
      },
    });

    const selfMutedNote = el('span', {
      className: 'person-self-muted-note',
      text: 'Muted themselves',
      hidden: true,
    });

    const removeBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-ghost',
      'aria-label': 'Remove person',
      onclick: async () => {
        const p = refs.lastPerson;
        const ok = await confirmDialog.ask({
          title: `Remove ${p.name || 'this guest'}?`,
          message: 'They will be disconnected from the studio right away.',
          cancelLabel: 'Keep in studio',
          confirmLabel: 'Remove',
          danger: true,
        });
        if (!ok) return;
        try {
          await studio.removePerson(p.peerId);
        } catch (err) {
          onError(err.message || 'Could not remove person.');
        }
      },
    }, [icon('personRemove')]);

    const controlsEl = el('div', { className: 'person-controls' }, [
      el('div', { className: 'person-gain-row' }, [gainSlider, gainValueEl]),
      el('div', { className: 'person-action-row' }, [muteBtn, selfMutedNote, removeBtn]),
    ]);

    refs.controlsEl = controlsEl;
    refs.gainSlider = gainSlider;
    refs.gainValueEl = gainValueEl;
    refs.muteBtn = muteBtn;
    refs.selfMutedNote = selfMutedNote;
    refs.removeBtn = removeBtn;
    refs.hasControls = true;
    refs.tileEl.appendChild(controlsEl);
  }

  function detachControls(refs) {
    if (!refs.hasControls) return;
    if (refs.controlsEl && refs.controlsEl.parentNode) {
      refs.controlsEl.parentNode.removeChild(refs.controlsEl);
    }
    refs.controlsEl = null;
    refs.gainSlider = null;
    refs.gainValueEl = null;
    refs.muteBtn = null;
    refs.selfMutedNote = null;
    refs.removeBtn = null;
    refs.hasControls = false;
  }

  function updateTile(refs, person, canOperate) {
    refs.lastPerson = person;
    const displayName = person.name || 'Unnamed';

    refs.tileEl.classList.toggle('is-muted', Boolean(person.muted));
    refs.avatarEl.textContent = initialsFor(displayName);
    refs.nameEl.textContent = displayName;
    refs.youEl.hidden = !person.isSelf;

    const roleLabel = roleWords(person.role);
    refs.roleEl.textContent = roleLabel;
    refs.roleEl.hidden = !roleLabel;
    refs.roleEl.className = `person-badge role-${person.role || 'guest'}`;

    // Plain-words mute status: distinguish self-muted vs producer-muted
    const otherSelfMuted = !person.isSelf && Boolean(person.muted) && person.mutedBy === 'self';
    const otherHostMuted = !person.isSelf && Boolean(person.muted) && person.mutedBy === 'producer';
    if (person.muted) {
      if (person.isSelf) {
        refs.muteStateEl.textContent = person.mutedBy === 'producer' ? 'Muted by host' : 'You\u2019re muted';
        refs.muteStateEl.className = person.mutedBy === 'producer'
          ? 'person-mute-state is-producer-muted'
          : 'person-mute-state is-muted';
      } else if (otherHostMuted) {
        refs.muteStateEl.textContent = canOperate ? 'You muted them' : 'Muted by host';
        refs.muteStateEl.className = 'person-mute-state is-producer-muted';
      } else {
        refs.muteStateEl.textContent = 'Muted themselves';
        refs.muteStateEl.className = 'person-mute-state is-muted';
      }
      refs.tileEl.dataset.speaking = 'false';
      refs.tileEl.style.setProperty('--voice-level', '0');
    } else {
      refs.muteStateEl.textContent = 'Mic on';
      refs.muteStateEl.className = 'person-mute-state';
    }

    // Plain-words connection quality
    const link = person.link || 'good';
    refs.linkStateEl.className = `person-link-state link-${link}`;
    refs.linkTextEl.textContent = linkWords(link);

    // Host / Co-host controls only (guests never see these)
    if (canOperate) {
      attachControls(refs);
      const gain = Math.max(0, Math.min(200, Math.round(Number(person.gain ?? 100))));
      refs.gainSlider.setAttribute('aria-label', `Volume for ${displayName}`);
      if (draggingPeerId !== person.peerId) {
        refs.gainSlider.value = String(gain);
        refs.gainValueEl.textContent = `${gain}%`;
      }

      // Host cannot unmute someone who muted themselves — offer no Unmute button in that case
      if (otherSelfMuted) {
        refs.muteBtn.hidden = true;
        refs.selfMutedNote.hidden = false;
        refs.selfMutedNote.textContent = 'Only they can unmute';
      } else {
        refs.muteBtn.hidden = false;
        refs.selfMutedNote.hidden = true;
        refs.muteBtn.setAttribute('aria-pressed', String(Boolean(person.muted)));
        refs.muteBtn.setAttribute(
          'aria-label',
          person.muted ? `Unmute ${displayName}` : `Mute ${displayName}`
        );
        clear(refs.muteBtn);
        refs.muteBtn.appendChild(icon(person.muted ? 'micOff' : 'mic'));
        refs.muteBtn.appendChild(el('span', { text: person.muted ? 'Unmute' : 'Mute' }));
      }

      refs.removeBtn.hidden = Boolean(person.isSelf);
      refs.removeBtn.setAttribute('aria-label', `Remove ${displayName} from studio`);
    } else {
      detachControls(refs);
    }
  }

  function renderWaiting(waiting, canOperate) {
    if (!canOperate || !waiting || waiting.length === 0) {
      greenroomStrip.hidden = true;
      clear(greenroomList);
      return;
    }

    greenroomStrip.hidden = false;
    clear(greenroomList);

    for (const guest of waiting) {
      const name = guest.name || 'Guest';
      const item = el('div', { className: 'greenroom-item' }, [
        el('span', { className: 'greenroom-name', text: `${name} is waiting in the green room` }),
        el('div', { className: 'greenroom-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-primary',
            text: 'Bring in',
            'aria-label': `Bring ${name} into the studio`,
            onclick: async () => {
              try {
                await studio.admit(guest.peerId);
              } catch (err) {
                onError(err.message || `Could not bring ${name} in.`);
              }
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm btn-ghost',
            text: 'Not now',
            'aria-label': `Not now for ${name}`,
            onclick: async () => {
              try {
                await studio.decline(guest.peerId);
              } catch (err) {
                onError(err.message || `Could not decline ${name}.`);
              }
            },
          }),
        ]),
      ]);
      greenroomList.appendChild(item);
    }
  }

  function render(state) {
    const canOperate = state.me?.role === 'host' || state.me?.role === 'ops';
    const people = Array.isArray(state.people) ? state.people : [];

    renderWaiting(state.waiting, canOperate);

    // Update grid count & density attributes for 1..5 and 6..15+ layouts
    const count = people.length;
    grid.dataset.count = count <= 5 ? String(Math.max(1, count)) : 'many';
    grid.dataset.density = count >= 6 ? 'compact' : 'balanced';

    const seen = new Set();
    for (const person of people) {
      seen.add(person.peerId);
      let refs = tiles.get(person.peerId);
      if (!refs) {
        refs = createTile(person, canOperate);
        tiles.set(person.peerId, refs);
        grid.appendChild(refs.tileEl);
      }
      updateTile(refs, person, canOperate);
    }

    // Remove departed peers
    for (const [peerId, refs] of tiles.entries()) {
      if (!seen.has(peerId)) {
        if (refs.tileEl.parentNode) refs.tileEl.parentNode.removeChild(refs.tileEl);
        tiles.delete(peerId);
      }
    }

    // Ensure DOM order matches people array order
    people.forEach((person, index) => {
      const refs = tiles.get(person.peerId);
      if (refs && grid.children[index] !== refs.tileEl) {
        grid.insertBefore(refs.tileEl, grid.children[index] || null);
      }
    });
  }

  /**
   * High-frequency levels update (20Hz).
   * Mutates ONLY CSS custom properties and data-speaking on cached DOM elements.
   */
  function updateLevels(levelsMap) {
    if (!levelsMap || typeof levelsMap.get !== 'function') return;
    for (const [peerId, refs] of tiles.entries()) {
      if (refs.lastPerson?.muted) {
        refs.tileEl.style.setProperty('--voice-level', '0');
        refs.tileEl.dataset.speaking = 'false';
        continue;
      }
      const raw = Number(levelsMap.get(peerId)) || 0;
      const clamped = Math.max(0, Math.min(1, raw));
      refs.tileEl.style.setProperty('--voice-level', clamped.toFixed(3));
      refs.tileEl.dataset.speaking = clamped > 0.06 ? 'true' : 'false';
    }
  }

  return {
    greenroomElement: greenroomStrip,
    stageElement: stageWrap,
    render,
    updateLevels,
  };
}
