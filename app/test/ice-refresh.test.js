const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8');
function fixture() {
  const updates = [], events = [];
  let session = 'session';
  const context = {
    getSession: () => ({ token: session }), getServerUrl: () => 'https://alo.example',
    iceServers: [], iceServersRefreshedAt: 0, AbortSignal, Date, Event,
    peerConnections: { a: { signalingState: 'stable', getConfiguration: () => ({ bundlePolicy: 'max-bundle' }), setConfiguration: config => updates.push(config) } },
    document: { addEventListener() {}, dispatchEvent: event => events.push(event.type) }, setInterval() {},
    fetch: async () => ({ ok: true, json: async () => ({ iceServers: [{ urls: 'turns:turn.cloudflare.com:443' }] }) }),
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function fetchIceServers('), source.indexOf('// ---- ayarlar sekmesi ----')), context);
  return { context, updates, events, logout: () => { session = null; } };
}
test('renewal updates active audio and notifies screen peers without restarting calls', async () => {
  const f = fixture(); await f.context.fetchIceServers();
  assert.equal(f.updates[0].iceServers[0].urls, 'turns:turn.cloudflare.com:443');
  assert.equal(f.updates[0].bundlePolicy, 'max-bundle');
  assert.deepEqual(f.events, ['alo-ice-servers-refreshed']);
  assert.ok(f.context.iceServersRefreshedAt > 0);
});
test('a response arriving after logout is ignored', async () => {
  const f = fixture(); let complete;
  f.context.fetch = () => new Promise(resolve => { complete = resolve; });
  const pending = f.context.fetchIceServers(); f.logout();
  complete({ ok: true, json: async () => ({ iceServers: [{ urls: 'turn:stale.example' }] }) });
  await pending; assert.equal(f.updates.length, 0);
});
test('failed renewal preserves working configuration', async () => {
  const f = fixture(); f.context.fetch = async () => { throw Error('offline'); };
  await f.context.fetchIceServers(); assert.equal(f.updates.length, 0); assert.equal(f.events.length, 0);
});
