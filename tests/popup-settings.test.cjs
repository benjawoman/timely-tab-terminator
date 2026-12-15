const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const sources = ['utils.js', 'popup.js'].map(name => fs.readFileSync(path.join(root, name), 'utf8'));

// Exercise the real popup event handlers against a small DOM and persistent storage.
// A fresh VM represents closing and reopening the popup; no browser is required.
class Element {
  constructor() {
    this.listeners = {};
    this.value = '';
    this.checked = false;
    this.textContent = '';
    this.children = [];
    this.classList = { toggle() {}, add() {}, contains() { return false; } };
    this.style = {};
  }
  // `innerHTML = ""` empties a real element; the popup uses it to clear a list before re-rendering.
  set innerHTML(value) { if (value === '') this.children = []; }
  get innerHTML() { return ''; }
  set value(value) { this.inputValue = String(value); }
  get value() { return this.inputValue; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  async emit(name) { for (const fn of this.listeners[name] || []) await fn(); }
  appendChild(node) { this.children.push(node); }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute() {}
  focus() {}
}

// `handlers` answers extra background messages by type; `history` is the cleanup history the background returns.
// `window` is the Firefox window the popup belongs to; tabs without a windowId are in window 1.
// `failGetCurrent` makes windows.getCurrent() reject; `groupQueries` records tabGroups.query arguments.
async function popup(store, { holdInitialRead = false, failInitialRead = false, failRefresh = false, tabs = [], handlers = {}, history = [], protection = {}, window = { id: 1, incognito: false }, failGetCurrent = false } = {}) {
  const groupQueries = [];
  const fields = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], new Element()]));
  let onReady;
  let failNextWrite = false;
  let releaseInitialRead;
  let reads = 0;
  const sent = [];
  const timers = [];
  const tabValues = new Map();
  const holds = {};
  const changeListeners = [];
  const document = {
    body: new Element(),
    getElementById(id) { assert.ok(fields[id], `Missing element ${id}`); return fields[id]; },
    createElement() { return new Element(); },
    createElementNS() { return new Element(); },
    createTextNode(text) { return { textContent: text }; },
    addEventListener(name, fn) { if (name === 'DOMContentLoaded') onReady = fn; }
  };
  const storage = {
    async get(defaults) {
      const snapshot = Array.isArray(defaults)
        ? Object.fromEntries(defaults.map(key => [key, store[key]]))
        : { ...defaults, ...structuredClone(store) };
      if (++reads === 1 && failInitialRead) throw new Error('storage unavailable');
      if (reads === 1 && holdInitialRead) await new Promise(resolve => { releaseInitialRead = resolve; });
      return snapshot;
    },
    async set(values) {
      if (failNextWrite) {
        const meanwhile = failNextWrite;
        failNextWrite = false;
        if (typeof meanwhile === 'function') meanwhile(); // another writer lands before this write fails
        throw new Error('storage unavailable');
      }
      Object.assign(store, structuredClone(values));
    }
  };
  const browser = {
    storage: { local: storage, onChanged: { addListener(fn) { changeListeners.push(fn); } } },
    tabs: { async query(query = {}) {
      const windowId = query.currentWindow ? window.id : query.windowId;
      return tabs.filter(tab => (!query.active || tab.active) && (windowId == null || (tab.windowId ?? 1) === windowId));
    } },
    windows: { async getCurrent() { if (failGetCurrent) throw new Error('no window'); return structuredClone(window); } },
    tabGroups: { async query(query) { groupQueries.push(structuredClone(query)); return []; } },
    sessions: {
      async getTabValue(id, key) { return tabValues.get(id)?.[key]; },
      async setTabValue(id, key, value) { tabValues.set(id, { ...tabValues.get(id), [key]: value }); },
      async removeTabValue(id, key) { delete tabValues.get(id)?.[key]; }
    },
    runtime: { async sendMessage(message) {
      sent.push(structuredClone(message));
      if (holds[message.type]) { const hold = holds[message.type]; delete holds[message.type]; await hold.promise; }
      if (handlers[message.type]) return handlers[message.type](message);
      if (message.type === 'getTabsState') return { createdAt: {}, idleMs: {}, discarded: {}, keep: {}, activeMs: {} };
      if (message.type === 'previewSweep') return { ids: [], count: 0, disabled: false };
      if (message.type === 'getGroupProtection') {
        if (failRefresh) throw new Error('background unavailable');
        return { protection };
      }
      if (message.type === 'getCleanupHistory') return { entries: structuredClone(history) };
      throw new Error(`Unexpected popup message ${message.type}`);
    } }
  };
  const context = vm.createContext({ document, browser, URL, console, setTimeout(fn) { timers.push(fn); } });
  sources.forEach(source => vm.runInContext(source, context));
  onReady();
  await settle();
  return {
    fields, sent, tabValues, groupQueries,
    // the popup's page moves to another window (a settings tab dragged to another window)
    setWindow(next) { Object.assign(window, next); },
    releaseInitialRead() { releaseInitialRead(); },
    // `meanwhile` (optional) runs just before the write fails, e.g. to model another page saving first.
    failWrite(meanwhile) { failNextWrite = meanwhile || true; },
    setFailRefresh(value) { failRefresh = value; },
    runTimers() { timers.splice(0).forEach(fn => fn()); },
    // Holds the next message of this type until the test resolves the returned handle.
    holdNext(type) { return (holds[type] = held()); },
    async storageChanged(changes, area = 'local') { for (const fn of changeListeners) await fn(changes, area); }
  };
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
}

// A promise the test resolves or rejects by hand, to hold a background reply in flight.
function held() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const SWITCHES = ['enabled', 'askBeforeClosing', 'closeUnderTarget', 'closePinned', 'closeAudible', 'protectGroups', 'hardMaxAgeEnabled'];

test('popup counter separates regular and pinned tabs and omits an empty pinned count', async () => {
  for (const [regular, pinned, expected] of [
    [3, 25, '3 open · 25 pinned'], [3, 0, '3 open'], [0, 25, '0 open · 25 pinned'], [0, 0, '0 open']
  ]) {
    const tabs = Array.from({ length: regular + pinned }, (_, i) => ({
      id: i + 1, url: `https://example${i}.test/`, active: false, pinned: i >= regular
    }));
    const ui = await popup({}, { tabs });
    assert.equal(ui.fields.tabCount.textContent, expected);
    assert.equal(ui.fields.tabList.children.length, regular + pinned, 'the list still includes both pools');
  }
});

