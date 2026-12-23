/**
 * Crew side rail (desktop) / bottom sheet (phones & tablets).
 * Shows cues with sender, plain text (textContent only), one action button, and dismiss.
 * Empty state: "All good."
 * Urgent cues appear prominently and also surface in a top banner when the mobile sheet is closed,
 * never covering the bottom Mute button.
 */

import { clear, el, icon, severityWords } from './dom.js';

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

export function createCrewView({ studio, onCloseSheet, onAddCrewAgent, onError }) {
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
    className: 'btn btn-sm crew-add-btn',
    onclick: () => onAddCrewAgent(),
  }, [icon('bot'), el('span', { text: 'Add an AI crew member' })]);

  const railFooter = el('div', { className: 'crew-rail-footer' }, [addAgentBtn]);

  const rail = el('aside', {
    className: 'crew-rail',
    'aria-label': 'Crew cues',
  }, [
    el('div', { className: 'crew-rail-header' }, [
      el('div', { className: 'crew-rail-title-wrap' }, [
        el('h2', { className: 'crew-rail-title', text: 'Crew' }),
        countBadge,
      ]),
      closeBtn,
    ]),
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
    railFooter.hidden = typeof studio.crewAccess !== 'function';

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

    if (cues.length === 0) {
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
