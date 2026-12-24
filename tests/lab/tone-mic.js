/**
 * Audio lab probe. Injected into a studio tab BEFORE the page's own scripts.
 *
 * - Replaces the microphone with one pure tone, from ?tone=<Hz>.
 * - Captures every path to the speakers and keeps it silent, so a lab run
 *   never makes noise in the room.
 * - window.__lab.hear([hz...]) reports, for each tone, how many separate paths
 *   to the speakers carry it, and how loud it is in dB. A correct studio gives
 *   exactly 1 path for every other person and 0 for yourself.
 *
 * Classic script, no imports: it has to run through DevTools' initScript.
 */
(() => {
  const params = new URLSearchParams(location.search);
  const tone = Number(params.get('tone')) || 0;
  const lab = (window.__lab = { tone, taps: [], errors: [], micGain: null });
  window.addEventListener('error', (e) => lab.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => lab.errors.push(String(e.reason)));
  window.alert = (m) => lab.errors.push(`alert: ${m}`);
  window.confirm = () => true;

  const realConnect = AudioNode.prototype.connect;
  const tapFor = (ctx, label) => {
    const analyser = new AnalyserNode(ctx, { fftSize: 16384, smoothingTimeConstant: 0 });
    lab.taps.push({ analyser, label });
    return analyser;
  };
  AudioNode.prototype.connect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode) {
      if (!this.__labTap) this.__labTap = tapFor(this.context, 'web-audio');
      realConnect.call(this, this.__labTap);
      // Keep the graph pulled, without sound.
      const mute = new GainNode(this.context, { gain: 0 });
      realConnect.call(this, mute);
      realConnect.call(mute, target);
      return target;
    }
    return realConnect.call(this, target, ...rest);
  };

  let elementCtx = null;
  const realPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const audible = !this.muted && this.volume > 0;
    this.muted = true;
    if (audible && this.srcObject && !this.__labTap) {
      elementCtx = elementCtx || new AudioContext();
      this.__labTap = tapFor(elementCtx, 'element');
      realConnect.call(elementCtx.createMediaStreamSource(this.srcObject), this.__labTap);
    }
    return realPlay.call(this);
  };

  if (tone) {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      await ctx.resume();
      const osc = new OscillatorNode(ctx, { frequency: tone });
      const gain = new GainNode(ctx, { gain: 0.2 });
      const out = ctx.createMediaStreamDestination();
      realConnect.call(osc, gain);
      realConnect.call(gain, out);
      osc.start();
      lab.micGain = gain.gain;
      return out.stream;
    };
  }

  // Without a real microphone permission the browser hides local addresses
  // behind mDNS names (abcd.local), which often do not resolve, so two tabs on
  // one machine never connect. ?ip=<addr>[,<addr>] names this machine's own
  // addresses; each hidden candidate is retried with every one of them.
  const ips = params.get('ip')?.split(',') || window.__labIps || [];
  if (ips.length) {
    const realAdd = RTCPeerConnection.prototype.addIceCandidate;
    RTCPeerConnection.prototype.addIceCandidate = async function (candidate) {
      const line = candidate && candidate.candidate;
      if (!line || !/ [0-9a-f-]+\.local /.test(line)) return realAdd.call(this, candidate);
      for (const ip of ips) {
        await realAdd.call(this, new RTCIceCandidate({
          candidate: line.replace(/ [0-9a-f-]+\.local /, ` ${ip} `),
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex
        }));
      }
    };
  }

  lab.hear = (tones, floorDb = -60) => {
    const result = {};
    for (const hz of tones) {
      const paths = [];
      for (const { analyser, label } of lab.taps) {
        const bins = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(bins);
        const centre = Math.round((hz * analyser.fftSize) / analyser.context.sampleRate);
        const db = Math.max(...bins.slice(centre - 3, centre + 4));
        if (db > floorDb) paths.push(`${label} ${db.toFixed(1)}dB`);
      }
      result[hz] = { copies: paths.length, paths };
    }
    return result;
  };
})();