test('Save keeps idle 15 and unread 10 immediately and after reopening the popup', async () => {
  const store = { maxAgeMinutes: 60, dumpMaxAgeMinutes: 60 };
  const first = await popup(store);
  first.fields.maxAge.value = '15';
  first.fields.dumpMaxAge.value = '10';
  await first.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 15);
  assert.equal(store.dumpMaxAgeMinutes, 10);
  assert.equal(first.fields.maxAge.value, '15');
  assert.equal(first.fields.dumpMaxAge.value, '10');
  const reopened = await popup(store);
  assert.equal(reopened.fields.maxAge.value, '15');
  assert.equal(reopened.fields.dumpMaxAge.value, '10');
});

test('idle limit saves independently without changing an existing unread setting', async () => {
  const store = { maxAgeMinutes: 60, dumpMaxAgeMinutes: 10 };
  const ui = await popup(store);
  ui.fields.maxAge.value = '5';
  await ui.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 5);
  assert.equal(store.dumpMaxAgeMinutes, 10);
  assert.equal((await popup(store)).fields.maxAge.value, '5');
});

test('zero unread grace persists and idle remains at least one minute', async () => {
  const store = {};
  const ui = await popup(store);
  ui.fields.maxAge.value = '0';
  ui.fields.dumpMaxAge.value = '0';
  await ui.fields.save.emit('click');
  const reopened = await popup(store);
  assert.equal(reopened.fields.maxAge.value, '1');
  assert.equal(reopened.fields.dumpMaxAge.value, '0');
});

test('failed writes keep previous settings and show an error instead of Saved', async () => {
  const store = { maxAgeMinutes: 60, dumpMaxAgeMinutes: 10 };
  const ui = await popup(store);
  ui.fields.maxAge.value = '15';
  ui.failWrite();
  await ui.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 60);
  assert.match(ui.fields.status.textContent, /^Save failed: storage unavailable/);
  assert.equal(ui.fields.save.disabled, false);
});

// What a person does in the popup fires input/change events; the tests set the value and then emit one.
async function type(ui, name, value) { ui.fields[name].value = value; await ui.fields[name].emit('input'); }

test('a slow initial load cannot reset values typed while it was pending', async () => {
  const store = { maxAgeMinutes: 60, dumpMaxAgeMinutes: 60 };
  const ui = await popup(store, { holdInitialRead: true });
  await type(ui, 'maxAge', '15');
  await type(ui, 'dumpMaxAge', '10');
  const saving = ui.fields.save.emit('click'); // waits for the stored settings before writing
  ui.releaseInitialRead();
  await saving;
  assert.equal(ui.fields.maxAge.value, '15');
  assert.equal(ui.fields.dumpMaxAge.value, '10');
  assert.equal(store.maxAgeMinutes, 15);
  assert.equal(store.dumpMaxAgeMinutes, 10);
});

test('Save clicked while settings are still loading keeps the stored whitelist, protections and target', async () => {
  const store = { maxAgeMinutes: 60, dumpMaxAgeMinutes: 10, whitelist: ['important.test'], protectGroups: true, tabThreshold: 50 };
  const ui = await popup(store, { holdInitialRead: true });
  await type(ui, 'maxAge', '20');
  const saving = ui.fields.save.emit('click');
  ui.releaseInitialRead();
  await saving;
  assert.deepEqual(store.whitelist, ['important.test']);
  assert.equal(store.protectGroups, true);
  assert.equal(store.tabThreshold, 50);
  assert.equal(store.dumpMaxAgeMinutes, 10);
  assert.equal(store.maxAgeMinutes, 20);
  assert.equal(ui.fields.whitelist.value, 'important.test');
});

test('flipping Enabled while settings are still loading stores what the switch shows', async () => {
  const store = { enabled: true, whitelist: ['keep.test'] };
  const ui = await popup(store, { holdInitialRead: true });
  ui.fields.enabled.checked = false;
  const flipping = ui.fields.enabled.emit('change');
  ui.releaseInitialRead();
  await flipping;
  assert.equal(store.enabled, false);
  assert.equal(ui.fields.enabled.checked, false);
  assert.deepEqual(store.whitelist, ['keep.test']);
});

test('if the stored settings cannot be read, Save refuses instead of writing the empty form', async () => {
  const store = { whitelist: ['important.test'], protectGroups: true };
  const ui = await popup(store, { failInitialRead: true });
  await type(ui, 'maxAge', '20');
  await ui.fields.save.emit('click');
  assert.deepEqual(store, { whitelist: ['important.test'], protectGroups: true });
  assert.match(ui.fields.status.textContent, /^Save failed: .*could not be read/);
  assert.equal(ui.fields.save.disabled, false);
});

test('a tab refresh error does not misreport successfully stored settings as Save failed', async () => {
  const store = {};
  const ui = await popup(store, { failRefresh: true });
  ui.fields.maxAge.value = '20'; // changed in this view (Save writes only changed fields)
  ui.fields.dumpMaxAge.value = '5';
  await ui.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 20);
  assert.equal(store.dumpMaxAgeMinutes, 5);
  assert.match(ui.fields.status.textContent, /^Settings saved; could not refresh tabs:/);
});

/* ---------- Phase 1 (2026-11-25): switches, honest results, confirmation, Restore and group protection ---------- */

test('1.1 the one-click switches stay unavailable until the stored settings arrive, then show them', async () => {
  const store = { enabled: true, closePinned: true, whitelist: ['keep.test'] };
  const ui = await popup(store, { holdInitialRead: true });
  for (const name of SWITCHES) assert.equal(ui.fields[name].disabled, true, `${name} before load`);
  ui.releaseInitialRead();
  await settle();
  for (const name of SWITCHES) assert.equal(ui.fields[name].disabled, false, `${name} after load`);
  assert.equal(ui.fields.enabled.checked, true);
  assert.equal(ui.fields.closePinned.checked, true);
});

test('1.1 if the stored settings cannot be read, the switches stay unavailable', async () => {
  const ui = await popup({ enabled: true }, { failInitialRead: true });
  for (const name of SWITCHES) assert.equal(ui.fields[name].disabled, true, name);
});

test('1.1 a failed Enabled write puts the switch back and keeps the error on screen', async () => {
  const store = { enabled: true };
  const ui = await popup(store);
  ui.fields.enabled.checked = false;
  ui.failWrite();
  await ui.fields.enabled.emit('change');
  assert.equal(store.enabled, true);
  assert.equal(ui.fields.enabled.checked, true, 'the switch shows the setting still in force');
  assert.equal(ui.fields.enabled.disabled, false);
  assert.match(ui.fields.status.textContent, /^Save failed: storage unavailable/);
  ui.runTimers();
  assert.match(ui.fields.status.textContent, /^Save failed: storage unavailable/, 'errors do not fade after two seconds');
});

