/**
 * Studio stage: the table.
 * - the room, lit by whoever speaks (table-scene.js)
 * - a name plate at every seat; reach for one to get that person's controls
 * - the green room strip for hosts and co-hosts
 *
 * The page works the same without the picture: plates are ordinary buttons in a list.
 */

import { clear, el, icon, linkWords, redraw, roleWords } from './dom.js';
import { createTableScene } from './table-scene.js';

export function createStageView({ studio, confirmDialog, onError }) {
  const greenroomList = el('div', { className: 'greenroom-list' });
  const greenroomStrip = el('section', {
    className: 'greenroom-strip',
    'aria-label': 'People waiting in the green room',
    hidden: true,
  }, [
    el('div', { className: 'greenroom-header' }, [el('span', { text: 'Green room' })]),
    greenroomList,
  ]);

  const scene = createTableScene({ onLayout: () => placeAll() });
  const seated = el('ul', { className: 'table-seats', 'aria-label': 'People at the table' });
  const standing = el('ul', { className: 'table-standing', 'aria-label': 'Also in the studio', hidden: true });
  // What the AI voice is saying, readable for whoever cannot hear it
  const wordsWho = el('strong');
  const wordsText = el('span');
  const words = el('p', { className: 'table-words', hidden: true }, [wordsWho, wordsText]);
  const stageWrap = el('section', { className: 'stage-wrap', 'aria-label': 'Studio' }, [
    scene.element, seated, standing,
  ]);

  const plates = new Map(); // peerId -> plate
  let openPeerId = null;
  let draggingPeerId = null;
  let canOperate = false;

  /** Run something the studio may refuse, and show why. */
  async function attempt(action, otherwise) {
    try {
      await action();
    } catch (err) {
      onError(err.message || otherwise);
    }
  }

  function toggle(peerId) {
    openPeerId = openPeerId === peerId ? null : peerId;
    for (const plate of plates.values()) showControls(plate);
    if (openPeerId) plates.get(peerId).controls.querySelector('input, button:not([hidden])')?.focus();
  }

  function showControls(plate) {
    const open = canOperate && plate.person.peerId === openPeerId;
    plate.controls.hidden = !open;
    plate.item.classList.toggle('is-open', open);
    if (canOperate) plate.button.setAttribute('aria-expanded', String(open));
    else plate.button.removeAttribute('aria-expanded');
    if (open) keepInside(plate);
  }

  /** Controls of someone at the edge must not hang outside the picture. */
  function keepInside(plate) {
    plate.controls.style.setProperty('--shift', '0px');
    const room = stageWrap.getBoundingClientRect();
    const box = plate.controls.getBoundingClientRect();
    const shift = Math.max(room.left + 8 - box.left, 0) + Math.min(room.right - 8 - box.right, 0);
    plate.controls.style.setProperty('--shift', `${Math.round(shift)}px`);
  }

  function createPlate(person) {
    const plate = { person };
    plate.name = el('span', { className: 'plate-name' });
    plate.role = el('span', { className: 'plate-role' });
    plate.note = el('span', { className: 'plate-note' });
    plate.button = el('button', {
      type: 'button',
      className: 'plate',
      onclick: () => canOperate && toggle(plate.person.peerId),
    }, [el('span', { className: 'plate-line' }, [plate.name, plate.role]), plate.note]);

    plate.gainValue = el('span', { className: 'person-gain-value' });
    const release = () => { draggingPeerId = null; };
    plate.gain = el('input', {
      type: 'range', className: 'fader', min: '0', max: '200', step: '1',
      onpointerdown: () => { draggingPeerId = plate.person.peerId; },
      onpointerup: release,
      onpointercancel: release,
      onblur: release,
      oninput: () => {
        plate.gainValue.textContent = `${plate.gain.value}%`;
        attempt(() => studio.setPersonGain(plate.person.peerId, Number(plate.gain.value)), 'Could not change the volume.');
      },
    });
    plate.mute = el('button', {
      type: 'button',
      className: 'btn btn-sm person-mute-btn',
      onclick: () => attempt(() => studio.setPersonMuted(plate.person.peerId, !plate.person.muted), 'Could not change the microphone.'),
    });
    plate.selfMuted = el('span', { className: 'person-self-muted-note', text: 'Only they can unmute' });
    plate.remove = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-ghost',
      onclick: () => remove(plate.person),
    }, [icon('personRemove')]);
    plate.controls = el('div', { className: 'plate-controls', role: 'group', hidden: true }, [
      el('div', { className: 'person-gain-row' }, [plate.gain, plate.gainValue]),
      el('div', { className: 'person-action-row' }, [plate.mute, plate.selfMuted, plate.remove]),
    ]);
    plate.item = el('li', { className: 'seat', dataset: { peerId: person.peerId } }, [plate.button, plate.controls]);
    plate.item.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || openPeerId !== plate.person.peerId) return;
      event.preventDefault();
      event.stopPropagation();
      toggle(plate.person.peerId);
      plate.button.focus();
    });
    return plate;
  }

  async function remove(person) {
    if (person.role === 'ai') {
      await attempt(() => studio.unseatVoice(), 'Could not take the AI voice off the show.');
      return;
    }
    const ok = await confirmDialog.ask({
      title: `Remove ${person.name || 'this guest'}?`,
      message: 'They will be disconnected from the studio right away.',
      cancelLabel: 'Keep in studio',
      confirmLabel: 'Remove',
      danger: true,
    });
    if (ok) await attempt(() => studio.removePerson(person.peerId), 'Could not remove that person.');
  }

  /** What a host needs to know about someone, and nothing when all is well. */
  function noteFor(person, voice) {
    if (person.muted) {
      if (person.mutedBy === 'producer') return person.isSelf || !canOperate ? 'Muted by the host' : 'You muted them';
      return person.isSelf ? 'You\u2019re muted' : 'Muted themselves';
    }
    if (person.role === 'ai') return { thinking: 'Thinking\u2026', speaking: 'Speaking' }[voice?.status] || '';
    return person.link === 'good' || person.isSelf ? '' : linkWords(person.link);
  }

  function updatePlate(plate, person, state) {
    plate.person = person;
    const name = person.name || 'Unnamed';
    const role = person.role === 'ai' ? 'AI voice' : roleWords(person.role);
    const note = noteFor(person, state.voice);
    plate.name.textContent = name;
    plate.role.textContent = person.isSelf ? 'You' : person.role === 'guest' ? '' : role;
    plate.role.hidden = !plate.role.textContent;
    plate.note.textContent = note;
    plate.note.hidden = !note;
    plate.button.setAttribute('aria-label', [name, person.isSelf && 'you', role, note || 'microphone on'].filter(Boolean).join(', '));
    plate.item.className = `seat role-${person.role}`;
    plate.item.classList.toggle('is-self', person.isSelf);
    plate.item.classList.toggle('is-muted', Boolean(person.muted));
    plate.item.dataset.link = person.link || 'good';
    plate.controls.setAttribute('aria-label', `Controls for ${name}`);

    const gain = Math.round(Number(person.gain ?? 100));
    plate.gain.setAttribute('aria-label', `Volume for ${name}`);
    if (draggingPeerId !== person.peerId) {
      plate.gain.value = String(gain);
      plate.gainValue.textContent = `${gain}%`;
    }
    const onlyThey = !person.isSelf && person.muted && person.mutedBy === 'self';
    plate.mute.hidden = onlyThey;
    plate.selfMuted.hidden = !onlyThey;
    plate.mute.setAttribute('aria-pressed', String(Boolean(person.muted)));
    clear(plate.mute);
    plate.mute.append(icon(person.muted ? 'micOff' : 'mic'), el('span', { text: person.muted ? 'Unmute' : 'Mute' }));
    plate.remove.hidden = person.isSelf;
    plate.remove.setAttribute('aria-label', `Remove ${name}`);
    showControls(plate);
  }

  function place(plate) {
    const { peerId, isSelf } = plate.person;
    const index = isSelf ? null : studio.seating.seatOf(peerId);
    const spot = index === null ? null : scene.placeOf(index);
    if (!spot) {
      plate.item.style.removeProperty('transform');
      return;
    }
    // Above the head, and never outside the picture
    const half = plate.button.offsetWidth / 2 + 6;
    const width = stageWrap.clientWidth;
    const x = Math.max(half, Math.min(width - half, spot.x));
    const y = Math.max(plate.button.offsetHeight + 6, spot.y - spot.metre * 0.21);
    plate.item.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
  }

  function placeAll() {
    for (const plate of plates.values()) place(plate);
  }

  let waitingShown = '';

  function renderWaiting(waiting, canOperate) {
    if (!canOperate || !waiting || waiting.length === 0) {
      greenroomStrip.hidden = true;
      clear(greenroomList);
      return;
    }

    const drawn = JSON.stringify(waiting);
    if (!greenroomStrip.hidden && drawn === waitingShown) return;
    waitingShown = drawn;
    greenroomStrip.hidden = false;
    redraw(greenroomList, () => drawWaiting(waiting));
  }

  function drawWaiting(waiting) {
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
    const { voice } = state;
    words.hidden = voice?.status !== 'speaking' || !voice.text;
    if (!words.hidden) {
      wordsWho.textContent = `${voice.name} (AI)`;
      wordsText.textContent = voice.text;
    }
    canOperate = state.me?.role === 'host' || state.me?.role === 'ops';
    const people = state.people || [];
    renderWaiting(state.waiting, canOperate);

    for (const [peerId, plate] of plates) {
      if (people.some((person) => person.peerId === peerId)) continue;
      plate.item.remove();
      plates.delete(peerId);
      if (openPeerId === peerId) openPeerId = null;
    }
    for (const person of people) {
      let plate = plates.get(person.peerId);
      if (!plate) {
        plate = createPlate(person);
        plates.set(person.peerId, plate);
      }
      const list = person.isSelf || studio.seating.seatOf(person.peerId) !== null ? seated : standing;
      if (plate.item.parentNode !== list) list.appendChild(plate.item);
      updatePlate(plate, person, state);
    }
    standing.hidden = !standing.childElementCount;
    scene.update({
      live: state.onAir?.status === 'live',
      me: state.me,
      people: people
        .filter((person) => !person.isSelf && studio.seating.seatOf(person.peerId) !== null)
        .map((person) => ({
          seat: studio.seating.seatOf(person.peerId), ai: person.role === 'ai', muted: person.muted, name: person.name || '',
        })),
    });
    placeAll();
  }

  /** About 20 times a second: only light, never the page. */
  function updateLevels(levels) {
    const { peerId: self } = studio.state.me;
    const bySeat = new Map([...studio.seating.seats].map(([peerId, index]) => [index, peerId]));
    scene.levels((seat) => levels.get(seat === 'me' ? self : bySeat.get(seat)) || 0);
    for (const [peerId, plate] of plates) {
      plate.item.classList.toggle('is-speaking', !plate.person.muted && (levels.get(peerId) || 0) > 0.06);
    }
  }

  /** @returns {boolean} whether something was open */
  function closeControls() {
    if (!openPeerId) return false;
    toggle(openPeerId);
    return true;
  }

  document.addEventListener('pointerdown', (event) => {
    if (openPeerId && !plates.get(openPeerId)?.item.contains(event.target)) closeControls();
  });

  return { greenroomElement: greenroomStrip, wordsElement: words, stageElement: stageWrap, render, updateLevels, closeControls };
}
