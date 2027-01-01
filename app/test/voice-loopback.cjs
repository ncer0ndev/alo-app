// Run with Electron. Isolated profile, no account, hardware capture or external ICE.
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'alo-voice-loop-')));
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
async function simulate() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ensure = (truth, message) => { if (!truth) throw Error(message); };
  const ctx = new AudioContext(), osc = ctx.createOscillator(), input = ctx.createGain();
  const device = ctx.createMediaStreamDestination();
  input.gain.value = 0.06;
  osc.connect(input).connect(device);
  osc.start();
  await ctx.resume();
  // Hidden Electron windows must use the desktop gate, not the mobile
  // background policy that intentionally keeps the mic active.
  window.api = { unregisterPttShortcut() {} };
  saveSetting('username', 'tester');
  saveSetting('micMode', 'always');
  localStream = device.stream;
  currentRoomCode = 'TEST00';
  applyMicMode();
  await wait(400);
  const start = micGraph.output().rms;
  ensure(start > -29 && start < -26, 'unexpected unity gain ' + start);
  setMicGain(200);
  await wait(300);
  const boosted = micGraph.output().rms;
  ensure(Math.abs(boosted - start - 6) < 0.5, 'gain did not double');
  input.gain.value = 1;
  await wait(300);
  ensure(micGraph.output().peak < -0.8, 'limiter missed peak');
  input.gain.value = 0.06;
  setMicGain(100);
  saveSetting('micMode', 'voice');
  applyMicMode();
  await wait(400);
  ensure(micGraph.track.enabled, 'speech not detected');
  input.gain.value = 0;
  await wait(700);
  ensure(!micGraph.track.enabled && device.stream.getAudioTracks()[0].enabled, `silence: input=${device.stream.getAudioTracks()[0].enabled}, output=${micGraph.track.enabled}, level=${micGraph.output().rms}, frames=${vadRafId}`);
  input.gain.value = 0.06;
  await wait(400);
  ensure(micGraph.track.enabled, 'voice did not resume');
  toggleMute();
  await wait(200);
  ensure(!micGraph.track.enabled, 'mute bypassed');
  toggleMute();
  await wait(350);
  ensure(micGraph.track.enabled, 'voice did not recover after unmute');
  saveSetting('micMode', 'always');
  applyMicMode();

  iceServers = [];
  const a = createPeerConnection('local-peer');
  const b = new RTCPeerConnection({ iceServers: [] });
  const connect = async (sender, receiver, sdp) => {
    await sender.setLocalDescription(sdp);
    for (let i = 0; i < 80 && sender.iceGatheringState !== 'complete'; i++) await wait(50);
    await receiver.setRemoteDescription(sender.localDescription);
  };
  const received = ctx.createAnalyser();
  const playback = new Audio();
  playback.muted = true;
  b.ontrack = e => {
    playback.srcObject = e.streams[0];
    playback.play().catch(()=>{});
    ctx.createMediaStreamSource(e.streams[0]).connect(received);
  };
  await connect(a, b, await a.createOffer());
  await connect(b, a, await b.createAnswer());
  const sample = () => {
    const data = new Float32Array(received.fftSize);
    received.getFloatTimeDomainData(data);
    return Math.max(...data);
  };
  for (let i = 0; i < 80 && sample() < 0.01; i++) await wait(75);
  const remote = sample();
  if (remote <= 0.01) {
    const rows = [...(await b.getStats()).values()].filter(r => r.type === 'inbound-rtp');
    throw Error(JSON.stringify({ remote, a: a.connectionState, b: b.connectionState,
      state:ctx.state, sending:micGraph.track.enabled, rms:micGraph.output().rms,
      inputs: rows.map(r=>[r.packetsReceived, r.audioLevel, r.totalAudioEnergy]) }));
  }
  toggleMute(); await wait(850);
  ensure(sample() < 0.004, 'remote still received sound while muted');
  toggleMute(); await wait(700);
  ensure(sample() > 0.01, 'remote did not recover');
  ensure(a.getSenders()[0].track === micGraph.track, 'raw microphone sent');
  // Exercise the playback path above 100% without playing to the speakers.
  const remoteStream = playback.srcObject;
  const player = audioElements.listener = new Audio();
  participantNames.listener = 'listener';
  player.srcObject = remoteStream;
  muteAllBtn.dataset.state = 'muted';
  setupSpeakingDetector('listener', remoteStream);
  setParticipantVolume('listener', 200);
  ensure(player.muted, 'boost bypassed mute all');
  playback.pause();
  playback.srcObject = null;
  const boostedReceiver = ctx.createAnalyser();
  ctx.createMediaStreamSource(player.srcObject).connect(boostedReceiver);
  await wait(1000);
  const points = new Float32Array(boostedReceiver.fftSize);
  boostedReceiver.getFloatTimeDomainData(points);
  const amplified = Math.max(...points);
  ensure(amplified > remote * 1.6 && amplified < remote * 2.5, 'incoming boost failed: ' + amplified);
  setParticipantVolume('listener', 100);
  ensure(player.srcObject === remoteStream && player.muted, 'unity playback did not restore');
  cleanupPeer('listener');
  const graph = micGraph;
  await startMicTest('listen');
  ensure(monitorAudio && !monitorAudio.paused, 'local monitor did not start');
  stopLevelMeter();
  ensure(!monitorAudio && graph.track.readyState === 'live', 'monitor affected call');
  await startMicTest('calibrate');
  await wait(6400);
  ensure(!calibrating && savedMicGain() > 180, 'speech calibration did not apply: ' + micTestFeedback.textContent);
  b.close();
  teardownCurrentRoomState();
  ensure(graph.track.readyState === 'ended', 'microphone output still running');
  osc.stop();
  await ctx.close();
  return { start, boosted, remote, amplified, passed: true };
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: {
    partition: 'voice-loop', sandbox: true, backgroundThrottling: false,
  } });
  const web = win.webContents;
  web.setAudioMuted(true);
  web.session.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  web.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, cb) => cb({ cancel: true }));
  await win.loadFile(path.resolve(__dirname, '../index.html'));
  console.log('LOOPBACK', JSON.stringify(await web.executeJavaScript('(' + simulate.toString() + ')()', true)));
  app.quit();
}).catch(err => { console.error(err.message); app.exit(1); });
setTimeout(() => app.exit(2), 30000);