test('1.1 a failed hard-age switch write also restores the minutes field state', async () => {
  const store = { hardMaxAgeEnabled: false };
  const ui = await popup(store);
  assert.equal(ui.fields.hardMaxAge.disabled, true);
  ui.fields.hardMaxAgeEnabled.checked = true;
  ui.failWrite();
  await ui.fields.hardMaxAgeEnabled.emit('change');
  assert.equal(store.hardMaxAgeEnabled, false);
  assert.equal(ui.fields.hardMaxAgeEnabled.checked, false);
  assert.equal(ui.fields.hardMaxAge.disabled, true);
});

test('1.3 a switch that saved is not reported as failed when only the tab refresh fails', async () => {
  const store = { closePinned: false };
  const ui = await popup(store);
  ui.setFailRefresh(true);
  ui.fields.closePinned.checked = true;
  await ui.fields.closePinned.emit('change');
  assert.equal(store.closePinned, true);
  assert.equal(ui.fields.closePinned.checked, true);
  assert.match(ui.fields.status.textContent, /^Saved; could not refresh tabs: background unavailable/);
});

test('1.3 Keep that was stored is not reported as failed when only the refresh fails', async () => {
  const ui = await popup({}, { tabs: [{ id: 1, url: 'https://keep.test/', active: true }] });
  ui.setFailRefresh(true);
  await ui.fields.keepToggle.emit('click');
  assert.equal(ui.tabValues.get(1)['ttt.keep'], true);
  assert.equal(ui.fields.keepLabel.textContent, 'Kept');
  assert.match(ui.fields.status.textContent, /^Tab kept .*; could not refresh tabs:/);
});

const batchA = [{ id: 'a1', batchId: 'A', closedAt: Date.now() - 60_000 }, { id: 'a2', batchId: 'A', closedAt: Date.now() - 60_000 }];
const batchB = [{ id: 'b1', batchId: 'B', closedAt: Date.now() - 3_600_000 }];

test('1.3 Restore reopens the batch the banner shows, even if a newer cleanup happened meanwhile', async () => {
  const history = [...batchA, ...batchB];
  const ui = await popup({}, { history, handlers: { restoreCleanupHistory: () => ({ restored: 2, failed: 0 }) } });
  assert.match(ui.fields.undoText.textContent, /2 tabs/);
  history.unshift({ id: 'c1', batchId: 'C', closedAt: Date.now() }); // an alarm closes another tab
  await ui.fields.undoBtn.emit('click');
  const restores = ui.sent.filter(m => m.type === 'restoreCleanupHistory');
  assert.deepEqual(restores.map(m => m.ids), [['a1', 'a2']]);
});

test('1.3 a restore that worked is not reported as failed, and the next batch is offered only from a fresh read', async () => {
  const history = [...batchA, ...batchB];
  const ui = await popup({}, { history, handlers: { restoreCleanupHistory: ({ ids }) => {
    for (const id of ids) history.splice(history.findIndex(entry => entry.id === id), 1);
    return { restored: 2, failed: 0 };
  } } });
  ui.setFailRefresh(true); // the open-tab list can't refresh; cleanup history still can
  await ui.fields.undoBtn.emit('click');
  assert.match(ui.fields.status.textContent, /^Restored 2 tabs; could not refresh tabs:/);
  assert.equal(ui.fields.undoBar.hidden, false);
  assert.match(ui.fields.undoText.textContent, /— 1 tab$/, 'batch B, read after the restore');
});

function confirmHandlers(reply) {
  return {
    runSweepNow: () => ({ needsConfirmation: true, count: 2, total: 5, ids: [1, 2] }),
    confirmAndRunSweep: () => reply.promise
  };
}

test('1.3 once Close these tabs is clicked, Cancel cannot claim the cleanup was cancelled', async () => {
  const reply = held();
  const ui = await popup({}, { handlers: confirmHandlers(reply) });
  await ui.fields.sweep.emit('click');
  assert.equal(ui.fields.confirmSweep.hidden, false);
  const closing = ui.fields.approveSweep.emit('click');
  assert.equal(ui.fields.cancelSweep.disabled, true);
  await ui.fields.cancelSweep.emit('click');
  assert.doesNotMatch(ui.fields.status.textContent, /cancel/i);
  reply.resolve({ ok: true, closed: 2 });
  await closing;
  assert.match(ui.fields.status.textContent, /closed 2 tabs/);
  assert.equal(ui.fields.confirmSweep.hidden, true);
  assert.equal(ui.fields.cancelSweep.disabled, false);
});

test('1.3 a failed confirmation closes the dialog instead of leaving a button that does nothing', async () => {
  const reply = held();
  const ui = await popup({}, { handlers: confirmHandlers(reply) });
  await ui.fields.sweep.emit('click');
  const closing = ui.fields.approveSweep.emit('click');
  reply.reject(new Error('background unavailable'));
  await closing;
  assert.equal(ui.fields.confirmSweep.hidden, true);
  assert.equal(ui.fields.sweep.disabled, false);
  assert.match(ui.fields.status.textContent, /^Cleanup result unknown: background unavailable/);
});

test('1.3 a confirmed cleanup that worked is not reported as failed when only the refresh fails', async () => {
  const reply = held();
  const ui = await popup({}, { handlers: confirmHandlers(reply) });
  await ui.fields.sweep.emit('click');
  ui.setFailRefresh(true);
  const closing = ui.fields.approveSweep.emit('click');
  reply.resolve({ ok: true, closed: 2 });
  await closing;
  assert.match(ui.fields.status.textContent, /closed 2 tabs; could not refresh tabs:/);
});

// The group list is built at load: details > [summary, label > [checkbox, text]].
function groupCheckbox(ui) { return ui.fields.groupList.children[0].children[1].children[0]; }

// Unprotect fails and the group stays protected; Protect fails and the group stays unprotected.
for (const [answer, shown] of [[{ ok: false, protected: true }, true], [{ ok: false, protected: false }, false]]) {
  test(`1.2 the group checkbox shows the protection actually in force after a failed change (${shown ? 'still' : 'not'} protected)`, async () => {
    const ui = await popup({}, {
      tabs: [{ id: 1, url: 'https://a.test/', groupId: 7 }, { id: 2, url: 'https://b.test/', groupId: 7 }],
      protection: { 7: shown },
      handlers: { setGroupProtection: () => answer }
    });
    const box = groupCheckbox(ui);
    assert.equal(box.checked, shown);
    box.checked = !shown; // the person flips it
    await box.emit('change');
    assert.equal(box.checked, shown);
    assert.equal(box.disabled, false);
    assert.match(ui.fields.status.textContent, /^Could not change group protection/);
  });
}

