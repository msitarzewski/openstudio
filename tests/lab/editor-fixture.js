/**
 * Development-only Episode Editor Fixture.
 * Provides a fake Episode API with realistic transcript, filler words ("um", "uh"),
 * long silences, waveform peaks, synthetic playable WAV audio, and a 20,000-word stress mode.
 *
 * Never loaded by the shipped app.
 */

import { computeEditedDuration, normalizeChapters, normalizeCuts } from '../../web/js/ui/editor-model.js';

const SPEAKERS = [
  { id: 'spk-host', name: 'Mina Solis' },
  { id: 'spk-guest1', name: 'Devon Park' },
  { id: 'spk-guest2', name: 'Sasha Novak' },
];

const SAMPLE_LINES = [
  ['spk-host', 'Welcome back to Midnight Pirate FM. Tonight we are, um, talking about late-night community radio and why live voices still matter.'],
  ['spk-guest1', 'Thanks for having me, Mina. Uh, honestly, when I first plugged in a microphone in my apartment, I had no idea anyone would listen.'],
  ['spk-host', 'And yet forty people tuned in on the very first night. Tell us, um, what happened when the power flickered right before the second song?'],
  ['spk-guest2', 'Oh I remember that! We had, uh, maybe three seconds of dead air and Devon started humming the station jingle into a backup recorder.'],
  ['spk-guest1', 'Hey, it worked! Nobody hung up, and half the chat thought it was an intentional lo-fi transition.'],
  ['spk-host', 'That is the magic of live radio. You do not need a marble studio or, um, a ten-thousand-dollar mixing console. You just need honest audio and a story worth staying up for.'],
  ['spk-guest2', 'Totally agree. And being able to clean up a couple of long pauses afterward without learning complicated audio software makes publishing the podcast version effortless.'],
  ['spk-host', 'Let us take a short breather and then dive into listener calls from around the city.'],
];

function buildTranscriptAndSilences(repeatCount = 1) {
  const words = [];
  const silences = [];
  let t = 0.4;
  let idNum = 1;

  for (let rep = 0; rep < repeatCount; rep += 1) {
    for (let li = 0; li < SAMPLE_LINES.length; li += 1) {
      const [speaker, line] = SAMPLE_LINES[li];
      const tokens = line.split(/\s+/);
      for (const token of tokens) {
        const dur = 0.22 + Math.min(0.32, token.length * 0.025);
        words.push({
          id: `w-${idNum}`,
          start: Math.round(t * 1000) / 1000,
          end: Math.round((t + dur) * 1000) / 1000,
          text: token,
          speaker,
        });
        idNum += 1;
        t += dur + 0.07;
      }
      // Insert realistic long pauses every couple paragraphs
      const gap = li % 2 === 1 ? 2.4 : 0.7;
      if (gap >= 1.2) {
        silences.push({
          start: Math.round(t * 1000) / 1000,
          end: Math.round((t + gap) * 1000) / 1000,
        });
      }
      t += gap;
    }
  }

  return { words, silences, duration: Math.round((t + 1) * 10) / 10 };
}

function buildPeaks(duration, count = 1200) {
  const peaks = [];
  for (let i = 0; i < count; i += 1) {
    const u = i / count;
    const env = 0.25 + 0.6 * Math.abs(Math.sin(u * 47.3) * Math.cos(u * 13.7));
    const dip = (i % 90 > 78) ? 0.06 : 1;
    peaks.push(Math.round(Math.min(1, Math.max(0.03, env * dip)) * 1000) / 1000);
  }
  void duration;
  return peaks;
}

/**
 * Generates a lightweight silent/gentle-tone WAV Blob URL so <audio> playback
 * and cut-skipping work for real inside the browser fixture without network files.
 */
function makeSyntheticWavUrl(durationSec = 60) {
  const sampleRate = 8000;
  const clampedDur = Math.min(90, Math.max(10, Math.ceil(durationSec)));
  const numSamples = sampleRate * clampedDur;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  // Very quiet warm hum pulse so playback time advances cleanly
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const s = Math.sin(2 * Math.PI * 220 * t) * 0.03 * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * t));
    view.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
}

