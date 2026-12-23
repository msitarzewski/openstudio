/**
 * Interactive Canvas Waveform for the Episode Editor.
 * Renders episode.peaks, shaded cuts, chapter markers, playhead, and drag selection.
 * Click to scrub (or inspect a cut), drag to select a range to cut or mark a chapter.
 */

import { el } from './dom.js';
import { findCutIndexAt, formatShortSeconds, formatTimecode } from './editor-model.js';

const ZOOM_LEVELS = [1, 2, 4, 8];

export function createWaveformView({
  onScrub,
  onPlayFrom,
  onCutRange,
  onRestoreCutAt,
  onSelectCut,
  onAddChapter,
}) {
  let peaks = [];
  let duration = 0;
  let cuts = [];
  let activeCutIndex = -1;
  let chapters = [];
  let currentTime = 0;
  let zoomIndex = 0;
  let selection = null; // null | { start, end }
  let selectedCut = null; // null | { start, end }
  let dragging = false;
  let dragStartTime = 0;
  let dragMoved = false;

  const canvas = el('canvas', {
    className: 'waveform-canvas',
    tabindex: '0',
    role: 'slider',
    'aria-label': 'Episode waveform. Click to jump, drag to select a section to cut, or use Left and Right arrows.',
    'aria-valuemin': '0',
    'aria-valuemax': '0',
    'aria-valuenow': '0',
  });

  const scrollWrap = el('div', { className: 'waveform-scroll' }, [canvas]);

  // Zoom controls
  const zoomOutBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Zoom out waveform',
    text: '\u2212',
    onclick: () => setZoom(zoomIndex - 1),
  });
  const zoomLabel = el('span', { className: 'waveform-zoom-label', text: '1\u00d7' });
  const zoomInBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    'aria-label': 'Zoom in waveform',
    text: '+',
    onclick: () => setZoom(zoomIndex + 1),
  });

  const hintEl = el('span', {
    className: 'waveform-hint',
    text: 'Click to jump \u00b7 Drag to cut a section',
  });

  // Selection action bar (appears when user drags a range or clicks a shaded cut)
  const selText = el('span', { className: 'waveform-sel-text' });
  const selPrimaryBtn = el('button', { type: 'button', className: 'btn btn-sm btn-primary' });
  const selChapterBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm',
    text: 'Start a chapter here',
    onclick: () => {
      if (selection) {
        onAddChapter(selection.start);
        clearSelection();
      }
    },
  });
  const selPlayBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Listen',
    onclick: () => {
      if (selection) onPlayFrom(selection.start);
    },
  });
  const selClearBtn = el('button', {
    type: 'button',
    className: 'btn btn-sm btn-ghost',
    text: 'Cancel',
    onclick: () => clearSelection(),
  });

  const selectionBar = el('div', {
    className: 'waveform-sel-bar',
    role: 'region',
    'aria-label': 'Waveform selection',
    hidden: true,
  }, [
    selText,
    el('div', { className: 'waveform-sel-actions' }, [
      selPrimaryBtn,
      selChapterBtn,
      selPlayBtn,
      selClearBtn,
    ]),
  ]);

  const container = el('section', {
    className: 'waveform-panel',
    'aria-label': 'Audio waveform',
  }, [
    el('div', { className: 'waveform-toolbar' }, [
      hintEl,
      el('div', { className: 'waveform-zoom-group' }, [zoomOutBtn, zoomLabel, zoomInBtn]),
    ]),
    scrollWrap,
    selectionBar,
  ]);

  function setZoom(nextIdx) {
    const clamped = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, nextIdx));
    if (clamped === zoomIndex) return;
    zoomIndex = clamped;
    zoomLabel.textContent = `${ZOOM_LEVELS[zoomIndex]}\u00d7`;
    zoomOutBtn.disabled = zoomIndex === 0;
    zoomInBtn.disabled = zoomIndex === ZOOM_LEVELS.length - 1;
    layoutAndDraw();
  }

  function clearSelection() {
    selection = null;
    selectedCut = null;
    updateSelectionBar();
    draw();
  }

  function updateSelectionBar() {
    if (selection) {
      const len = selection.end - selection.start;
      selectionBar.hidden = false;
      selText.textContent = `Selected ${formatTimecode(selection.start)} \u2013 ${formatTimecode(selection.end)} (${formatShortSeconds(len)})`;
      selPrimaryBtn.textContent = 'Cut selection';
      selPrimaryBtn.className = 'btn btn-sm btn-live';
      selPrimaryBtn.onclick = () => {
        if (!selection) return;
        const { start, end } = selection;
        clearSelection();
        onCutRange(start, end);
      };
      selChapterBtn.hidden = false;
      selPlayBtn.hidden = false;
    } else if (selectedCut) {
      const len = selectedCut.end - selectedCut.start;
      selectionBar.hidden = false;
      selText.textContent = `Removed section ${formatTimecode(selectedCut.start)} \u2013 ${formatTimecode(selectedCut.end)} (${formatShortSeconds(len)})`;
      selPrimaryBtn.textContent = 'Bring back';
      selPrimaryBtn.className = 'btn btn-sm btn-primary';
      selPrimaryBtn.onclick = () => {
        if (!selectedCut) return;
        const mid = (selectedCut.start + selectedCut.end) * 0.5;
        clearSelection();
        onRestoreCutAt(mid);
      };
      selChapterBtn.hidden = true;
      selPlayBtn.hidden = true;
    } else {
      selectionBar.hidden = true;
    }
  }

  function timeFromClientX(clientX) {
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !duration) return 0;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return ratio * duration;
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !duration) return;
    canvas.setPointerCapture(e.pointerId);
    dragging = true;
    dragMoved = false;
    dragStartTime = timeFromClientX(e.clientX);
    selectedCut = null;
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!dragging || !duration) return;
    const t = timeFromClientX(e.clientX);
    if (Math.abs(t - dragStartTime) > Math.max(0.12, duration * 0.002)) {
      dragMoved = true;
      selection = {
        start: Math.min(dragStartTime, t),
        end: Math.max(dragStartTime, t),
      };
      updateSelectionBar();
      draw();
    }
  });

  function finishPointer(e) {
    if (!dragging) return;
    dragging = false;
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if capture already ended
    }
    if (!dragMoved) {
      const t = timeFromClientX(e.clientX);
      const cutIdx = findCutIndexAt(cuts, t);
      if (cutIdx !== -1) {
        selection = null;
        if (typeof onSelectCut === 'function') {
          selectedCut = null;
          updateSelectionBar();
          onSelectCut(cutIdx);
        } else {
          selectedCut = cuts[cutIdx];
          updateSelectionBar();
        }
        draw();
      } else {
        clearSelection();
        onScrub(t);
      }
    }
  }

  canvas.addEventListener('pointerup', finishPointer);
  canvas.addEventListener('pointercancel', finishPointer);

  canvas.addEventListener('keydown', (e) => {
    if (!duration) return;
    const step = e.shiftKey ? 1 : 5;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onScrub(Math.max(0, currentTime - step));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      onScrub(Math.min(duration, currentTime + step));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onScrub(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      onScrub(duration);
    }
  });

  function layoutAndDraw() {
    const wrapWidth = scrollWrap.clientWidth || 720;
    const zoom = ZOOM_LEVELS[zoomIndex];
    const cssWidth = Math.max(wrapWidth, Math.round(wrapWidth * zoom));
    const cssHeight = container.classList.contains('is-primary') ? 148 : 96;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
    canvas.width = Math.round(cssWidth * dpr);
    canvas.height = Math.round(cssHeight * dpr);
    draw();
  }

  function draw() {
    const ctx = canvas.getContext('2d');
    if (!ctx || !canvas.width || !canvas.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;

    ctx.save();
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = '#0e0e16';
    ctx.fillRect(0, 0, w, h);

    // Center zero line
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const playX = duration > 0 ? (currentTime / duration) * w : 0;

    // Draw peaks bars
    const count = peaks.length;
    if (count > 0) {
      const barStep = Math.max(2, w / count);
      const barsToDraw = Math.min(count, Math.floor(w / 2));
      const stepX = w / barsToDraw;
      const barW = Math.max(1.2, stepX - 1);

      for (let i = 0; i < barsToDraw; i += 1) {
        const startIdx = Math.floor((i / barsToDraw) * count);
        const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) / barsToDraw) * count));
        let amp = 0;
        for (let j = startIdx; j < endIdx; j += 1) {
          if (peaks[j] > amp) amp = peaks[j];
        }
        const x = i * stepX;
        const barH = Math.max(3, amp * (h * 0.8));
        const y = (h - barH) / 2;
        const t = duration > 0 ? ((x + barW * 0.5) / w) * duration : 0;
        const inCut = findCutIndexAt(cuts, t) !== -1;

        if (inCut) {
          ctx.fillStyle = 'rgba(130, 126, 120, 0.24)';
        } else if (x <= playX) {
          ctx.fillStyle = '#d4a053';
        } else {
          ctx.fillStyle = '#5e6478';
        }
        ctx.fillRect(x, y, barW, barH);
      }
      void barStep;
    }

    // Shaded cuts overlay
    if (duration > 0 && cuts.length > 0) {
      cuts.forEach((cut, idx) => {
        const x1 = (cut.start / duration) * w;
        const x2 = (cut.end / duration) * w;
        const cw = Math.max(2, x2 - x1);
        const isActiveCut = idx === activeCutIndex;
        ctx.fillStyle = isActiveCut ? 'rgba(226, 54, 54, 0.36)' : 'rgba(226, 54, 54, 0.22)';
        ctx.fillRect(x1, 0, cw, h);

        ctx.fillStyle = isActiveCut ? '#e6b86e' : 'rgba(255, 138, 138, 0.72)';
        ctx.fillRect(x1, 0, cw, isActiveCut ? 3 : 2);
        ctx.fillRect(x1, h - (isActiveCut ? 3 : 2), cw, isActiveCut ? 3 : 2);
        if (isActiveCut) {
          ctx.strokeStyle = '#e6b86e';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x1 + 0.5, 0.5, Math.max(2, cw - 1), h - 1);
        }
      });
    }

    // Active drag selection highlight
    if (duration > 0 && selection) {
      const sx1 = (selection.start / duration) * w;
      const sx2 = (selection.end / duration) * w;
      ctx.fillStyle = 'rgba(230, 184, 110, 0.22)';
      ctx.fillRect(sx1, 0, Math.max(2, sx2 - sx1), h);
      ctx.strokeStyle = '#e6b86e';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(sx1 + 0.5, 0.5, Math.max(2, sx2 - sx1) - 1, h - 1);
    }

    // Chapter flags
    if (duration > 0 && chapters.length > 0) {
      for (const ch of chapters) {
        const cx = Math.round((ch.at / duration) * w) + 0.5;
        ctx.strokeStyle = 'rgba(230, 184, 110, 0.85)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx, h);
        ctx.stroke();

        ctx.fillStyle = '#e6b86e';
        ctx.beginPath();
        ctx.moveTo(cx, 0);
        ctx.lineTo(cx + 8, 5);
        ctx.lineTo(cx, 10);
        ctx.closePath();
        ctx.fill();
      }
    }

    // Playhead cursor
    if (duration > 0) {
      const px = Math.round(playX) + 0.5;
      ctx.strokeStyle = '#ece8e2';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
    }

    ctx.restore();
  }

  const resizeObs = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => layoutAndDraw())
    : null;
  if (resizeObs) resizeObs.observe(scrollWrap);

  zoomOutBtn.disabled = true;

  return {
    element: container,
    setData({ peaks: nextPeaks, duration: nextDuration, cuts: nextCuts, chapters: nextChapters, isPrimary, activeCutIndex: nextActiveCut }) {
      peaks = Array.isArray(nextPeaks) ? nextPeaks : [];
      duration = Number(nextDuration) || 0;
      cuts = Array.isArray(nextCuts) ? nextCuts : [];
      chapters = Array.isArray(nextChapters) ? nextChapters : [];
      activeCutIndex = typeof nextActiveCut === 'number' ? nextActiveCut : -1;
      container.classList.toggle('is-primary', Boolean(isPrimary));
      canvas.setAttribute('aria-valuemax', String(Math.round(duration)));
      layoutAndDraw();
    },
    setTime(sec) {
      currentTime = Math.max(0, Number(sec) || 0);
      canvas.setAttribute('aria-valuenow', String(Math.round(currentTime)));
      canvas.setAttribute('aria-valuetext', formatTimecode(currentTime));
      draw();
    },
    clearSelection,
    hasSelection: () => Boolean(selection || selectedCut),
    destroy() {
      if (resizeObs) resizeObs.disconnect();
    },
  };
}