/* ---------- Phase 1b (2026-11-25): gaps Codex found in the first Phase 1 fixes ---------- */

test('1.1b Save writes only the Save-button fields, never a switch value', async () => {
  const store = { enabled: false, closePinned: false };
  const ui = await popup(store);
  ui.fields.enabled.checked = true; // a switch whose own write is still pending, or a settings tab left open
  ui.fields.closePinned.checked = true;
  ui.fields.maxAge.value = '30';
  await ui.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 30);
  assert.equal(store.enabled, false);
  assert.equal(store.closePinned, false);
});

test('1.1b a failed switch write shows the value actually stored, even if another page saved meanwhile', async () => {
  const store = { enabled: false };
  const ui = await popup(store);
  ui.fields.enabled.checked = true;
  ui.failWrite(() => { store.enabled = true; });
  await ui.fields.enabled.emit('change');
  assert.equal(ui.fields.enabled.checked, true);
  assert.match(ui.fields.status.textContent, /^Save failed/);
});

test('1.1b the switches start disabled in the page itself and the popup says it is loading', async () => {
  for (const id of SWITCHES) assert.match(html, new RegExp(`<input[^>]*id="${id}"[^>]*\\bdisabled\\b`), id);
  const ui = await popup({ enabled: true }, { holdInitialRead: true });
  assert.equal(ui.fields.status.textContent, 'Loading settings…');
  ui.releaseInitialRead();
  await settle();
  assert.equal(ui.fields.status.textContent, '');
});

test('1.1b if the settings cannot be read, the popup says the switches may not show them', async () => {
  const ui = await popup({ enabled: true }, { failInitialRead: true });
  assert.match(ui.fields.status.textContent, /^Could not load settings: storage unavailable\..*switches/);
});

test('1.3b an older refresh cannot replace a newer error with "Saved"', async () => {
  const store = { closePinned: false, enabled: true };
  const ui = await popup(store);
  const refresh = ui.holdNext('getGroupProtection');
  ui.fields.closePinned.checked = true;
  const first = ui.fields.closePinned.emit('change'); // stored; its refresh is held
  await settle();
  ui.fields.enabled.checked = false;
  ui.failWrite();
  await ui.fields.enabled.emit('change');
  assert.match(ui.fields.status.textContent, /^Save failed/);
  refresh.resolve();
  await first;
  assert.match(ui.fields.status.textContent, /^Save failed/);
});

function restoringHistory(history) {
  return ({ ids }) => {
    let restored = 0;
    for (const id of ids) {
      const index = history.findIndex(entry => entry.id === id);
      if (index >= 0) { history.splice(index, 1); restored++; }
    }
    return { restored, failed: 0 };
  };
}

test('1.3b the Restore banner comes back when cleanup history changes', async () => {
  const history = [...batchA, ...batchB];
  let failHistory = false;
  const ui = await popup({}, { history, handlers: {
    restoreCleanupHistory: restoringHistory(history),
    getCleanupHistory: () => {
      if (failHistory) { failHistory = false; throw new Error('background busy'); }
      return { entries: structuredClone(history) };
    }
  } });
  failHistory = true; // the history read right after the restore fails
  await ui.fields.undoBtn.emit('click');
  assert.equal(ui.fields.undoBar.hidden, true);
  await ui.storageChanged({ 'ttt.cleanupHistory': { newValue: history } });
  await settle();
  assert.equal(ui.fields.undoBar.hidden, false);
  assert.match(ui.fields.undoText.textContent, /— 1 tab$/);
});

test('1.3b an older history reply cannot re-arm Restore while a restore is running', async () => {
  const history = [...batchA, ...batchB];
  const ui = await popup({ closePinned: false }, { history, handlers: { restoreCleanupHistory: restoringHistory(history) } });
  const oldReply = ui.holdNext('getCleanupHistory');
  ui.fields.closePinned.checked = true;
  const toggling = ui.fields.closePinned.emit('change'); // its refresh asks for history; that reply is held
  await settle();
  const restoreReply = ui.holdNext('restoreCleanupHistory');
  const restoring = ui.fields.undoBtn.emit('click');
  await settle();
  oldReply.resolve();
  await toggling;
  assert.equal(ui.fields.undoBtn.disabled, true, 'still restoring');
  await ui.fields.undoBtn.emit('click'); // a second click while the first restore runs does nothing
  restoreReply.resolve();
  await restoring;
  assert.equal(ui.sent.filter(m => m.type === 'restoreCleanupHistory').length, 1);
  assert.equal(history.length, 1, 'only batch A reopened');
});

test('1.2b when the background cannot confirm a group change, the checkbox shows "unknown"', async () => {
  const ui = await popup({}, {
    tabs: [{ id: 1, url: 'https://a.test/', groupId: 7 }, { id: 2, url: 'https://b.test/', groupId: 7 }],
    protection: { 7: true },
    handlers: { setGroupProtection: () => ({ ok: false, protected: null }) }
  });
  const box = groupCheckbox(ui);
  box.checked = false;
  await box.emit('change');
  assert.equal(box.indeterminate, true);
  assert.match(ui.fields.status.textContent, /^Could not confirm/);
});

/* ---------- Phase 1c (2026-11-25): items from Codex's re-check of Phase 1b ---------- */

test('1.2c a group whose protection cannot be read shows as undecided, not as protected', async () => {
  const ui = await popup({}, {
    tabs: [{ id: 1, url: 'https://a.test/', groupId: 7 }],
    protection: { 7: null }
  });
  const box = groupCheckbox(ui);
  assert.equal(box.indeterminate, true);
});

test('1.1c a switch changed in another settings view updates this one', async () => {
  const store = { enabled: false, hardMaxAgeEnabled: false };
  const ui = await popup(store);
  await ui.storageChanged({ enabled: { newValue: true }, hardMaxAgeEnabled: { newValue: true } }, 'local');
  assert.equal(ui.fields.enabled.checked, true);
  assert.equal(ui.fields.hardMaxAgeEnabled.checked, true);
  assert.equal(ui.fields.hardMaxAge.disabled, false);
});

test('1.3c a failed banner refresh after a history change is retried', async () => {
  const history = [];
  let failNext = false;
  const ui = await popup({}, { history, handlers: { getCleanupHistory: () => {
    if (failNext) { failNext = false; throw new Error('background busy'); }
    return { entries: structuredClone(history) };
  } } });
  assert.equal(ui.fields.undoBar.hidden, true, 'no history yet');
  history.push(...batchA);
  failNext = true;
  await ui.storageChanged({ 'ttt.cleanupHistory': { newValue: history } });
  await settle();
  assert.equal(ui.fields.undoBar.hidden, true, 'the first read failed');
  ui.runTimers();
  await settle();
  assert.equal(ui.fields.undoBar.hidden, false);
  assert.match(ui.fields.undoText.textContent, /— 2 tabs$/);
});