export function createFakeEditorApi(scenario = 'ready') {
  const isLarge = scenario === 'large-20k';
  const built = buildTranscriptAndSilences(isLarge ? 120 : 2);
  const wavUrl = makeSyntheticWavUrl(built.duration);

  const initialCuts = scenario === 'ready' || scenario === 'rendered' || scenario === 'published'
    ? [{ start: 13.8, end: 24.5 }] // crosses from Devon Park into Mina Solis to verify cross-speaker cut!
    : [];

  let state = {
    id: 'ep-midnight-042',
    title: 'Late Night Pirate Radio & Community Voices',
    description: 'Mina, Devon, and Sasha talk about running a late-night community station from an apartment desk.',
    author: 'Midnight Pirate FM',
    createdAt: Date.now() - 3600_000,
    status: scenario === 'preparing'
      ? 'preparing'
      : scenario === 'rendered' || scenario === 'published'
        ? 'rendered'
        : 'ready',
    progress: scenario === 'preparing' ? 0.58 : null,
    message: null,
    duration: built.duration,
    source: 'originals',
    transcript: scenario === 'no-transcript' ? 'unavailable' : 'ready',
    words: scenario === 'no-transcript' ? [] : built.words,
    speakers: SPEAKERS,
    peaks: buildPeaks(built.duration, 1500),
    silences: built.silences,
    cuts: initialCuts,
    chapters: [
      { at: 0.4, title: 'Opening & first broadcast stories' },
      { at: Math.min(built.duration - 2, 24.5), title: 'Why live voices still matter' },
    ],
    editedDuration: computeEditedDuration(built.duration, initialCuts),
    published: scenario === 'published'
      ? { at: Date.now() - 60_000, url: '/episodes/ep-midnight-042.mp3' }
      : null,
    deletesAt: scenario === 'published'
      ? null
      : scenario === 'expiring-soon'
        ? Date.now() + 5 * 86_400_000
        : Date.now() + 89 * 86_400_000,
    feedUrl: '/podcast.xml',
  };

  let renderTick = 0;

  return {
    getState: () => state,
    async getEpisode() {
      if (state.status === 'rendering') {
        renderTick += 1;
        if (renderTick >= 2) {
          state = { ...state, status: 'rendered', progress: null };
        } else {
          state = { ...state, progress: 0.62 };
        }
      }
      return { ...state };
    },
    async patchEpisode(_id, _token, patch) {
      const cuts = patch.cuts !== undefined ? normalizeCuts(patch.cuts, state.duration) : state.cuts;
      const chapters = patch.chapters !== undefined ? normalizeChapters(patch.chapters, state.duration) : state.chapters;
      state = {
        ...state,
        ...patch,
        cuts,
        chapters,
        editedDuration: computeEditedDuration(state.duration, cuts),
        deletesAt: state.published ? null : Date.now() + 90 * 86_400_000,
      };
      return { ...state };
    },
    async renderEpisode() {
      renderTick = 0;
      state = { ...state, status: 'rendering', progress: 0.25 };
      return { ...state };
    },
    async publishEpisode(_id, _token, stationKey) {
      if (!stationKey || stationKey.trim().length < 4) {
        const err = new Error('That station key did not match.');
        err.status = 403;
        throw err;
      }
      state = {
        ...state,
        published: { at: Date.now(), url: `/episodes/${state.id}.mp3` },
        deletesAt: null,
      };
      return { ...state };
    },
    async unpublishEpisode() {
      state = {
        ...state,
        published: null,
        deletesAt: Date.now() + 90 * 86_400_000,
      };
      return { ...state };
    },
    async deleteEpisode() {
      if (state.published) {
        const err = new Error('This episode is published. Remove it from the podcast feed before deleting it.');
        err.status = 409;
        throw err;
      }
      return { deleted: true };
    },
    async suggestNotes(_id, _token, { signal } = {}) {
      if (scenario === 'slow-llm') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 60_000);
          signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      if (scenario === 'no-llm') {
        throw new Error('No local language model is running. Start Ollama to generate suggestions, or fill in the details yourself.');
      }
      return {
        title: 'Why Late-Night Community Radio Still Matters',
        description: 'Mina, Devon, and Sasha share stories from their first apartment broadcast, power-flicker recoveries, and how live voices build real community.',
        chapters: [
          { at: 0.4, title: 'Welcome to Midnight Pirate FM' },
          { at: 9.2, title: 'Plugging in a mic for the first time' },
          { at: 28.5, title: 'The power flicker & lo-fi transition' },
          { at: 46.0, title: 'Why live audio beats perfection' },
        ],
      };
    },
    audioUrl() {
      return wavUrl;
    },
    fileUrl() {
      return wavUrl;
    },
  };
}
