const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const renderer = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
const social = fs.readFileSync(require.resolve('../social-upgrade.js'), 'utf8');
function media() {
  const track = { kind: 'audio', enabled: false, readyState: 'live', stop() { this.readyState = 'ended'; } };
  return { track, getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [track] };
}
function microphone() {
  const old = media(), captured = media();
  const context = { localStream: old, roomGeneration: 1, currentRoomCode: 'ABC123', micSwitchEpoch: 0, muted: true,
    requestMicStream: async () => captured, peerConnections: {}, applyMicMode() {}, showToast() {}, microphoneErrorMessage: () => 'failed',
  };
  vm.createContext(context);
  vm.runInContext(renderer.slice(renderer.indexOf('async function switchMicDevice('), renderer.indexOf('// ---- mikrofon seviye testi')), context);
  return { context, old, captured };
}
test('a pending microphone switch cannot reopen capture after leaving', async () => {
  const f = microphone(); let finish;
  f.context.requestMicStream = () => new Promise(resolve => { finish = resolve; });
  const pending = f.context.switchMicDevice('new');
  f.context.roomGeneration++; f.context.currentRoomCode = null; f.context.localStream = null;
  finish(f.captured); await pending;
  assert.equal(f.context.localStream, null); assert.equal(f.captured.track.readyState, 'ended');
});
test('latest microphone selection wins even when older capture completes later', async () => {
  const f = microphone(); let finish;
  f.context.requestMicStream = () => new Promise(resolve => { finish = resolve; });
  const first = f.context.switchMicDevice('first');
  const latest = media(); f.context.requestMicStream = async () => latest;
  await f.context.switchMicDevice('latest'); finish(f.captured); await first;
  assert.equal(f.context.localStream, latest); assert.equal(f.captured.track.readyState, 'ended');
  assert.equal(latest.track.enabled, false);
});
test('failed microphone replacement rolls back peers and releases the new device', async () => {
  const f = microphone();
  const sender = { track: f.old.track, async replaceTrack(track) { this.track = track; } };
  f.context.peerConnections = {
    a: { getSenders: () => [sender] },
    b: { getSenders: () => [{ track: f.old.track, replaceTrack: async () => { throw Error('closed'); } }] },
  };
  await f.context.switchMicDevice('new');
  assert.equal(sender.track, f.old.track); assert.equal(f.context.localStream, f.old);
  assert.equal(f.old.track.readyState, 'live'); assert.equal(f.captured.track.readyState, 'ended');
});
function screen() {
  const captured = media(), emitted = [];
  const context = { button: {}, stream: null, starting: false, currentRoomCode: 'ABC123', roomGeneration: 1,
    socket: { id: 'socket', connected: true, timeout: () => ({ emit: (name, payload, ack) => { emitted.push(name); ack(null, {}); } }) },
    chooseSource: async () => true, quality: { value: '1080:30' }, audioOption: { querySelector: () => ({ checked: false }) },
    navigator: { mediaDevices: { getDisplayMedia: async () => captured } }, video: {}, status: {},
    stop() { context.stream?.getTracks().forEach(track => track.stop()); context.stream = null; },
  };
  vm.createContext(context);
  const start = social.indexOf('  button.onclick = async () => {', social.indexOf('function ownerChanged'));
  vm.runInContext(social.slice(start, social.indexOf('\n  video.onclick', start)), context);
  return { context, captured, emitted };
}
test('leaving while source picker is open prevents a capture request', async () => {
  const f = screen(); let finish, requests = 0;
  f.context.chooseSource = () => new Promise(resolve => { finish = resolve; });
  f.context.navigator.mediaDevices.getDisplayMedia = async () => { requests++; return f.captured; };
  const pending = f.context.button.onclick(); f.context.roomGeneration++; finish(true); await pending;
  assert.equal(requests, 0); assert.equal(f.context.starting, false);
});
test('a capture returned after room switch is stopped and never published', async () => {
  const f = screen(); let finish;
  f.context.navigator.mediaDevices.getDisplayMedia = () => new Promise(resolve => { finish = resolve; });
  const pending = f.context.button.onclick(); await new Promise(setImmediate);
  f.context.roomGeneration++; f.context.currentRoomCode = 'OTHER'; finish(f.captured); await pending;
  assert.equal(f.captured.track.readyState, 'ended'); assert.equal(f.emitted.length, 0); assert.equal(f.context.stream, null);
});
test('successful capture still publishes and respects device-ended events', async () => {
  const f = screen(); await f.context.button.onclick();
  assert.equal(f.context.stream, f.captured); assert.deepEqual(f.emitted, ['screen-control']);
  assert.equal(f.context.quality.disabled, true); f.captured.track.onended();
  assert.equal(f.context.stream, null);
});
