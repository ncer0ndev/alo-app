// The analyser listens before the transmission gate. Only the destination
// track is ever handed to WebRTC. Swapping a device leaves that track intact.
(function (root) {
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const db = value => 20 * Math.log10(Math.max(0.000001, value));
  function level(node, data) {
    node.getFloatTimeDomainData(data);
    let power = 0, peak = 0;
    for (const x of data) {
      power += x * x;
      peak = Math.max(peak, Math.abs(x));
    }
    return { rms: db(Math.sqrt(power / data.length)), peak: db(peak) };
  }

  // Unity below the knee, then a smooth ceiling at -0.9 dBFS.
  // The pre-gain halves samples so a 200% boost fits the shaper's input range.
  function limit(x) {
    const a = Math.abs(x);
    return a <= 0.65 ? x : Math.sign(x) * (0.65 + 0.25 * Math.tanh((a - 0.65) / 0.25));
  }
  const curve = Float32Array.from({ length: 4097 }, (_, i) => limit(i / 1024 - 2));

  function chain(ctx, percent) {
    const gain = ctx.createGain(), limiter = ctx.createWaveShaper();
    limiter.curve = curve;
    gain.gain.value = clamp(percent, 0, 200) / 200;
    gain.connect(limiter);
    return {
      gain, limiter,
      set(value) { gain.gain.setTargetAtTime(clamp(value, 0, 200) / 200, ctx.currentTime, 0.012); },
    };
  }

  function create(stream, percent) {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    try {
      let source = ctx.createMediaStreamSource(stream);
      const pre = ctx.createAnalyser(), post = ctx.createAnalyser();
      pre.fftSize = post.fftSize = 2048;
      const samples = new Float32Array(pre.fftSize);
      const fx = chain(ctx, percent);
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 1;
      const track = dest.stream.getAudioTracks()[0];
      track.enabled = false;
      source.connect(pre);
      pre.connect(fx.gain);
      fx.limiter.connect(post);
      post.connect(dest);
      const resume = () => ctx.state === 'running' ? Promise.resolve() : ctx.resume();
      void resume().catch(() => {});
      return {
        ctx, track, stream: dest.stream, resume, set: fx.set,
        input: () => level(pre, samples),
        output: () => level(post, samples),
        replace(next) {
          const replacement = ctx.createMediaStreamSource(next);
          replacement.connect(pre);
          source.disconnect();
          source = replacement;
        },
        close() {
          track.enabled = false;
          track.stop();
          source.disconnect();
          void ctx.close().catch(() => {});
        },
      };
    } catch (err) { void ctx.close().catch(() => {}); throw err; }
  }

  function voiceThreshold(sensitivity) {
    return -28 - clamp(sensitivity, 1, 100) * 0.36;
  }

  function summarize(frames) {
    const sorted = frames.map(f => f.rms).sort((a, b) => a - b);
    const speech = sorted[Math.floor(sorted.length * 0.85)] ?? -120;
    const peak = frames.reduce((v, f) => Math.max(v, f.peak), -120);
    return { speech, peak };
  }

  // Aim for speech around -21 dBFS. Ignore isolated clicks and silence.
  function calibrate(frames) {
    const { speech, peak } = summarize(frames);
    if (frames.length < 40 || speech < -52 || frames.filter(f => f.rms > -52).length < 20) return null;
    const target = Math.min(-21 - speech, -1 - peak + 3);
    return clamp(Math.round(100 * Math.pow(10, target / 20)), 20, 200);
  }
  const api = { create, chain, limit, voiceThreshold, summarize, calibrate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.aloAudio = api;
})(globalThis);