test('1.3c a slow Save refresh cannot replace a newer error', async () => {
  const store = { enabled: true, maxAgeMinutes: 60 };
  const ui = await popup(store);
  const refresh = ui.holdNext('getGroupProtection');
  ui.fields.maxAge.value = '30';
  const saving = ui.fields.save.emit('click'); // stored; its refresh is held
  await settle();
  ui.fields.enabled.checked = false;
  ui.failWrite();
  await ui.fields.enabled.emit('change');
  assert.match(ui.fields.status.textContent, /^Save failed/);
  ui.setFailRefresh(true);
  refresh.resolve();
  await saving;
  assert.match(ui.fields.status.textContent, /^Save failed/);
  assert.equal(store.maxAgeMinutes, 30);
});

/* ---------- Phase 1d (2026-11-25): items from Codex's final check ---------- */

test('1.2d clicking an undecided group checkbox asks for protection, never for less', async () => {
  const ui = await popup({}, {
    tabs: [{ id: 1, url: 'https://a.test/', groupId: 7 }],
    protection: { 7: null },
    handlers: { setGroupProtection: ({ protected: wanted }) => ({ ok: true, protected: wanted }) }
  });
  const box = groupCheckbox(ui);
  assert.equal(box.indeterminate, true);
  box.checked = !box.checked; // what a click does: flip the underlying value and clear the dash
  box.indeterminate = false;
  await box.emit('change');
  assert.deepEqual(ui.sent.filter(m => m.type === 'setGroupProtection').map(m => m.protected), [true]);
});

test('1.1d a switch changed in another view also refreshes the cleanup preview', async () => {
  const ui = await popup({ enabled: false });
  const previews = () => ui.sent.filter(m => m.type === 'previewSweep').length;
  const before = previews();
  await ui.storageChanged({ enabled: { newValue: true } }, 'local');
  await settle();
  assert.ok(previews() > before);
});

test('1.3d a failed banner read during any refresh is retried', async () => {
  const history = [];
  let failNext = false;
  const ui = await popup({}, { history, handlers: { getCleanupHistory: () => {
    if (failNext) { failNext = false; throw new Error('background busy'); }
    return { entries: structuredClone(history) };
  } } });
  history.push(...batchA);
  failNext = true;
  ui.fields.maxAge.value = '30';
  await ui.fields.save.emit('click'); // its refresh reads history and fails once
  assert.equal(ui.fields.undoBar.hidden, true);
  ui.runTimers();
  await settle();
  assert.equal(ui.fields.undoBar.hidden, false);
});
// Phase 2 (Ben's design calls, 11-25).

test('2.1 the line under the settings spells out the rules from the numbers the background uses', async () => {
  for (const [target, idle, expected] of [
    // Codex Astra review (11-25, Low): "keeps up to 20" read as a cap per window, and "close" as a promise.
    // Codex Sol re-check: Run now's "older than" option can go below the target, so the floor is automatic cleanup's.
    [20, 15, 'Blank new tabs close after 5 min unused. For other tabs, automatic cleanup never takes a window below 20 (pinned tabs count apart); above that, tabs unused for 15+ min can close. Up to 5 a minute.'],
    [0, 30, 'Blank new tabs close after 5 min unused, other tabs after 30+ min. Up to 5 a minute per window.']
  ]) {
    const ui = await popup({}, { handlers: { previewSweep: () => ({ ids: [], count: 0, disabled: false, target, idleMinutes: idle }) } });
    assert.equal(ui.fields.cleanupNote.textContent, expected);
  }
});

test('2.1 Idle limit and Target tabs explain what they do on hover', () => {
  const label = (id) => (html.match(new RegExp(`<label for="${id}"[^>]*title="([^"]+)"`)) || [])[1] || '';
  assert.match(label('maxAge'), /more tabs than your target/);
  assert.match(label('maxAge'), /4× longer/);
  assert.match(label('threshold'), /^Per window\./);
});

test('2.2 the popup lists and counts only its own window and asks the background about that window', async () => {
  const tabs = [
    { id: 1, url: 'https://a.test/', active: false }, { id: 2, url: 'https://b.test/', active: false },
    { id: 3, url: 'https://c.test/', active: false, windowId: 2 }, { id: 4, url: 'https://d.test/', active: false, windowId: 2, pinned: true }
  ];
  const ui = await popup({}, { tabs, window: { id: 2, incognito: false } });
  assert.equal(ui.fields.tabCount.textContent, '1 open · 1 pinned');
  assert.equal(ui.fields.tabList.children.length, 2);
  for (const type of ['previewSweep', 'getTabsState']) {
    assert.ok(ui.sent.some(m => m.type === type && m.windowId === 2), `${type} names window 2`);
  }
});

