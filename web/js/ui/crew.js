/**
 * Crew side rail (desktop) / bottom sheet (phones & tablets).
 * At the top what the producer noted while listening, at the bottom the AI voice.
 * Shows cues with sender, plain text (textContent only), one action button, and dismiss.
 * Empty state: "All good."
 * Urgent cues appear prominently and also surface in a top banner when the mobile sheet is closed,
 * never covering the bottom Mute button.
 */

import { clear, el, icon, redraw, severityWords } from './dom.js';

function formatCueTime(at) {
  if (typeof at !== 'number' || !Number.isFinite(at)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (diffSec < 10) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ago`;
}

export function createCrewView({ studio, onCloseSheet, onAddCrewAgent, onSeatVoice, onError }) {
  const title = el('h2', { className: 'crew-rail-title', text: 'Crew', tabindex: '-1' });
  const countBadge = el('span', { className: 'badge-count', hidden: true });
  const closeBtn = el('button', {
    type: 'button',
    className: 'dialog-close crew-sheet-close',
    'aria-label': 'Close crew panel',
    onclick: () => onCloseSheet(),
  }, [icon('close')]);

  const listEl = el('div', { className: 'crew-list' });

  const addAgentBtn = el('button', {
    type: 'button',
    className: 'crew-own-agent',
    text: 'Connect your own agent',
    onclick: () => onAddCrewAgent(),
  });

  const attempt = (action) => Promise.resolve(action()).catch((err) => onError(err.message || 'That did not work. Try again.'));
  const seatBtn = el('button', { type: 'button', className: 'btn btn-sm crew-add-btn', onclick: () => onSeatVoice() },
    [icon('bot'), el('span', { text: 'Seat an AI voice' })]);
  const voiceName = el('strong');
  const voiceStatus = el('span', { className: 'voice-status' });
  const question = el('input', { type: 'text', className: 'input', maxlength: '300', autocomplete: 'off', placeholder: 'Ask it something' });
  const askBtn = el('button', { type: 'submit', className: 'btn btn-sm btn-primary', text: 'Ask' });
  const hushBtn = el('button', { type: 'button', className: 'btn btn-sm btn-live', text: 'Hush', hidden: true, onclick: () => attempt(() => studio.hushVoice()) });
  const voicePanel = el('form', { className: 'voice-panel', hidden: true }, [
    el('p', { className: 'voice-line' }, [voiceName, el('span', { className: 'voice-mark', text: 'AI voice' }), voiceStatus]),
    el('div', { className: 'voice-ask' }, [question, askBtn, hushBtn]),
  ]);
  voicePanel.addEventListener('submit', (event) => {
    event.preventDefault();
    attempt(async () => {
      await studio.askVoice(question.value);
      question.value = '';
    });
  });

  const railFooter = el('div', { className: 'crew-rail-footer' }, [seatBtn, voicePanel, addAgentBtn]);

  function renderVoice(voice) {
    seatBtn.hidden = Boolean(voice);
    voicePanel.hidden = !voice;
    if (!voice) return;
    const busy = voice.status !== 'listening';
    voiceName.textContent = voice.name;
    question.setAttribute('aria-label', `Ask ${voice.name} a question`);
    voiceStatus.textContent = voice.status === 'thinking'
      ? (voice.asked ? `Thinking about ${voice.asked}\u2019s question` : 'Thinking')
      : voice.status === 'speaking' ? 'Speaking' : `Listening. Say \u201c${voice.name}\u201d to ask.`;
    const gone = busy ? askBtn : hushBtn;
    const focused = document.activeElement === gone;
    askBtn.hidden = busy;
    hushBtn.hidden = !busy;
    if (focused) (busy ? hushBtn : askBtn).focus();
  }

  const notes = el('div', { className: 'producer', hidden: true });
  let notesShown = '';

  const clock = (at) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  /** What the producer noted. Drawn only when it changed, so that nothing jumps under a finger. */
  function renderProducer(producer) {
    const drawn = JSON.stringify(producer);
    if (drawn === notesShown) return;
    notesShown = drawn;
    redraw(notes, () => drawNotes(producer), title);
  }

  function drawNotes(producer) {
    const pastOpen = Boolean(notes.querySelector('.producer-past')?.open);
    clear(notes);
    const { status = 'off', message, topic, segments = [], threads = [], question: next, moments = [] } = producer || {};
    notes.hidden = status === 'off' || (status === 'listening' && !topic && !next && !threads.length && !moments.length);
    if (notes.hidden) return;
    if (status === 'unavailable') {
      notes.append(el('p', { className: 'producer-off', text: message || 'The producer cannot listen right now.' }));
      return;
    }
    const doneBtn = (id, label) => el('button', {
      type: 'button', className: 'producer-done', 'aria-label': label, onclick: () => attempt(() => studio.producerDone(id)),
    }, [icon('check')]);
    if (topic) notes.append(el('p', { className: 'producer-topic' }, [el('span', { className: 'producer-label', text: 'Now' }), el('span', { text: topic })]));
    if (next) {
      notes.append(el('div', { className: 'producer-next' }, [
        el('span', { className: 'producer-label', text: next.for ? `Ask ${next.for}` : 'Ask next' }),
        el('p', { text: next.text }),
        doneBtn(next.id, 'Done with this question'),
      ]));
    }
    if (threads.length) {
      notes.append(el('h3', { className: 'producer-label', text: 'Still open' }), el('ul', { className: 'producer-list' }, threads.map((thread) => el('li', {}, [
        el('div', {}, [
          el('p', { text: thread.text }),
          el('p', { className: 'producer-quote', text: `${thread.who || 'Someone'}, ${clock(thread.at)}: \u201c${thread.quote}\u201d` }),
        ]),
        doneBtn(thread.id, `Done: ${thread.text}`),
      ]))));
    }
    const past = [
      ...segments.map(({ at, title }) => ({ at, title, moment: false })),
      ...moments.map(({ start, title }) => ({ at: start, title, moment: true })),
    ].sort((a, b) => b.at - a.at);
    if (past.length) {
      notes.append(el('details', { className: 'producer-past', open: pastOpen }, [
        el('summary', { text: `The show so far (${past.length})` }),
        el('ul', { className: 'producer-list' }, past.map(({ at, title, moment }) => el('li', {}, [
          el('time', { text: clock(at) }), el('span', { text: title }), moment && el('span', { className: 'producer-moment', text: 'Clip' }),
        ].filter(Boolean)))),
      ]));
    }
  }

  const asks = el('section', { className: 'producer', 'aria-label': 'Questions from listeners', hidden: true });
  let asksShown = '';

  function renderQuestions(questions = [], voice) {
    const drawn = JSON.stringify([questions, voice?.name]);
    if (drawn === asksShown) return;
    asksShown = drawn;
    redraw(asks, () => drawQuestions(questions), title);
  }

  function drawQuestions(questions) {
    clear(asks);
    asks.hidden = !questions.length;
    if (!questions.length) return;
    asks.append(el('h3', { className: 'producer-label', text: 'From listeners' }), el('ul', { className: 'producer-list' }, questions.map(({ id, name, text }) => el('li', {}, [
      el('div', {}, [el('p', { text }), el('p', { className: 'producer-quote', text: name || 'A listener' })]),
      el('button', {
        type: 'button', className: 'producer-done', 'aria-label': `Done: ${text}`, onclick: () => attempt(() => studio.questionDone(id)),
      }, [icon('check')]),
    ]))));
    if (questions.length > 3) {
      asks.append(el('button', {
        type: 'button', className: 'btn btn-sm btn-ghost', text: 'Clear all questions',
        onclick: () => attempt(() => questions.forEach(({ id }) => studio.questionDone(id))),
      }));
    }
  }

  const rail = el('aside', {
    className: 'crew-rail',
    'aria-label': 'Crew',
  }, [
    el('div', { className: 'crew-rail-header' }, [
      el('div', { className: 'crew-rail-title-wrap' }, [
        title,
        countBadge,
      ]),
      closeBtn,
    ]),
    notes,
    asks,
    listEl,
    railFooter,
  ]);

  // Top-of-stage urgent banner (visible on narrow screens when sheet is closed; never covers Mute)
  const urgentBannerMeta = el('span', { className: 'urgent-cue-meta' });
  const urgentBannerText = el('span', { className: 'urgent-cue-text' });
  const urgentBannerActions = el('div', { className: 'urgent-cue-actions' });
  const urgentBanner = el('div', {
    className: 'urgent-cue-banner',
    role: 'alert',
  }, [
    el('div', { className: 'urgent-cue-copy' }, [urgentBannerMeta, urgentBannerText]),
    urgentBannerActions,
  ]);

  function makeCueActionButtons(cue) {
    const buttons = [];
    if (cue.action && cue.action.label) {
      buttons.push(
        el('button', {
          type: 'button',
          className: `btn btn-sm btn-action ${cue.severity === 'urgent' ? 'btn-live' : 'btn-primary'}`,
          text: cue.action.label,
          onclick: async () => {
            try {
              await studio.actOnCue(cue.id);
            } catch (err) {
              onError(err.message || 'Could not run that crew suggestion.');
            }
          },
        })
      );
    }
    buttons.push(
      el('button', {
        type: 'button',
        className: 'btn btn-sm btn-ghost',
        text: 'Dismiss',
        'aria-label': `Dismiss note from ${cue.from || 'Crew'}`,
        onclick: async () => {
          try {
            await studio.dismissCue(cue.id);
          } catch (err) {
            onError(err.message || 'Could not dismiss note.');
          }
        },
      })
    );
    return buttons;
  }

  function render(state, { sheetOpen } = {}) {
    const canOperate = state.me?.role === 'host' || state.me?.role === 'ops';
    if (!canOperate) {
      rail.hidden = true;
      rail.classList.remove('is-open');
      urgentBanner.classList.remove('is-visible');
      urgentBanner.hidden = true;
      return;
    }

    rail.hidden = false;
    urgentBanner.hidden = false;
    renderVoice(state.voice);
    renderProducer(state.producer);
    renderQuestions(state.questions, state.voice);

    const rawCues = Array.isArray(state.cues) ? state.cues : [];
    // Keep urgent cues at the top while preserving newest-first order within severity
    const cues = [
      ...rawCues.filter((c) => c.severity === 'urgent'),
      ...rawCues.filter((c) => c.severity !== 'urgent'),
    ];

    rail.classList.toggle('is-open', Boolean(sheetOpen));

    const hasUrgent = cues.some((c) => c.severity === 'urgent');
    countBadge.hidden = cues.length === 0;
    countBadge.textContent = String(cues.length);
    countBadge.classList.toggle('is-urgent', hasUrgent);

    clear(listEl);

    if (cues.length === 0 && notes.hidden && asks.hidden) {
      listEl.appendChild(
        el('div', { className: 'crew-empty' }, [
          el('p', { className: 'crew-empty-title', text: 'All good.' }),
          el('p', { text: 'Your crew will speak up here only if something needs attention.' }),
        ])
      );
    } else {
      for (const cue of cues) {
        const severity = cue.severity || 'info';
        const timeStr = formatCueTime(cue.at);
        const card = el('article', {
          className: `cue-card severity-${severity}`,
          'aria-label': `${severityWords(severity)} from ${cue.from || 'Crew'}`,
        }, [
          el('div', { className: 'cue-meta' }, [
            el('span', { className: 'cue-from', text: cue.from || 'Crew' }),
            el('span', {
              className: 'cue-severity',
              text: timeStr ? `${severityWords(severity)} · ${timeStr}` : severityWords(severity),
            }),
          ]),
          el('p', { className: 'cue-text', text: cue.text || '' }),
          el('div', { className: 'cue-actions' }, makeCueActionButtons(cue)),
        ]);
        listEl.appendChild(card);
      }
    }

    // Urgent top banner when narrow sheet is closed
    const topUrgent = cues.find((c) => c.severity === 'urgent');
    const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 1024;
    if (topUrgent && isNarrow && !sheetOpen) {
      urgentBanner.classList.add('is-visible');
      urgentBannerMeta.textContent = `Urgent · ${topUrgent.from || 'Crew'}`;
      urgentBannerText.textContent = topUrgent.text || '';
      clear(urgentBannerActions);
      for (const btn of makeCueActionButtons(topUrgent)) {
        urgentBannerActions.appendChild(btn);
      }
    } else {
      urgentBanner.classList.remove('is-visible');
      clear(urgentBannerActions);
    }
  }

  return {
    railElement: rail,
    urgentBannerElement: urgentBanner,
    render,
  };
}
