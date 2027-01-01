const test = require('node:test');
const assert = require('node:assert/strict');
const audio = require('../voice-audio');
const { probeTurn, summarizeStats, createRecovery } = require('../call-health');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../renderer.js'), 'utf8');
function load(context, start, end) {
  vm.runInNewContext(source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))), context);
}

test('soft peak limiter preserves quiet speech and bounds both polarities', () => {
  for (let i = 0; i <= 200; i++) {
    const x = i / 100;
    assert.ok(audio.limit(x) <= .9);
    assert.equal(audio.limit(x), -audio.limit(-x));
    if (x <= .65) assert.equal(audio.limit(x), x);
  }
});
test('calibration handles quiet speech, loud speech, isolated clicks and silence', () => {
  const frames = (rms, peak = rms + 8) => Array.from({ length: 150 }, () => ({ rms, peak }));
  assert.equal(audio.calibrate(frames(-31)), 200);
  assert.equal(audio.calibrate(frames(-21)), 100);
  assert.ok(audio.calibrate(frames(-14)) < 100);
  assert.equal(audio.calibrate([...frames(-100), {rms:-5,peak:0}]), null);
  assert.ok(audio.voiceThreshold(100) < audio.voiceThreshold(50));
});
test('global mute survives new tracks and volume changes without undoing individual mute', () => {
  const g = { muteAllBtn:{dataset:{}}, audioElements:{a:{}}, participantNames:{a:'a',b:'b'},
    participantVolumes:{}, savedParticipantVolume:()=>100, getSession:()=>({username:'self'}),
    localStorage:{getItem:key=>key.endsWith(':b')?'true':null}, peerAnalysers:{} };
  load(g, 'function participantMuted(', 'const pendingCandidates');
  load(g, 'function muteAllIncoming(', 'async function kickParticipant(');
  g.muteAllIncoming();
  g.audioElements.b = {};
  g.participantVolumes.a = 160;
  g.applyParticipantVolume('a', 'a');
  g.applyParticipantVolume('b', 'b');
  assert.ok(g.audioElements.a.muted && g.audioElements.b.muted);
  assert.equal(g.audioElements.a.volume, 1);
  g.muteAllIncoming();
  assert.equal(g.audioElements.a.muted, false);
  assert.equal(g.audioElements.b.muted, true);
});
test('automatic recovery skips healthy peers and manual request remains available', async () => {
  let offers = 0;
  const c = createRecovery({getState:()=> 'connected',negotiate:async()=>{offers++;}});
  await c.recover(false);
  assert.equal(offers,0);
  await c.recover(true);
  assert.equal(offers,1);
});
test('peer failure does not block a different peer or require a room rejoin', async () => {
  const called = [], retried = [];
  const ctx = {roomGeneration:1,currentRoomCode:'ROOM',socket:{id:'s',connected:true},
    addParticipant(){},callPeer:async id=>{ called.push(id); if(id==='bad')throw Error('offer'); },
    peerConnections:{bad:{aloRecovery:{recover:()=>retried.push('bad')}}}};
  load(ctx, 'async function connectRoomPeers(', 'async function restoreCallMicrophone(');
  await ctx.connectRoomPeers([{id:'bad'},{id:'good'}],1,'s');
  assert.deepEqual(called,['bad','good']);
  assert.deepEqual(retried,['bad']);
});
test('room join releases the lock and microphone even if setup throws or finishes after leave', async () => {
  for (const channel of [null, {channelId:42}]) {
    let stopped = false;
    const ctx = {currentRoomCode:null, localStream:null, joining:false, socket:{connected:true,id:'s'}, roomGeneration:1,
      acquireMicStream: async()=>({ getTracks:()=>[{stop(){stopped=true;}}] }),
      joinRoomAck:async()=>({roomCode:'TEST'}), emitWithTimeout:async()=>({roomCode:'CH42'}),
      teardownCurrentRoomState(keep=false){ctx.roomGeneration++;ctx.joining=keep;ctx.currentRoomCode=null;ctx.localStream=null;},
      applyMicMode(){throw Error('audio unavailable');},showToast(){},resetChat(){},setCallAudioSession(){}};
    load(ctx,'async function joinVoice(', 'function joinRoomWithCode(');
    assert.equal(await ctx.joinVoice({channel,roomCode:'TEST'}),false);
    assert.equal(ctx.joining,false);
    assert.ok(stopped);
    stopped=false;
    const pending=ctx.joinVoice({channel,roomCode:'TEST'});
    ctx.teardownCurrentRoomState();
    assert.equal(await pending,false);
    assert.ok(stopped);
    assert.equal(ctx.currentRoomCode,null);
  }
});
test('TURN diagnostics report allocation only for relay candidates and always close the probe', async () => {
  const settings = [{urls:['turn:example.invalid']}];
  let closed = 0;
  class Peer {
    constructor(opts) {assert.equal(opts.iceTransportPolicy,'relay');}
    createDataChannel(){}
    async createOffer(){return {};}
    async setLocalDescription(){this.onicecandidate({candidate:{type:'relay'}});}
    close(){closed++;}
  }
  const ctl = new AbortController();
  assert.equal(await probeTurn([],ctl.signal,Peer),'missing');
  assert.equal(await probeTurn(settings,ctl.signal,Peer),'allocated');
  class NoRelay extends Peer { async setLocalDescription(){this.onicecandidate({candidate:null});} }
  assert.equal(await probeTurn(settings,ctl.signal,NoRelay),'failed');
  const check=probeTurn(settings,ctl.signal,Peer);
  ctl.abort();
  assert.equal(await check,'cancelled');
  assert.equal(closed,3);
});
test('TURN route comes from active candidate pair, including remote relays', () => {
  const stats = new Map([['p',{type:'candidate-pair',id:'p',state:'succeeded',nominated:true,localCandidateId:'a',remoteCandidateId:'b'}],
    ['a',{candidateType:'host'}],['b',{candidateType:'relay'}]]);
  assert.equal(summarizeStats(stats).route,'relay');
  stats.get('b').candidateType='srflx';
  assert.equal(summarizeStats(stats).route,'direct');
});