test('2.2 Run now sends the popup\'s window', async () => {
  const ui = await popup({}, { window: { id: 2, incognito: false }, handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  await ui.fields.sweep.emit('click');
  assert.equal(ui.sent.find(m => m.type === 'runSweepNow').windowId, 2);
});

test('2.2 a private window shows that cleanup leaves it alone, and Run now closes nothing there', async () => {
  const ui = await popup({}, { window: { id: 3, incognito: true }, handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  assert.equal(ui.fields.cleanupNote.textContent, 'Cleanup leaves private windows alone.');
  await ui.fields.sweep.emit('click');
  assert.equal(ui.sent.some(m => m.type === 'runSweepNow' || m.type === 'confirmAndRunSweep'), false);
  assert.equal(ui.fields.status.textContent, 'Cleanup leaves private windows alone');
});

test('2.4 tabs hidden by another add-on are not listed or counted', async () => {
  const tabs = [{ id: 1, url: 'https://a.test/', active: false }, { id: 2, url: 'https://b.test/', active: false, hidden: true }];
  const ui = await popup({}, { tabs });
  assert.equal(ui.fields.tabCount.textContent, '1 open');
  assert.equal(ui.fields.tabList.children.length, 1);
});

// Codex Astra review (11-25): window selection and the Low items.

test('2.2 a settings tab moved to another window asks about the window it is in now', async () => {
  const tabs = [{ id: 1, url: 'https://a.test/', active: false }, { id: 2, url: 'https://b.test/', active: false, windowId: 2 }];
  const ui = await popup({}, { tabs, handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  ui.setWindow({ id: 2 });
  await ui.fields.sweep.emit('click');
  assert.equal(ui.sent.find(m => m.type === 'runSweepNow').windowId, 2);
  assert.equal(ui.fields.tabList.children.length, 1);
  assert.ok(ui.sent.filter(m => m.type === 'previewSweep').at(-1).windowId === 2, 'the refresh previews window 2');
});

test('2.2 the confirmation names the window Run now listed, and is dropped if the page moved meanwhile', async () => {
  const handlers = { runSweepNow: () => ({ needsConfirmation: true, count: 1, total: 2, ids: [1] }), confirmAndRunSweep: () => ({ ok: true, closed: 1 }) };
  const ui = await popup({}, { handlers });
  await ui.fields.sweep.emit('click');
  await ui.fields.approveSweep.emit('click');
  assert.equal(ui.sent.find(m => m.type === 'confirmAndRunSweep').windowId, 1);

  const moved = await popup({}, { handlers });
  await moved.fields.sweep.emit('click');
  moved.setWindow({ id: 2 });
  await moved.fields.approveSweep.emit('click');
  assert.equal(moved.sent.some(m => m.type === 'confirmAndRunSweep'), false);
  assert.match(moved.fields.status.textContent, /moved to another window; nothing was closed/);
  assert.equal(moved.fields.confirmSweep.hidden, true);
});

test('2.2 when Firefox cannot say which window the popup is in, the current-window tab decides, else Run now refuses', async () => {
  const tabs = [{ id: 1, url: 'https://a.test/', active: true, windowId: 4 }];
  const ui = await popup({}, { tabs, window: { id: 4, incognito: false }, failGetCurrent: true, handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  await ui.fields.sweep.emit('click');
  assert.equal(ui.sent.find(m => m.type === 'runSweepNow').windowId, 4);

  const blind = await popup({}, { tabs: [], failGetCurrent: true, handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  await blind.fields.sweep.emit('click');
  assert.equal(blind.sent.some(m => m.type === 'runSweepNow'), false);
  assert.match(blind.fields.status.textContent, /Could not tell which window/);
  assert.equal(blind.fields.sweep.disabled, false, 'Run now can be tried again');
});

test('2.2 Run now is unavailable from the first click, so a quick second click sends nothing', async () => {
  const ui = await popup({}, { handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  const first = ui.fields.sweep.emit('click');
  assert.equal(ui.fields.sweep.disabled, true);
  await first;
  assert.equal(ui.sent.filter(m => m.type === 'runSweepNow').length, 1);
  assert.equal(ui.fields.sweep.disabled, false);
});

test('2.1 a number saved in another settings view refreshes the summary here', async () => {
  const ui = await popup({});
  const previews = () => ui.sent.filter(m => m.type === 'previewSweep').length;
  const before = previews();
  await ui.storageChanged({ maxAgeMinutes: { newValue: 30 } }, 'local');
  await settle();
  assert.ok(previews() > before);
});

test('2.2 the groups list asks only for this window\'s groups', async () => {
  const ui = await popup({}, { window: { id: 3, incognito: false } });
  assert.ok(ui.groupQueries.length > 0);
  assert.ok(ui.groupQueries.every(q => q && q.windowId === 3));
});

// Codex Sol re-check (11-25, Low): overlapping refreshes.
test('2.1 an older refresh that finishes late cannot put back an outdated summary', async () => {
  let idle = 20;
  const ui = await popup({}, { handlers: { previewSweep: () => ({ ids: [], count: 0, disabled: false, target: 20, idleMinutes: idle }) } });
  const slow = ui.holdNext('getTabsState');
  ui.storageChanged({ maxAgeMinutes: { newValue: 20 } }, 'local'); // refresh A; its tab state reply is held
  await settle();
  idle = 30;
  await ui.storageChanged({ maxAgeMinutes: { newValue: 30 } }, 'local'); // refresh B
  await settle();
  assert.match(ui.fields.cleanupNote.textContent, /30\+ min/);
  slow.resolve();
  await settle();
  assert.match(ui.fields.cleanupNote.textContent, /30\+ min/, 'refresh A finished last but is out of date');
});

// Codex Sol final check (11-25, Low): a refresh started by another view that fails once left the lists empty.
test('2.1 a refresh started by a change in another view is retried once if it fails', async () => {
  const ui = await popup({});
  ui.setFailRefresh(true);
  await ui.storageChanged({ tabThreshold: { newValue: 5 } }, 'local');
  await settle();
  ui.setFailRefresh(false);
  const previews = () => ui.sent.filter(m => m.type === 'previewSweep').length;
  const before = previews();
  ui.runTimers();
  await settle();
  assert.ok(previews() > before, 'the retry asked again');
  assert.notEqual(ui.fields.status.textContent.includes('could not refresh'), true);
});

test('2.1 if the retry fails too, the popup says the tab list could not refresh', async () => {
  const ui = await popup({});
  ui.setFailRefresh(true);
  await ui.storageChanged({ tabThreshold: { newValue: 5 } }, 'local');
  await settle();
  ui.runTimers();
  await settle();
  assert.match(ui.fields.status.textContent, /Could not refresh tabs/);
});

/* Ben, 12-08: "Ask before closing": the waiting list, check and x buttons, Close all and Leave all. */

const waitingRows = [
  { id: 11, title: 'Settings', host: '', firefoxPage: true, idleMs: 42 * 60_000 },
  { id: 12, title: 'Garlic noodles recipe', host: 'recipes.example', firefoxPage: false, idleMs: 70 * 60_000 }
];
const withUrl = (rows) => rows.map((r) => ({ url: `https://${r.host || 'firefox'}.test/${r.id}`, ...r }));
const askPreview = (rows = waitingRows, extra = {}) => () => ({ ids: [], count: 0, disabled: false, ask: true, target: 20, idleMinutes: 15, waiting: structuredClone(withUrl(rows)), ...extra });
// A row is [text block (title, meta), check button, x button].
const row = (ui, index) => { const li = ui.fields.waitingList.children[index]; return { title: li.children[0].children[0].textContent, meta: li.children[0].children[1].textContent, yes: li.children[1], no: li.children[2] }; };

test('Ask before closing is a one-click switch that shows its stored state and saves when flipped', async () => {
  const store = { askBeforeClosing: true };
  const ui = await popup(store);
  assert.equal(ui.fields.askBeforeClosing.checked, true);
  ui.fields.askBeforeClosing.checked = false;
  await ui.fields.askBeforeClosing.emit('change');
  assert.equal(store.askBeforeClosing, false);
  assert.equal((await popup({})).fields.askBeforeClosing.checked, false, 'off to start');
});

test('the waiting list shows each tab with its kind and idle time, and stays hidden when nothing waits', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview() } });
  assert.equal(ui.fields.waitingSection.hidden, false);
  assert.equal(ui.fields.waitingCount.textContent, '2');
  assert.equal(ui.fields.waitingList.children.length, 2);
  assert.deepEqual([row(ui, 0).title, row(ui, 0).meta], ['Settings', 'Firefox page · unused 42m']);
  assert.deepEqual([row(ui, 1).title, row(ui, 1).meta], ['Garlic noodles recipe', 'recipes.example · unused 1h 10m']);
  const none = await popup({}, { handlers: { previewSweep: askPreview([]) } });
  assert.equal(none.fields.waitingSection.hidden, true);
  const off = await popup({}, { handlers: { previewSweep: () => ({ ids: [], count: 0, disabled: false, target: 20, idleMinutes: 15 }) } });
  assert.equal(off.fields.waitingSection.hidden, true, 'no list when the background sends none');
});

test('a check sends the tab to be closed, for the window the list was drawn for, and says what happened', async () => {
  const ui = await popup({}, { window: { id: 2, incognito: false }, handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 1 }) } });
  await row(ui, 0).yes.emit('click');
  const sent = ui.sent.find((m) => m.type === 'approveWaiting');
  assert.deepEqual([sent.ids, sent.windowId], [[11], 2]);
  assert.equal(ui.fields.status.textContent, 'Closed 1 tab');
});

test('an x sends the tab to be left alone', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), declineWaiting: () => ({ ok: true, declined: 1 }) } });
  await row(ui, 1).no.emit('click');
  const sent = ui.sent.find((m) => m.type === 'declineWaiting');
  assert.deepEqual(sent.ids, [12]);
  assert.equal(ui.fields.status.textContent, 'Left open');
});

