const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
test('clipboard writes use the trusted main process with bounded payloads', async () => {
  const source = fs.readFileSync(require.resolve('../main.js'), 'utf8'), written = [];
  let handler;
  const context = { ipcMain: { handle: (name, fn) => { handler = fn; } }, isTrustedSender: event => event.trusted, clipboard: { writeText: async text => written.push(text) } };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf("  ipcMain.handle('copy-text'"), source.indexOf("  ipcMain.handle('check-app-update'")), context);
  await assert.rejects(handler({ trusted: false }, 'code'));
  await assert.rejects(handler({ trusted: true }, 'a'.repeat(1025)));
  await handler({ trusted: true }, 'ABC123'); assert.deepEqual(written, ['ABC123']);
});
function fixture(writeText) {
  const source = fs.readFileSync(require.resolve('../renderer.js'), 'utf8'), messages = [];
  const context = { window: {}, navigator: { clipboard: { writeText } }, showToast: (...args) => messages.push(args) };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('async function copyText('), source.indexOf('function copyRoomCode(')), context);
  return { context, messages };
}
test('mobile copy actually writes to the browser clipboard', async () => {
  const written = [], f = fixture(async text => written.push(text));
  await f.context.copyText('ABC123', 'copied');
  assert.deepEqual(written, ['ABC123']); assert.equal(f.messages[0][1], 'ok');
});
test('clipboard denial does not claim that copying succeeded', async () => {
  const f = fixture(async () => { throw Error('denied'); }); await f.context.copyText('ABC123', 'copied');
  assert.equal(f.messages[0][1], 'error');
});
