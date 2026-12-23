/**
 * Streaming Edited-Audio Playback Engine.
 * Streams the uncut audio via <audio> HTTP Range requests (never decodes 2-hour files
 * into RAM) and skips cut regions smoothly with lookahead + micro-mute to avoid clicks.
 */

import { findNextPlayableTime } from './editor-model.js';

export function createEditorPlayer({ onTime, onPlayState, onError }) {
  const audio = document.createElement('audio');
  audio.preload = 'metadata';
  audio.playsInline = true;

  let cuts = [];
  let duration = 0;
  let rafId = null;
  let skipping = false;
  let desiredRate = 1;
  let stopAtTime = null;

  function stopLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function skipIfInCut(lookahead = 0.045) {
    if (skipping || !cuts.length) return false;
    const now = audio.currentTime;
    const jumpTo = findNextPlayableTime(now, cuts, lookahead);
    if (jumpTo === null) return false;

    const endLimit = (duration || audio.duration || Infinity) - 0.05;
    if (jumpTo >= endLimit) {
      audio.pause();
      audio.currentTime = Math.max(0, endLimit);
      onTime(audio.currentTime);
      return true;
    }

    skipping = true;
    audio.muted = true;
    try {
      audio.currentTime = jumpTo;
    } catch {
      skipping = false;
      audio.muted = false;
      return false;
    }
    onTime(jumpTo);
    return true;
  }

  function tick() {
    if (audio.paused) {
      stopLoop();
      return;
    }
    if (stopAtTime !== null && audio.currentTime >= stopAtTime) {
      stopAtTime = null;
      audio.pause();
      onTime(audio.currentTime);
      return;
    }
    if (!skipIfInCut(0.045)) {
      onTime(audio.currentTime);
    }
    rafId = requestAnimationFrame(tick);
  }

  audio.addEventListener('seeked', () => {
    if (skipping) {
      skipping = false;
      audio.muted = false;
    }
    onTime(audio.currentTime);
  });

  audio.addEventListener('play', () => {
    audio.playbackRate = desiredRate;
    skipIfInCut(0.02);
    onPlayState(true);
    stopLoop();
    rafId = requestAnimationFrame(tick);
  });

  audio.addEventListener('pause', () => {
    skipping = false;
    audio.muted = false;
    stopLoop();
    onPlayState(false);
    onTime(audio.currentTime);
  });

  audio.addEventListener('ended', () => {
    skipping = false;
    audio.muted = false;
    stopLoop();
    onPlayState(false);
  });

  audio.addEventListener('timeupdate', () => {
    if (!audio.paused) {
      skipIfInCut(0.05);
    }
    onTime(audio.currentTime);
  });

  audio.addEventListener('error', () => {
    if (audio.getAttribute('src')) {
      onError('Could not load the show audio. Check your connection and try again.');
    }
  });

  return {
    setSource(url, dur) {
      duration = Number(dur) || 0;
      if (url && audio.getAttribute('src') !== url) {
        audio.src = url;
        audio.load();
      }
    },
    setCuts(nextCuts, dur) {
      cuts = Array.isArray(nextCuts) ? nextCuts : [];
      if (typeof dur === 'number' && dur > 0) duration = dur;
      if (!audio.paused) skipIfInCut(0.02);
    },
    setRate(rate) {
      desiredRate = Number(rate) || 1;
      audio.playbackRate = desiredRate;
    },
    getCurrentTime() {
      return audio.currentTime || 0;
    },
    isPlaying() {
      return !audio.paused;
    },
    async playFrom(seconds) {
      stopAtTime = null;
      const dur = duration || audio.duration || 0;
      let target = Math.max(0, Math.min(dur || Infinity, seconds));
      const nextPlayable = findNextPlayableTime(target, cuts, 0);
      if (nextPlayable !== null) target = nextPlayable;
      try {
        audio.currentTime = target;
      } catch {
        // Seek will apply once metadata is ready
      }
      onTime(target);
      try {
        await audio.play();
      } catch {
        // Autoplay or transient play abort
      }
    },
    /**
     * Play ~1.5s before a cut, skip seamlessly across the cut, and stop ~1.8s after
     * so the editor can immediately judge the join.
     */
    async playAround(cutStart, cutEnd) {
      const dur = duration || audio.duration || Infinity;
      const startAt = Math.max(0, cutStart - 1.5);
      stopAtTime = Math.min(dur - 0.05, cutEnd + 1.8);
      let target = startAt;
      const nextPlayable = findNextPlayableTime(target, cuts, 0);
      if (nextPlayable !== null && nextPlayable < cutStart) target = nextPlayable;
      try {
        audio.currentTime = target;
      } catch {
        // Ignore before metadata
      }
      onTime(target);
      try {
        await audio.play();
      } catch {
        stopAtTime = null;
      }
    },
    async togglePlay() {
      stopAtTime = null;
      if (audio.paused) {
        const nextPlayable = findNextPlayableTime(audio.currentTime, cuts, 0);
        if (nextPlayable !== null) {
          const endLimit = (duration || audio.duration || Infinity) - 0.05;
          audio.currentTime = nextPlayable >= endLimit ? 0 : nextPlayable;
        }
        try {
          await audio.play();
        } catch {
          onError('Press play again to start listening.');
        }
      } else {
        audio.pause();
      }
    },
    seek(seconds) {
      const dur = duration || audio.duration || Infinity;
      const clamped = Math.max(0, Math.min(dur, seconds));
      try {
        audio.currentTime = clamped;
      } catch {
        // Ignore before metadata
      }
      onTime(clamped);
    },
    skipBy(deltaSec) {
      this.seek((audio.currentTime || 0) + deltaSec);
    },
    pause() {
      audio.pause();
    },
    destroy() {
      stopLoop();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    },
  };
}