test('Close all and Leave all send every waiting tab', async () => {
  const handlers = { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 2 }), declineWaiting: () => ({ ok: true, declined: 2 }) };
  const closing = await popup({}, { handlers });
  await closing.fields.waitingCloseAll.emit('click');
  assert.deepEqual(closing.sent.find((m) => m.type === 'approveWaiting').ids, [11, 12]);
  assert.equal(closing.fields.status.textContent, 'Closed 2 tabs');
  const leaving = await popup({}, { handlers });
  await leaving.fields.waitingLeaveAll.emit('click');
  assert.deepEqual(leaving.sent.find((m) => m.type === 'declineWaiting').ids, [11, 12]);
  assert.equal(leaving.fields.status.textContent, 'Left 2 tabs open');
});

test('a check that could not close everything says how many closed', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 1 }) } });
  await ui.fields.waitingCloseAll.emit('click');
  assert.equal(ui.fields.status.textContent, 'Closed 1 of 2 tabs; the rest stayed open');
});

test('a page that moved to another window is told nothing changed', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: false, closed: 0, reason: 'window' }) } });
  await row(ui, 0).yes.emit('click');
  assert.match(ui.fields.status.textContent, /moved to another window; nothing was changed/);
});

test('a failed answer is reported, never shown as success', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), declineWaiting: () => { throw new Error('background unavailable'); } } });
  await row(ui, 0).no.emit('click');
  assert.match(ui.fields.status.textContent, /Could not leave it open: background unavailable/);
});

test('a private window shows no waiting list', async () => {
  const ui = await popup({}, { window: { id: 3, incognito: true }, handlers: { previewSweep: askPreview() } });
  assert.equal(ui.fields.waitingSection.hidden, true);
});

test('the line under the settings tells what asking does, from the numbers the background used', async () => {
  for (const [target, idle, expected] of [
    [20, 15, 'Blank new tabs close after 5 min unused. In a window above 20 tabs (pinned tabs count apart), tabs unused for 15+ min wait for your OK instead of closing; no answer keeps them open.'],
    [0, 30, 'Blank new tabs close after 5 min unused. Tabs unused for 30+ min wait for your OK instead of closing; no answer keeps them open.']
  ]) {
    const ui = await popup({}, { handlers: { previewSweep: askPreview(waitingRows, { target, idleMinutes: idle }) } });
    assert.equal(ui.fields.cleanupNote.textContent, expected);
  }
});

test('the tab list marks waiting tabs', async () => {
  const tabs = [{ id: 11, url: 'about:preferences', title: 'Settings', active: false }, { id: 12, url: 'https://recipes.example/', active: false }];
  const marked = [];
  const ui = await popup({}, { tabs, handlers: { previewSweep: askPreview() } });
  for (const li of ui.fields.tabList.children) marked.push(li.title || li.children.map((c) => c.title).join('|'));
  assert.ok(marked.every((text) => /waiting for your OK/.test(text)), marked.join(' // '));
});

test('an answer names the window the list was drawn for, even if the page has since moved', async () => {
  const ui = await popup({}, { window: { id: 2, incognito: false }, handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 1 }) } });
  ui.setWindow({ id: 5 });
  await row(ui, 0).yes.emit('click');
  assert.equal(ui.sent.find((m) => m.type === 'approveWaiting').windowId, 2);
});

// Codex review (12-09) of the ask-before-closing build.

test('a check names the page it was shown, so a tab that moved on since is not closed', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 1 }) } });
  await row(ui, 1).yes.emit('click');
  const sent = ui.sent.find((m) => m.type === 'approveWaiting');
  assert.deepEqual(sent.ids, [12]);
  assert.deepEqual(sent.urls, { 12: 'https://recipes.example.test/12' });
});

test('Close all and Leave all work again after an answer, and keep working', async () => {
  const ui = await popup({}, { handlers: { previewSweep: askPreview(), approveWaiting: () => ({ ok: true, closed: 1 }), declineWaiting: () => ({ ok: true, declined: 1 }) } });
  await row(ui, 0).yes.emit('click');
  assert.equal(ui.fields.waitingCloseAll.disabled, false);
  assert.equal(ui.fields.waitingLeaveAll.disabled, false);
  const failing = await popup({}, { handlers: { previewSweep: askPreview(), approveWaiting: () => { throw new Error('background unavailable'); } } });
  await row(failing, 0).yes.emit('click');
  assert.equal(failing.fields.waitingCloseAll.disabled, false, 'also after a failed answer');
});

test('a second click right after an answer, landing on the row that took its place, is ignored', async () => {
  let answered = 0;
  const handlers = {
    previewSweep: () => askPreview(answered ? waitingRows.slice(1) : waitingRows)(),
    approveWaiting: () => { answered++; return { ok: true, closed: 1 }; }
  };
  const ui = await popup({}, { handlers });
  await row(ui, 0).yes.emit('click');
  assert.equal(ui.fields.waitingList.children.length, 1, 'the list moved up');
  await row(ui, 0).yes.emit('click'); // the other half of a double-click
  assert.equal(ui.sent.filter((m) => m.type === 'approveWaiting').length, 1);
  await new Promise((resolve) => setTimeout(resolve, 700));
  await row(ui, 0).yes.emit('click'); // a deliberate click a moment later works
  assert.equal(ui.sent.filter((m) => m.type === 'approveWaiting').length, 2);
});

/* Codex whole-extension review (12-09). */

// Another settings view saved a whitelist this view never saw: this view's Save and Run now must not undo it.
test('Save and Run now write only what was changed in this view, so a newer whitelist from another view survives', async () => {
  const store = { whitelist: [], maxAgeMinutes: 15 };
  const ui = await popup(store, { handlers: { runSweepNow: () => ({ ok: true, closed: 0 }) } });
  store.whitelist = ['draft.test']; // saved from the toolbar popup meanwhile
  await ui.fields.save.emit('click');
  assert.deepEqual(store.whitelist, ['draft.test'], 'Save with nothing edited');
  await ui.fields.sweep.emit('click');
  assert.deepEqual(store.whitelist, ['draft.test'], 'Run now');
  await type(ui, 'maxAge', '30');
  await ui.fields.save.emit('click');
  assert.equal(store.maxAgeMinutes, 30);
  assert.deepEqual(store.whitelist, ['draft.test'], 'editing only the Idle limit');
});

test('an edited whitelist is saved, and a number edited in this view still is', async () => {
  const store = { whitelist: ['a.test'] };
  const ui = await popup(store);
  await type(ui, 'whitelist', 'a.test\nb.test');
  await type(ui, 'threshold', '7');
  await ui.fields.save.emit('click');
  assert.deepEqual(store.whitelist, ['a.test', 'b.test']);
  assert.equal(store.tabThreshold, 7);
});

test('Add to whitelist adds to what is stored, not to a stale form', async () => {
  const store = { whitelist: ['a.test'] };
  const ui = await popup(store, { tabs: [{ id: 1, url: 'https://b.test/page', active: true }] });
  store.whitelist = ['a.test', 'c.test']; // saved from another view meanwhile
  await ui.fields.addToWhitelist.emit('click');
  assert.deepEqual(store.whitelist, ['a.test', 'c.test', 'b.test']);
  assert.equal(ui.fields.whitelist.value, 'a.test\nc.test\nb.test');
});

test('a whitelist or number saved in another view shows here unless it is being edited here', async () => {
  const ui = await popup({ whitelist: ['a.test'], tabThreshold: 20 });
  await ui.storageChanged({ whitelist: { newValue: ['a.test', 'b.test'] }, tabThreshold: { newValue: 12 } });
  assert.equal(ui.fields.whitelist.value, 'a.test\nb.test');
  assert.equal(ui.fields.threshold.value, '12');
  await type(ui, 'whitelist', 'typed.test');
  await ui.storageChanged({ whitelist: { newValue: ['other.test'] } });
  assert.equal(ui.fields.whitelist.value, 'typed.test', 'what is typed here is kept');
});

test('Run now sends the addresses it listed with the approval', async () => {
  const ui = await popup({}, { handlers: {
    runSweepNow: () => ({ needsConfirmation: true, count: 1, total: 3, ids: [5], urls: { 5: 'https://x.test/' } }),
    confirmAndRunSweep: () => ({ ok: true, closed: 1 })
  } });
  await ui.fields.sweep.emit('click');
  await ui.fields.approveSweep.emit('click');
  assert.deepEqual(ui.sent.find((m) => m.type === 'confirmAndRunSweep').urls, { 5: 'https://x.test/' });
});

test('a preview that could not be read says so instead of "Automatic cleanup is off"', async () => {
  const ui = await popup({}, { handlers: { previewSweep: () => { throw new Error('background unavailable'); } } });
  assert.match(ui.fields.cleanupNote.textContent, /Could not check what cleanup would close/);
});

test('the tooltips for the target and the waiting list mention the blank-tab exception', () => {
  const target = (html.match(/<label for="threshold"[^>]*title="([^"]+)"/) || [])[1] || '';
  const waiting = (html.match(/<span title="([^"]+)">Waiting for your OK/) || [])[1] || '';
  assert.match(target, /blank new tabs/i);
  assert.match(waiting, /blank new tabs/i);
});

test('Add to whitelist keeps an entry deleted in the editor deleted: the next Save removes it', async () => {
  const store = { whitelist: ['a.test', 'x.test'] };
  const ui = await popup(store, { tabs: [{ id: 1, url: 'https://b.test/page', active: true }] });
  await type(ui, 'whitelist', 'a.test'); // x.test deleted in the box, not saved yet
  await ui.fields.addToWhitelist.emit('click');
  assert.deepEqual(store.whitelist, ['a.test', 'x.test', 'b.test'], 'the new site is protected at once');
  assert.equal(ui.fields.whitelist.value, 'a.test\nb.test', 'the box still shows the deletion');
  await ui.fields.save.emit('click');
  assert.deepEqual(store.whitelist, ['a.test', 'b.test']);
});

/* Close unused tabs under the target (Ben, 12-13). */

test('closing unused tabs under the target is a one-click switch that shows its stored state and saves when flipped', async () => {
  const store = { closeUnderTarget: true };
  const ui = await popup(store);
  assert.equal(ui.fields.closeUnderTarget.checked, true);
  ui.fields.closeUnderTarget.checked = false;
  await ui.fields.closeUnderTarget.emit('change');
  await settle();
  assert.equal(store.closeUnderTarget, false);
});

test('the line under the settings says what closes under the target when the switch is on', async () => {
  for (const [ask, target, expected] of [
    [false, 20, 'Blank new tabs close after 5 min unused. Other tabs can close after 15+ min unused, even in a window with 20 tabs or fewer; tabs with 10+ min on them, and links never clicked, stay until it has more (pinned tabs count apart). Up to 5 a minute.'],
    [true, 20, 'Blank new tabs close after 5 min unused. Other tabs unused for 15+ min wait for your OK, even in a window with 20 tabs or fewer (tabs with 10+ min on them, and links never clicked, only when it has more); no answer keeps them open.'],
    [false, 0, 'Blank new tabs close after 5 min unused, other tabs after 15+ min. Up to 5 a minute per window.']
  ]) {
    const ui = await popup({}, { handlers: { previewSweep: () => ({ ids: [], count: 0, waiting: [], disabled: false, ask, target, idleMinutes: 15, underTarget: true }) } });
    assert.equal(ui.fields.cleanupNote.textContent, expected);
  }
});
