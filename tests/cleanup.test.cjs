const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const utilsSource = fs.readFileSync(path.join(root, 'utils.js'), 'utf8');
const historySource = fs.readFileSync(path.join(root, 'history.js'), 'utf8');
const backgroundSource = fs.readFileSync(path.join(root, 'background.js'), 'utf8');

function event() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    clear() { listeners.length = 0; },
    get size() { return listeners.length; },
    async emit(...args) { return Promise.all(listeners.map((fn) => fn(...args))); },
    first(...args) { return listeners[0](...args); }
  };
}

function storageArea(seed = {}) {
  const data = { ...seed };
  let rejectNextSet = false;
  let onSet = null;
  return {
    data,
    failNextSet() { rejectNextSet = true; },
    setOnSet(fn) { onSet = fn; },
    async get(keys) {
      if (typeof keys === 'string') return { [keys]: data[keys] };
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((key) => key in data).map((key) => [key, data[key]]));
      if (keys && typeof keys === 'object') return { ...keys, ...data };
      return { ...data };
    },
    async set(values) {
      if (rejectNextSet) { rejectNextSet = false; throw new Error('simulated storage failure'); }
      if (onSet) await onSet(values);
      Object.assign(data, structuredClone(values));
    },
    async remove(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key]; }
  };
}

function makeTab(id, { age = 2 * 60 * 60_000, url, title, ...rest } = {}) {
  const now = Date.now();
  return {
    id, windowId: rest.windowId ?? 1, url: url || `https://example${id}.test/`, title: title || `Tab ${id}`,
    lastAccessed: now - age, active: false, status: 'complete', incognito: false,
    cookieStoreId: 'firefox-default', ...rest
  };
}

function makeHarness({ tabs = [], settings = {}, localSeed = {}, sessionSeed = {}, tabValueSeed = {}, now = () => Date.now() } = {}) {
  // Per-VM time avoids changing Node's global clock or the other test file's clock.
  class HarnessDate extends Date { static now() { return now(); } }
  const runtime = { onInstalled: event(), onStartup: event(), onMessage: event() };
  const alarms = { onAlarm: event(), existing: null, async get() { return this.existing; }, create(_name, options) { this.existing = options; } };
  const storageLocal = storageArea({ ...settings, ...localSeed });
  const storageSession = storageArea(sessionSeed);
  const tabValues = new Map(Object.entries(tabValueSeed).map(([id, values]) => [Number(id), structuredClone(values)]));
  const recentlyClosed = [];
  const windows = [{ id: 1, focused: true, incognito: false }];
  const createOptions = [];
  const badges = new Map();
  const failBadge = new Set();
  const failValueReads = new Set();
  let onValueRead = null;
  const storageChange = event();
  let failRecent = false;
  let duplicateRecentOnRemove = false;
  let beforeRemove = null;
  let afterQuery = null;
  let queryCount = 0;
  let nextId = Math.max(0, ...tabs.map((tab) => tab.id)) + 1;
  const browser = {
    runtime,
    alarms,
    storage: { local: storageLocal, session: storageSession, onChanged: storageChange },
    action: {
      async setBadgeText({ text, windowId }) { if (failBadge.has(windowId)) throw new Error('window closed'); badges.set(windowId, text); },
      async setBadgeBackgroundColor() {},
      async setBadgeTextColor() {}
    },
    sessions: {
      MAX_SESSION_RESULTS: 25,
      async getTabValue(id, key) {
        if (failValueReads.has(id)) throw new Error('sessions unavailable');
        if (onValueRead) onValueRead(id, key);
        if (!tabs.some((tab) => tab.id === id)) throw new Error('tab not found');
        return tabValues.get(id)?.[key];
      },
      async setTabValue(id, key, value) {
        if (!tabs.some((tab) => tab.id === id)) throw new Error('tab not found');
        if (!tabValues.has(id)) tabValues.set(id, {});
        tabValues.get(id)[key] = structuredClone(value);
      },
      async removeTabValue(id, key) {
        if (!tabs.some((tab) => tab.id === id)) throw new Error('tab not found');
        tabValues.get(id)?.[key] !== undefined && delete tabValues.get(id)[key];
      },
      async getRecentlyClosed({ maxResults }) {
        if (failRecent) throw new Error('simulated sessions API failure');
        if (maxResults > 25) throw new Error('maxResults exceeds Firefox limit');
        return recentlyClosed.slice(0, maxResults);
      },
      async restore(sessionId) {
        const index = recentlyClosed.findIndex((entry) => entry.tab.sessionId === sessionId);
        if (index < 0) throw new Error('session not found');
        const [{ tab }] = recentlyClosed.splice(index, 1);
        const restored = { ...tab, id: nextId++, active: false, lastAccessed: Date.now() };
        tabs.push(restored);
        return { tab: restored };
      }
    },
    tabs: {
      onCreated: event(), onActivated: event(), onDetached: event(), onAttached: event(), onUpdated: event(),
      // Real Firefox hands out snapshots, not live objects: a tab changing afterwards doesn't change
      // an earlier answer. (Returning the live objects hid races between a read and a close.)
      async query(query = {}) {
        const found = tabs.filter((tab) => (query.windowId == null || tab.windowId === query.windowId) && (!query.active || tab.active)).map((tab) => structuredClone(tab));
        if (afterQuery) await afterQuery(++queryCount, tabs);
        return found;
      },
      async get(id) { const tab = tabs.find((item) => item.id === id); if (!tab) throw new Error('tab not found'); return structuredClone(tab); },
      async remove(id) {
        const index = tabs.findIndex((tab) => tab.id === id);
        if (index < 0) throw new Error('tab not found');
        const [tab] = tabs.splice(index, 1);
        if (beforeRemove) await beforeRemove(tab);
        const sessionId = `session-${id}-${Date.now()}-${Math.random()}`;
        const recentTab = { ...tab, sessionId };
        // Firefox may omit cookieStoreId from recently-closed tab records.
        delete recentTab.cookieStoreId;
        if (!/^about:(newtab|home|blank)/.test(tab.url)) recentlyClosed.unshift({ tab: recentTab }); // Firefox keeps no record of blank pages
        if (duplicateRecentOnRemove) {
          duplicateRecentOnRemove = false;
          recentlyClosed.unshift({ tab: { ...recentTab, sessionId: `${sessionId}-ambiguous` } });
        }
      },
      async create(options) {
        createOptions.push(structuredClone(options));
        // Real Firefox refuses Firefox's own addresses here ("Illegal URL"), except about:blank.
        if (/^about:/.test(options.url || '') && options.url !== 'about:blank') throw new Error(`Illegal URL: ${options.url}`);
        // This harness models the add-on's current permissions: no `cookies` permission,
        // so Firefox must reject a create request that specifies a container.
        if (Object.hasOwn(options, 'cookieStoreId')) throw new Error('cookieStoreId requires the cookies permission');
        const win = windows.find((item) => item.id === options.windowId);
        const tab = makeTab(nextId++, { url: options.url, windowId: options.windowId, active: options.active, incognito: !!(win && win.incognito), cookieStoreId: win && win.incognito ? 'firefox-private' : 'firefox-default' });
        tabs.push(tab);
        return tab;
      }
    },
    windows: {
      WINDOW_ID_NONE: -1,
      async getLastFocused() { return structuredClone(windows.find((item) => item.focused) || windows[0]); },
      async get(id) { const win = windows.find((item) => item.id === id); if (!win) throw new Error('window not found'); return win; },
      async getAll() { return windows; },
      onFocusChanged: event()
    }
  };
  const context = vm.createContext({
    browser, console: { warn() {}, error() {} }, URL, Date: HarnessDate, Math, Promise, Set, Map, Object, Array,
    Number, String, Boolean, Error, structuredClone, crypto: { randomUUID: () => `uuid-${Math.random()}-${Date.now()}` },
    setTimeout: (fn) => { fn(); return 0; }
  });
  vm.runInContext(utilsSource, context, { filename: 'utils.js' });
  vm.runInContext(historySource, context, { filename: 'history.js' });
  vm.runInContext(backgroundSource, context, { filename: 'background.js' });
  return {
    browser, tabs, windows, tabValues, recentlyClosed, storageLocal, storageSession, createOptions, badges,
    failBadgeFor(windowId) { failBadge.add(windowId); },
    failTabValueReads(id) { failValueReads.add(id); },
    onTabValueRead(fn) { onValueRead = fn; },
    async settingsChanged(changes) { await storageChange.emit(changes, 'local'); },
    failRecentSessions(value = true) { failRecent = value; },
    duplicateRecentOnNextRemove() { duplicateRecentOnRemove = true; },
    setBeforeRemove(fn) { beforeRemove = fn; },
    // runs after the nth tabs.query from now on, with the live tab list (n counts from 1)
    onQuery(fn) { queryCount = 0; afterQuery = fn; },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); await new Promise((resolve) => setImmediate(resolve)); },
    // from an extension page in a tab (history page, settings tab) in the window the message names, else window 1
    async message(msg, incognito = false) { return runtime.onMessage.first(msg, { tab: { incognito, windowId: msg.windowId ?? 1 } }); },
    // from an extension page in a tab whose own details (window, private) the test sets
    async tabMessage(msg, tab) { return runtime.onMessage.first(msg, { tab }); },
    // a toolbar popup is not a tab: its messages carry no sender.tab
    async popupMessage(msg) { return runtime.onMessage.first(msg, {}); },
    async alarm() { await alarms.onAlarm.emit({ name: 'tab-cleaner-sweep' }); },
    freshEventPage({ browserRestart = false } = {}) {
      // A destroyed event page loses all listeners. Keeping them would run both VMs
      // and route messages to the old one, hiding restart bugs.
      for (const api of [runtime, alarms, browser.tabs, browser.windows, browser.storage]) {
        for (const value of Object.values(api)) if (value && typeof value.clear === 'function') value.clear();
      }
      if (browserRestart) {
        for (const key of Object.keys(storageSession.data)) delete storageSession.data[key];
      }
      const next = vm.createContext({ browser, console: { warn() {}, error() {} }, URL, Date: HarnessDate, Math, Promise, Set, Map, Object, Array, Number, String, Boolean, Error, structuredClone, crypto: { randomUUID: () => `uuid-${Math.random()}-${Date.now()}` }, setTimeout: (fn) => { fn(); return 0; } });
      vm.runInContext(utilsSource, next); vm.runInContext(historySource, next); vm.runInContext(backgroundSource, next);
      return next;
    }
  };
}

test('persists each closed tab URL and title before closing, and restores by session id', async () => {
  const tab = makeTab(1, { title: 'A useful tab', url: 'https://example.test/page' });
  const h = makeHarness({ tabs: [tab], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  let pendingWasDurableAtClose = false;
  h.setBeforeRemove(async () => {
    const entries = h.storageLocal.data['ttt.cleanupHistory'];
    pendingWasDurableAtClose = Array.isArray(entries) && entries.some((entry) => entry.status === 'pending' && entry.url === tab.url && entry.title === tab.title);
  });
  const run = await h.message({ type: 'runSweepNow' });
  assert.equal(run.needsConfirmation, true);
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 1);
  assert.equal(pendingWasDurableAtClose, true);
  const history = await h.message({ type: 'getCleanupHistory' });
  assert.equal(history.entries.length, 1);
  assert.equal(history.entries[0].url, tab.url);
  assert.equal(history.entries[0].title, tab.title);
  assert.equal(history.entries[0].status, 'closed');
  assert.ok(history.entries[0].sessionId, 'records the unique Firefox session despite omitted cookieStoreId');
  assert.equal(history.entries[0].sessionId, h.recentlyClosed[0].tab.sessionId);
  const restored = await h.message({ type: 'restoreCleanupHistory', ids: [history.entries[0].id] });
  assert.deepEqual({ restored: restored.restored, failed: restored.failed }, { restored: 1, failed: 0 });
  assert.equal(h.tabs.some((item) => item.url === tab.url), true);
});

test('ambiguous newly-closed session matches are not guessed during restore', async () => {
  const tab = makeTab(1, { url: 'https://duplicate.test/page', title: 'Duplicate URL' });
  const h = makeHarness({ tabs: [tab], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const confirmation = await h.message({ type: 'runSweepNow' });
  h.duplicateRecentOnNextRemove();
  const result = await h.message({ type: 'confirmAndRunSweep', ids: confirmation.ids });
  assert.equal(result.closed, 1);
  const entry = (await h.message({ type: 'getCleanupHistory' })).entries[0];
  assert.equal(entry.sessionId, null);
  h.recentlyClosed.length = 0;
  const restored = await h.message({ type: 'restoreCleanupHistory', ids: [entry.id] });
  assert.equal(restored.restored, 1);
  assert.equal(h.tabs[0].url, tab.url);
  assert.equal(h.createOptions.length, 1); // URL fallback, never either ambiguous session id
});

test('does not close a tab if durable history cannot be persisted', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  h.storageLocal.failNextSet();
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 0);
  assert.equal(h.tabs.length, 1);
});

test('records batches larger than 25 and retains history from multiple batches', async () => {
  const h = makeHarness({ tabs: Array.from({ length: 28 }, (_, i) => makeTab(i + 1)), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const first = await h.message({ type: 'runSweepNow' });
  const firstResult = await h.message({ type: 'confirmAndRunSweep', ids: first.ids });
  assert.equal(firstResult.closed, 28);
  assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 28);
  h.tabs.push(makeTab(50));
  const second = await h.message({ type: 'runSweepNow' });
  const secondResult = await h.message({ type: 'confirmAndRunSweep', ids: second.ids });
  assert.equal(secondResult.closed, 1);
  const entries = (await h.message({ type: 'getCleanupHistory' })).entries;
  assert.equal(entries.length, 29);
  assert.equal(new Set(entries.map((entry) => entry.batchId)).size, 2);
});

test('reopens URLs when Firefox session data is missing, and reports failures individually', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  const entry = (await h.message({ type: 'getCleanupHistory' })).entries[0];
  h.recentlyClosed.length = 0;
  const result = await h.message({ type: 'restoreCleanupHistory', ids: [entry.id, 'missing-id'] });
  assert.equal(result.restored, 1);
  assert.equal(result.failed, 0); // unknown ids are ignored
  assert.equal(h.tabs[0].url, entry.url);

  h.tabs.length = 0;
  const failing = { ...entry, id: 'private-container-entry', cookieStoreId: 'private-only-store', incognito: true };
  h.storageSession.data['ttt.cleanupHistory'] = [failing];
  const failed = await h.message({ type: 'restoreCleanupHistory', ids: [failing.id] }, true);
  assert.deepEqual({ restored: failed.restored, failed: failed.failed }, { restored: 0, failed: 1 });
});

test('restored tabs receive a 60-minute cleanup grace period', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const run = await h.message({ type: 'runSweepNow' });
  await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  const entry = (await h.message({ type: 'getCleanupHistory' })).entries[0];
  h.recentlyClosed.length = 0;
  const restored = await h.message({ type: 'restoreCleanupHistory', ids: [entry.id] });
  assert.equal(restored.restored, 1);
  const tab = h.tabs[0];
  tab.lastAccessed = Date.now() - 2 * 60 * 60_000;
  assert.ok((await h.browser.sessions.getTabValue(tab.id, 'ttt.restoredUntil')) > Date.now());
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
});

// Private windows are left alone now (Ben, 11-25, D3), so private records only come from earlier versions:
// seeded here instead of produced by a cleanup.
test('keeps private history in session storage and never restores it into a normal window', async () => {
  const tab = { url: 'https://private.example/' };
  const entry = { id: 'private-entry', batchId: 'b', url: tab.url, title: 'Private', closedAt: Date.now(), status: 'closed', windowId: 2, incognito: true, cookieStoreId: 'firefox-private' };
  const h = makeHarness({ sessionSeed: { 'ttt.cleanupHistory': [entry] }, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  assert.equal(h.storageLocal.data['ttt.cleanupHistory'], undefined);
  assert.equal(h.storageSession.data['ttt.cleanupHistory'].length, 1);
  assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 0);
  const privateHistory = await h.message({ type: 'getCleanupHistory' }, true);
  assert.equal(privateHistory.entries.length, 1);
  h.windows.splice(0, h.windows.length, { id: 2, focused: true, incognito: false });
  h.recentlyClosed.length = 0;
  const result = await h.message({ type: 'restoreCleanupHistory', ids: [privateHistory.entries[0].id] }, true);
  assert.equal(result.restored, 0);
  assert.equal(result.failed, 1);
  assert.equal(h.tabs.some((item) => item.url === tab.url && !item.incognito), false);
});

test('normal and private URL fallback omit cookieStoreId from tabs.create options', async () => {
  const now = Date.now();
  const normal = { id: 'normal-fallback', url: 'https://normal.test/page', title: 'Normal', closedAt: now, status: 'closed', windowId: 1, incognito: false, cookieStoreId: 'firefox-default' };
  const privateEntry = { id: 'private-fallback', url: 'https://private.test/page', title: 'Private', closedAt: now, status: 'closed', windowId: 2, incognito: true, cookieStoreId: 'firefox-private' };
  const h = makeHarness({ localSeed: { 'ttt.cleanupHistory': [normal] }, sessionSeed: { 'ttt.cleanupHistory': [privateEntry] } });
  h.windows.push({ id: 2, focused: false, incognito: true });
  const normalResult = await h.message({ type: 'restoreCleanupHistory', ids: [normal.id] });
  const privateResult = await h.message({ type: 'restoreCleanupHistory', ids: [privateEntry.id] }, true);
  assert.equal(normalResult.restored, 1);
  assert.equal(privateResult.restored, 1);
  assert.equal(h.createOptions.length, 2);
  assert.equal(h.createOptions[0].windowId, 1);
  assert.equal(h.createOptions[1].windowId, 2);
  assert.equal(h.createOptions.every((options) => !Object.hasOwn(options, 'cookieStoreId')), true);
  assert.equal(h.tabs.some((tab) => tab.url === privateEntry.url && tab.incognito), true);
});

test('URL fallback still restores when recently-closed session lookup throws', async () => {
  const entry = { id: 'lookup-failure', url: 'https://fallback.test/page', title: 'Fallback', closedAt: Date.now(), status: 'closed', sessionId: 'unavailable-session', windowId: 1, incognito: false, cookieStoreId: 'firefox-default' };
  const h = makeHarness({ localSeed: { 'ttt.cleanupHistory': [entry] } });
  h.failRecentSessions();
  const result = await h.message({ type: 'restoreCleanupHistory', ids: [entry.id] });
  assert.equal(result.restored, 1);
  assert.equal(result.failed, 0);
  assert.equal(h.tabs[0].url, entry.url);
  assert.equal(h.createOptions.length, 1);
  assert.equal(Object.hasOwn(h.createOptions[0], 'cookieStoreId'), false);
});

test('automatic sweeps close at most five tabs per run', async () => {
  const h = makeHarness({ tabs: Array.from({ length: 8 }, (_, i) => makeTab(i + 1)), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  // startup pause is active on a newly loaded event page; expire it for this contract.
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.alarm();
  assert.equal(h.tabs.length, 3);
});

// Ben, 11-25 (D1, "Idle limit as labeled"): above the target a tab closes after the Idle limit as set (it used to
// be capped at 15 minutes there, so any limit above 15 acted like 15). Tabs at or below the target stay open
// however idle they are.
test('above the target the Idle limit applies as set, with no hidden 15-minute cap; at or below it nothing closes', async () => {
  for (const [limit, idle, left] of [[60, 20, 22], [60, 61, 20], [5, 6, 20]]) {
    const tabs = Array.from({ length: 22 }, (_, i) => makeTab(i + 1, { age: idle * 60_000 }));
    const h = makeHarness({ tabs, settings: { tabThreshold: 20, maxAgeMinutes: limit } });
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    await h.alarm();
    assert.equal(h.tabs.length, left, `limit ${limit} min, tabs idle ${idle} min`);
  }

  const below = makeHarness({ tabs: [makeTab(1, { age: 2 * 24 * 60 * 60_000 })], settings: { tabThreshold: 20, maxAgeMinutes: 60 } });
  await below.settle();
  below.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await below.alarm();
  assert.equal(below.tabs.length, 1, 'idle two days, far past the 60-minute limit, but below the target');
});

test('separate pinned pool closes exactly 15 pinned and no regular tabs with target 10', async () => {
  const tabs = [
    ...Array.from({ length: 25 }, (_, i) => makeTab(i + 1, { pinned: true })),
    ...Array.from({ length: 3 }, (_, i) => makeTab(i + 26))
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 10, closePinned: true } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.equal(run.ids.length, 15);
  assert.ok(run.ids.every((id) => tabs.find((tab) => tab.id === id).pinned));
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 15);
  assert.equal(h.tabs.filter((tab) => tab.pinned).length, 10);
  assert.equal(h.tabs.filter((tab) => !tab.pinned).length, 3);
});

test('protected pinned tabs do not push three regular tabs over target 10', async () => {
  const tabs = [
    ...Array.from({ length: 25 }, (_, i) => makeTab(i + 1, { pinned: true })),
    ...Array.from({ length: 3 }, (_, i) => makeTab(i + 26))
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 10 } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.equal(run.closed, 0); // An empty manual run reports a count without confirmation ids.
  assert.equal(h.tabs.length, 28);
});

test('protected pinned tabs allow only two of twelve regular tabs to close at target 10', async () => {
  const tabs = [
    ...Array.from({ length: 25 }, (_, i) => makeTab(i + 1, { pinned: true })),
    ...Array.from({ length: 12 }, (_, i) => makeTab(i + 26))
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 10 } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.equal(run.ids.length, 2);
  assert.ok(run.ids.every((id) => !tabs.find((tab) => tab.id === id).pinned));
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 2);
  assert.equal(h.tabs.filter((tab) => tab.pinned).length, 25);
  assert.equal(h.tabs.filter((tab) => !tab.pinned).length, 10);
});

for (const overPinned of [true, false]) {
  const pool = overPinned ? 'pinned' : 'regular';
  // The other pool sits exactly at the target with far idler tabs: if the pools shared one budget,
  // those two-day-idle tabs would be the first to go.
  test(`${pool} pool closing down to its target leaves the other pool's long-idle tabs alone`, async () => {
    const tabs = [
      ...Array.from({ length: 4 }, (_, i) => makeTab(i + 1, { pinned: overPinned, age: 90 * 60_000 })),
      ...Array.from({ length: 2 }, (_, i) => makeTab(i + 5, { pinned: !overPinned, age: 2 * 24 * 60 * 60_000 }))
    ];
    const h = makeHarness({ tabs, settings: { tabThreshold: 2, closePinned: true, maxAgeMinutes: 60 } });
    const run = await h.message({ type: 'runSweepNow' });
    assert.equal(run.ids.length, 2);
    assert.ok(run.ids.every((id) => id <= 4));
  });

  test(`hard-age closures use only the ${pool} pool's available count`, async () => {
    const tabs = Array.from({ length: 8 }, (_, i) => makeTab(i + 1, {
      pinned: i < 4 ? overPinned : !overPinned,
      age: (i < 2 ? 240 : 120) * 60_000
    }));
    const h = makeHarness({ tabs, settings: {
      tabThreshold: 2, closePinned: true, hardMaxAgeEnabled: true, hardMaxAgeMinutes: 180
    } });
    const run = await h.message({ type: 'runSweepNow' });
    assert.deepEqual(Array.from(run.ids).slice(0, 2), [1, 2]);
    assert.equal(run.ids.filter((id) => id <= 4).length, 2, 'hard closures consume their own pool budget');
    assert.equal(run.ids.filter((id) => id > 4).length, 2, 'the other pool keeps its own budget');
    const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
    assert.equal(result.closed, 4);
  });
}

test('protected tabs count toward their own pool target', async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => makeTab(i + 1, { pinned: i >= 4, audible: i % 4 < 2 }));
  const h = makeHarness({ tabs, settings: { tabThreshold: 2, closePinned: true } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(run.ids), [3, 4, 7, 8]);
});

// Ben, 11-25 (D3): "can we make the tab counts per firefox window?" Same target in every window, pinned tabs
// counted apart inside each window.
test('each window keeps its own target, with pinned tabs counted per window', async () => {
  const tabs = [
    ...Array.from({ length: 22 }, (_, i) => makeTab(i + 1)),
    ...Array.from({ length: 18 }, (_, i) => makeTab(i + 23, { windowId: 2 }))
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 20, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.alarm();
  assert.equal(h.tabs.filter((tab) => tab.windowId === 1).length, 20, 'window 1 closes down to its own target');
  assert.equal(h.tabs.filter((tab) => tab.windowId === 2).length, 18, 'window 2 is under the target');

  const pinned = [
    ...[1, 2, 3].map((id) => makeTab(id)), ...[4, 5, 6].map((id) => makeTab(id, { pinned: true })),
    makeTab(7, { windowId: 2 }), makeTab(8, { windowId: 2 }), makeTab(9, { windowId: 2, pinned: true })
  ];
  const p = makeHarness({ tabs: pinned, settings: { tabThreshold: 2, closePinned: true, maxAgeMinutes: 1 } });
  await p.settle();
  p.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await p.alarm();
  assert.deepEqual(p.tabs.map((tab) => tab.id).sort((a, b) => a - b), [2, 3, 5, 6, 7, 8, 9], 'one regular and one pinned over in window 1 only');
});

// Ben, 11-25: "5 a minute per window".
test('automatic cleanup closes up to five tabs a minute in each window', async () => {
  const tabs = [...Array.from({ length: 8 }, (_, i) => makeTab(i + 1)), ...Array.from({ length: 8 }, (_, i) => makeTab(i + 9, { windowId: 2 }))];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.alarm();
  assert.equal(h.tabs.filter((tab) => tab.windowId === 1).length, 3);
  assert.equal(h.tabs.filter((tab) => tab.windowId === 2).length, 3);
});

// Ben, 11-25: Run now cleans only the window the popup is open in.
test('Run now and its confirmation only close tabs in the window the popup is open in', async () => {
  const tabs = [...[1, 2, 3].map((id) => makeTab(id)), ...[4, 5, 6].map((id) => makeTab(id, { windowId: 2 }))];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  h.windows.push({ id: 2, focused: false, incognito: false });
  const run = await h.popupMessage({ type: 'runSweepNow', windowId: 2 });
  assert.deepEqual(Array.from(run.ids).sort(), [4, 5, 6]);
  assert.equal(run.total, 3, 'the confirmation counts this window\'s tabs');
  const result = await h.popupMessage({ type: 'confirmAndRunSweep', windowId: 2, ids: [...run.ids, 1] });
  assert.equal(result.closed, 3, 'an id from another window is ignored');
  assert.deepEqual(h.tabs.map((tab) => tab.id), [1, 2, 3]);
  // A toolbar popup that could not name its window closes nothing (the focused window may be another one by now).
  const unnamed = await h.popupMessage({ type: 'runSweepNow' });
  assert.equal(unnamed.ok, false);
  assert.equal(unnamed.ids, undefined);
  const blind = await h.popupMessage({ type: 'confirmAndRunSweep', ids: [1, 2, 3] });
  assert.equal(blind.closed, 0);
  assert.equal(h.tabs.length, 3);
});

// Codex Astra review (11-25, High): a settings tab (popup.html in a tab) moved to another window kept asking about
// the window it left, and its confirmation closed tabs there.
test('a settings tab moved to another window cannot make Run now close tabs in the window it left', async () => {
  const tabs = [...[1, 2].map((id) => makeTab(id)), makeTab(3, { windowId: 2 }), makeTab(50, { url: 'moz-extension://ttt/popup.html', windowId: 2 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  h.windows.push({ id: 2, focused: false, incognito: false });
  const settingsTab = { id: 50, incognito: false, windowId: 2 }; // now in window 2, still naming window 1
  const run = await h.tabMessage({ type: 'runSweepNow', windowId: 1 }, settingsTab);
  assert.equal(run.ok, false, 'the named window and the tab\'s own window disagree');
  const result = await h.tabMessage({ type: 'confirmAndRunSweep', windowId: 1, ids: [1, 2] }, settingsTab);
  assert.equal(result.closed, 0);
  assert.equal(h.tabs.length, 4, 'tabs 1-3 and the settings tab are all still open');
  // Without a window id, a settings tab's own window decides.
  const own = await h.tabMessage({ type: 'runSweepNow' }, settingsTab);
  assert.deepEqual(Array.from(own.ids), [3]);
});

// Codex Sol re-check (11-25, Medium): Firefox fixes the sender tab when the message is sent; a confirmation waiting
// behind other work could still use the window the page has since left.
test('a queued confirmation re-reads where the settings tab is when it runs', async () => {
  const settings = makeTab(50, { url: 'moz-extension://ttt/popup.html', windowId: 1 });
  const h = makeHarness({ tabs: [makeTab(1), makeTab(2), settings], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  h.windows.push({ id: 2, focused: false, incognito: false });
  const sent = { id: 50, incognito: false, windowId: 1 }; // the snapshot Firefox attached when Approve was clicked
  const pending = h.tabMessage({ type: 'confirmAndRunSweep', windowId: 1, ids: [1, 2] }, sent);
  h.tabs.find((tab) => tab.id === 50).windowId = 2; // dragged away before the queued job starts
  const result = await pending;
  assert.equal(result.closed, 0);
  assert.equal(result.reason, 'window');
  assert.equal(h.tabs.filter((tab) => tab.id <= 2).length, 2);
});

// Codex Sol re-check (11-25): a sweep only works on windows that were over their target when it started; a window
// at its target that gains a tab mid-sweep waits for the next sweep.
test('a window at its target when the sweep starts is left alone by that sweep', async () => {
  const tabs = [makeTab(1), makeTab(2), ...[3, 4, 5].map((id) => makeTab(id, { windowId: 2 }))];
  const h = makeHarness({ tabs, settings: { tabThreshold: 2, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  h.onQuery((n, live) => { if (n === 1) live.push(makeTab(9, { age: 0 })); }); // window 1 gains a tab after the sweep's list
  await h.alarm();
  assert.equal(h.tabs.filter((tab) => tab.windowId === 1).length, 3, 'window 1 was at its target when the sweep started');
  assert.equal(h.tabs.filter((tab) => tab.windowId === 2).length, 2);
});

test('the preview shows at most five tabs per window, the same five the sweep closes first', async () => {
  const h = makeHarness({ tabs: Array.from({ length: 8 }, (_, i) => makeTab(i + 1)), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const preview = await h.popupMessage({ type: 'previewSweep', windowId: 1 });
  assert.equal(preview.ids.length, 5);
  await h.alarm();
  assert.deepEqual(h.tabs.map((tab) => tab.id).filter((id) => preview.ids.includes(id)), [], 'the previewed tabs are the ones closed');
});

// Codex Astra review (11-25, Low): tab state reached a page for tabs it never shows.
test('tab state covers only the asking page\'s window and leaves out hidden tabs', async () => {
  const tabs = [makeTab(1), makeTab(2, { hidden: true }), makeTab(3, { windowId: 3, incognito: true })];
  const h = makeHarness({ tabs, settings: {} });
  const state = await h.tabMessage({ type: 'getTabsState' }, { incognito: false, windowId: 1 });
  assert.deepEqual(Object.keys(state.createdAt), ['1']);
  const unnamed = await h.popupMessage({ type: 'getTabsState' });
  assert.deepEqual(Object.keys(unnamed.createdAt), [], 'a popup that names no window gets no tab state');
});

// Codex Astra review (11-25, Low): the confirmation counted hidden tabs the list doesn't show.
test('the confirmation total counts the tabs cleanup counts, not hidden ones', async () => {
  const tabs = [makeTab(1), makeTab(2), makeTab(3, { hidden: true })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 1, maxAgeMinutes: 1 } });
  const run = await h.popupMessage({ type: 'runSweepNow', windowId: 1 });
  assert.equal(run.count, 1);
  assert.equal(run.total, 2);
});

test('a hidden group member\'s stored protection still protects its visible groupmates', async () => {
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7, hidden: true })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: false }, tabValueSeed: { 2: { 'ttt.groupProtection': true } } });
  assert.equal((await h.popupMessage({ type: 'runSweepNow', windowId: 1 })).closed, 0);
});

// Codex Astra review (11-25, Low): each close re-read every tab in every window.
test('the checks before each close read only the candidate\'s own window', async () => {
  const tabs = [makeTab(1), makeTab(2, { windowId: 2, age: 60_000 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 30 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const read = h.browser.sessions.getTabValue;
  let otherWindowReads = 0;
  h.browser.sessions.getTabValue = async (id, key) => { if (id === 2) otherWindowReads++; return read(id, key); };
  await h.alarm();
  assert.equal(h.tabs.some((tab) => tab.id === 1), false, 'tab 1 closed');
  assert.ok(otherWindowReads <= 7, `window 2's tab was read ${otherWindowReads} times; once per value for the sweep's own list is enough`);
});

// Codex Astra review (11-25, Low): Clear stayed disabled while only records the page doesn't list were stored.
test('cleanup history says how many records Clear would erase in the asking mode, including unlisted ones', async () => {
  const now = Date.now();
  const skipped = { id: 's', url: 'https://private.test/', title: 'P', closedAt: now, status: 'skipped', windowId: 3, incognito: true };
  const normal = { id: 'n', url: 'https://normal.test/', title: 'N', closedAt: now, status: 'closed', windowId: 1, incognito: false };
  const h = makeHarness({ localSeed: { 'ttt.cleanupHistory': [normal] }, sessionSeed: { 'ttt.cleanupHistory': [skipped] } });
  const fromPrivate = await h.message({ type: 'getCleanupHistory' }, true);
  assert.equal(fromPrivate.entries.length, 1, 'the skipped record is not listed');
  assert.equal(fromPrivate.clearable, 1, 'but Clear can erase it');
  assert.equal((await h.message({ type: 'getCleanupHistory' })).clearable, 1);
});

test('the preview and tab state cover only the popup\'s window, and the preview reports the target and Idle limit', async () => {
  const tabs = [...[1, 2, 3].map((id) => makeTab(id)), ...[4, 5].map((id) => makeTab(id, { windowId: 2 }))];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 7 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const preview = await h.popupMessage({ type: 'previewSweep', windowId: 2 });
  assert.deepEqual(Array.from(preview.ids).sort(), [4, 5]);
  assert.equal(preview.target, 0);
  assert.equal(preview.idleMinutes, 7);
  const state = await h.popupMessage({ type: 'getTabsState', windowId: 2 });
  assert.deepEqual(Object.keys(state.createdAt).sort(), ['4', '5']);
});

test('a tab moved to another window after it was listed is not closed', async () => {
  // Moved between Run now and the confirmation: it is no longer in the popup's window.
  const h = makeHarness({ tabs: [makeTab(1), makeTab(2)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  h.windows.push({ id: 2, focused: false, incognito: false });
  const run = await h.popupMessage({ type: 'runSweepNow', windowId: 1 });
  h.tabs.find((tab) => tab.id === 1).windowId = 2;
  const result = await h.popupMessage({ type: 'confirmAndRunSweep', windowId: 1, ids: run.ids });
  assert.equal(result.closed, 1);
  assert.deepEqual(h.tabs.map((tab) => tab.id), [1]);
  // Moved right after the last tab list was read: the final check sees it in another window and skips it.
  const late = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await late.settle();
  late.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  late.onQuery((n, live) => { if (n === 3) live[0].windowId = 2; });
  await late.alarm();
  assert.equal(late.tabs.length, 1);
});

// Ben, 11-25 (D3): "Leave private windows alone".
test('private windows are left alone: their tabs never close and never count toward a target', async () => {
  const privateTabs = Array.from({ length: 6 }, (_, i) => makeTab(i + 1, { windowId: 3, incognito: true, cookieStoreId: 'firefox-private' }));
  const h = makeHarness({ tabs: [...privateTabs, ...[7, 8, 9].map((id) => makeTab(id))], settings: { tabThreshold: 2, maxAgeMinutes: 1 } });
  h.windows.push({ id: 3, focused: false, incognito: true });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.alarm();
  assert.equal(h.tabs.filter((tab) => tab.incognito).length, 6, 'no private tab closed');
  assert.equal(h.tabs.filter((tab) => !tab.incognito).length, 2, 'the normal window closes down to its own target');
  const run = await h.message({ type: 'runSweepNow', windowId: 3 }, true);
  assert.equal(run.closed, 0);
  assert.deepEqual(Array.from((await h.popupMessage({ type: 'previewSweep', windowId: 3 })).ids), []);
});

// Ben, 11-25 (D5): tabs another add-on hides (tabs.hide) are left alone and not counted.
test('tabs hidden by another add-on never close and never count toward a target', async () => {
  const tabs = [makeTab(1), makeTab(2), ...[3, 4, 5].map((id) => makeTab(id, { hidden: true }))];
  const h = makeHarness({ tabs, settings: { tabThreshold: 2, maxAgeMinutes: 1 } });
  assert.equal((await h.message({ type: 'runSweepNow' })).closed, 0, 'two visible tabs are at the target');
  const zero = makeHarness({ tabs: [makeTab(1, { hidden: true })], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  assert.equal((await zero.message({ type: 'runSweepNow' })).closed, 0, 'idle two hours, but hidden');
});

// Ben, 11-25 (D4): "Clear only this mode".
test('Clear in a private window erases only private history, and in a normal window only normal history', async () => {
  const now = Date.now();
  const normal = { id: 'n', url: 'https://normal.test/', title: 'N', closedAt: now, status: 'closed', windowId: 1, incognito: false };
  const priv = { id: 'p', url: 'https://private.test/', title: 'P', closedAt: now, status: 'closed', windowId: 3, incognito: true };
  for (const [fromPrivate, survivor] of [[true, 'n'], [false, 'p']]) {
    const h = makeHarness({ localSeed: { 'ttt.cleanupHistory': [normal] }, sessionSeed: { 'ttt.cleanupHistory': [priv] } });
    await h.message({ type: 'clearCleanupHistory' }, fromPrivate);
    const left = [...(h.storageLocal.data['ttt.cleanupHistory'] || []), ...(h.storageSession.data['ttt.cleanupHistory'] || [])];
    assert.deepEqual(left.map((entry) => entry.id), [survivor], fromPrivate ? 'from a private window' : 'from a normal window');
  }
});

// Ben, 11-25 (D1 follow-up): "15 minutes".
test('new installs default to a 15-minute Idle limit, and an update keeps a saved limit', async () => {
  const fresh = makeHarness({});
  await fresh.browser.runtime.onInstalled.emit({ reason: 'install' });
  assert.equal(fresh.storageLocal.data.maxAgeMinutes, 15);
  const updated = makeHarness({ settings: { maxAgeMinutes: 60 } });
  await updated.browser.runtime.onInstalled.emit({ reason: 'update' });
  assert.equal(updated.storageLocal.data.maxAgeMinutes, 60);
});

test('separate pool budgets preserve the global idle priority order', async () => {
  const tabs = Array.from({ length: 8 }, (_, i) => makeTab(i + 1, {
    pinned: i % 2 === 1, age: (120 - i * 10) * 60_000
  }));
  const h = makeHarness({ tabs, settings: { tabThreshold: 2, closePinned: true } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(run.ids), [1, 2, 3, 4]);
});

test('target zero leaves both pools unlimited while preserving pinned protection', async () => {
  for (const closePinned of [false, true]) {
    const tabs = Array.from({ length: 6 }, (_, i) => makeTab(i + 1, { pinned: i >= 3 }));
    const h = makeHarness({ tabs, settings: { tabThreshold: 0, closePinned } });
    const run = await h.message({ type: 'runSweepNow' });
    assert.deepEqual(Array.from(run.ids), closePinned ? [1, 2, 3, 4, 5, 6] : [1, 2, 3]);
  }
});

test('unread tabs honor a configured 10-minute grace and still obey target and idle rules', async () => {
  const unreadUnderFloor = makeTab(1, { age: 30 * 60_000 });
  const under = makeHarness({ tabs: [unreadUnderFloor], settings: { tabThreshold: 0, maxAgeMinutes: 60, dumpMaxAgeMinutes: 10 } });
  await under.browser.sessions.setTabValue(1, 'ttt.visited', false);
  await under.settle();
  under.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await under.alarm();
  assert.equal(under.tabs.length, 1);

  const unreadPressure = Array.from({ length: 21 }, (_, i) => makeTab(i + 1, { age: 90 * 60_000 }));
  const pressure = makeHarness({ tabs: unreadPressure, settings: { tabThreshold: 20, maxAgeMinutes: 60, dumpMaxAgeMinutes: 10 } });
  for (const tab of unreadPressure) await pressure.browser.sessions.setTabValue(tab.id, 'ttt.visited', false);
  await pressure.settle();
  pressure.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await pressure.alarm();
  assert.equal(pressure.tabs.length, 20); // one eligible tab may close; the 20-tab target remains

  const graceTabs = Array.from({ length: 21 }, (_, i) => makeTab(i + 1, { age: 10 * 60_000 }));
  const grace = makeHarness({ tabs: graceTabs, settings: { tabThreshold: 20, maxAgeMinutes: 60, dumpMaxAgeMinutes: 10 } });
  for (const tab of graceTabs) await grace.browser.sessions.setTabValue(tab.id, 'ttt.visited', false);
  await grace.settle();
  grace.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await grace.alarm();
  assert.equal(grace.tabs.length, 21); // ten minutes idle is under the 60-minute Idle limit, unread or not
});

test('unread 10 is enforced before the deadline and does not become a 60-minute minimum', async () => {
  const h = makeHarness({ tabs: [makeTab(1, { age: 9 * 60000 }), makeTab(2, { age: 11 * 60000 })], settings: { tabThreshold: 0, maxAgeMinutes: 1, dumpMaxAgeMinutes: 10 } });
  for (const tab of h.tabs) await h.browser.sessions.setTabValue(tab.id, 'ttt.visited', false);
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), [2]);
});

test('setting unread protection to zero disables its separate age guard', async () => {
  const tab = makeTab(1, { age: 10 * 60_000 });
  const h = makeHarness({ tabs: [tab], settings: { tabThreshold: 0, maxAgeMinutes: 5, dumpMaxAgeMinutes: 0 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.browser.sessions.setTabValue(1, 'ttt.visited', false);
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), [1]);
});

test('recent activity decays with a 24-hour half-life and migrates lifetime totals lazily', async () => {
  const tab = makeTab(1, { age: 60 * 60_000 });
  const h = makeHarness({ tabs: [tab], settings: { tabThreshold: 0, maxAgeMinutes: 20 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.browser.sessions.setTabValue(1, 'ttt.activeMs', 60 * 60_000);
  // Migration anchors to last access; after a day the former lifetime bonus has decayed away.
  tab.lastAccessed = Date.now() - 24 * 60 * 60_000;
  const preview = await h.message({ type: 'previewSweep' });
  assert.deepEqual(Array.from(preview.ids), [1]);
  const recent = await h.browser.sessions.getTabValue(1, 'ttt.recentUsage');
  assert.equal(recent.ms, 60 * 60_000);
  assert.ok(Date.now() - recent.at >= 24 * 60 * 60_000 - 1000);

  const freshTab = makeTab(2, { age: 75 * 60_000 });
  const fresh = makeHarness({ tabs: [freshTab], settings: { tabThreshold: 0, maxAgeMinutes: 20 } });
  await fresh.settle();
  fresh.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await fresh.browser.sessions.setTabValue(2, 'ttt.recentUsage', { ms: 60 * 60_000, at: Date.now() - 24 * 60 * 60_000 });
  assert.deepEqual(Array.from((await fresh.message({ type: 'previewSweep' })).ids), [2]);
});

test('five-minute startup pause persists through event-page restarts', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  const deadline = h.storageSession.data['ttt.startupPauseUntil'];
  assert.ok(deadline > Date.now());
  h.freshEventPage();
  await h.settle();
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  await h.alarm();
  assert.equal(h.tabs.length, 1);
});

test('selected, pinned, audible, sharing, Keep, and protected-group tabs survive cleanup', async () => {
  const tabs = [
    makeTab(1, { active: true }), makeTab(2, { pinned: true }), makeTab(3, { audible: true }),
    makeTab(4, { sharingState: { camera: true } }), makeTab(5, { groupId: 7 }), makeTab(6), makeTab(7)
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.browser.sessions.setTabValue(6, 'ttt.keep', true);
  const preview = await h.message({ type: 'previewSweep' });
  assert.deepEqual(Array.from(preview.ids), [7]);
  assert.equal(tabs.filter((tab) => tab.id !== 7 && Array.from(preview.ids).includes(tab.id)).length, 0);
});

test('nondefault container tabs are protected without cookies permission', async () => {
  const h = makeHarness({
    tabs: [makeTab(1, { cookieStoreId: 'firefox-container-1' })],
    settings: { tabThreshold: 0, maxAgeMinutes: 1 }
  });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
});

test('extension, file, reader view, session restore and developer tools pages stay protected', async () => {
  const urls = [
    'moz-extension://extension-uuid/options.html', 'file:///C:/private/document.html',
    'about:reader?url=https%3A%2F%2Fexample.test%2Farticle', 'about:sessionrestore', 'about:welcomeback',
    'about:devtools-toolbox?type=tab', 'view-source:https://example.test/', 'data:text/plain,hello'
  ];
  const h = makeHarness({ tabs: urls.map((url, i) => makeTab(i + 1, { url })), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  assert.equal((await h.message({ type: 'runSweepNow' })).closed, 0);
});

/* Ben, 12-08: blank new tabs close after 5 minutes at any tab count, and Firefox's own pages close like websites. */

async function automaticSweep(h) {
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await h.alarm();
}
const ids = (h) => h.tabs.map((tab) => tab.id).sort((a, b) => a - b);
const historyUrls = (h) => Array.from(h.storageLocal.data['ttt.cleanupHistory'] || [], (entry) => entry.url);

test('blank new tabs close after 5 minutes unused, even in a window far below the target', async () => {
  const tabs = [
    makeTab(1, { url: 'about:newtab', age: 6 * 60_000 }),
    makeTab(2, { url: 'about:home', age: 6 * 60_000 }),
    makeTab(3, { url: 'about:newtab', age: 6 * 60_000 }),
    makeTab(4, { url: 'about:newtab', age: 4 * 60_000 }),
    makeTab(5, { age: 3 * 24 * 60 * 60_000 })
  ];
  const h = makeHarness({ tabs, settings: { tabThreshold: 20, maxAgeMinutes: 60 } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [4, 5]);
});

test('the 5-minute wait is the blank rule even when the Idle limit is shorter', async () => {
  const h = makeHarness({ tabs: [makeTab(1, { url: 'about:newtab', age: 4 * 60_000 })], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1]);
});

test('a blank tab that is selected, pinned, grouped, in a container or kept stays', async () => {
  const blank = (id, extra) => makeTab(id, { url: 'about:newtab', ...extra });
  const h = makeHarness({
    tabs: [blank(1, { active: true }), blank(2, { pinned: true }), blank(3, { groupId: 7 }),
      blank(4, { cookieStoreId: 'firefox-container-1' }), blank(5)],
    settings: { tabThreshold: 0, maxAgeMinutes: 1 },
    tabValueSeed: { 5: { 'ttt.keep': true } }
  });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 2, 3, 4, 5]);
});

test('closed blank tabs are not written to cleanup history; websites closed beside them are', async () => {
  const h = makeHarness({ tabs: [makeTab(1, { url: 'about:newtab' }), makeTab(2)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 2);
  assert.deepEqual(historyUrls(h), ['https://example2.test/']);
});

test('blank tabs go first and count toward a window\'s excess, so websites are spared', async () => {
  const sites = [1, 2, 3, 4].map((id) => makeTab(id, { age: 3 * 60 * 60_000 }));
  const blanks = [5, 6].map((id) => makeTab(id, { url: 'about:newtab', age: 6 * 60_000 }));
  const h = makeHarness({ tabs: [...sites, ...blanks], settings: { tabThreshold: 4, maxAgeMinutes: 60 } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 2, 3, 4]);
});

test('a blank tab that starts loading a website just before the close is kept', async () => {
  const tabs = [makeTab(1, { url: 'about:newtab' })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  h.onQuery((n, live) => { if (n === 3) live[0].url = 'https://typed.test/'; });
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 0);
  assert.deepEqual(ids(h), [1]);
});

test('Firefox\'s own pages close like websites: only above the target, after the Idle limit, saved in history', async () => {
  const urls = ['about:preferences#privacy', 'about:addons', 'about:config', 'about:downloads', 'about:debugging#/setup', 'about:logins'];
  const pages = () => urls.map((url, i) => makeTab(i + 1, { url }));
  const under = makeHarness({ tabs: pages(), settings: { tabThreshold: 20, maxAgeMinutes: 1 } });
  assert.equal((await under.message({ type: 'runSweepNow' })).closed, 0, 'below the target');
  const fresh = makeHarness({ tabs: [makeTab(1, { url: 'about:config', age: 6 * 60_000 })], settings: { tabThreshold: 0, maxAgeMinutes: 60 } });
  assert.equal((await fresh.message({ type: 'runSweepNow' })).closed, 0, 'not past the Idle limit');
  const over = makeHarness({ tabs: pages(), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await over.message({ type: 'runSweepNow' });
  assert.equal(run.count, urls.length);
  await over.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.deepEqual(historyUrls(over).sort(), [...urls].sort());
});

test('group protection can be overridden for the whole group and restored', async () => {
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: false })).ok, true);
  assert.equal((await h.message({ type: 'previewSweep' })).count, 2);
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: true })).ok, true);
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
});

test('group protection override is cleared when a tab changes groups', async () => {
  const tab = makeTab(1, { groupId: 7 });
  const h = makeHarness({ tabs: [tab], settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: false })).ok, true);
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), [1]);
  tab.groupId = 8;
  await h.browser.tabs.onUpdated.emit(tab.id, { groupId: 8 });
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
});

// Makes the next group-protection write for one tab fail; `close` also removes that tab first, as if it closed mid-write.
function failGroupWrite(h, tabId, { close = false } = {}) {
  const write = h.browser.sessions.setTabValue;
  let done = false;
  h.browser.sessions.setTabValue = async (id, key, value) => {
    if (!done && id === tabId && key === 'ttt.groupProtection') {
      done = true;
      if (close) h.tabs.splice(h.tabs.findIndex((tab) => tab.id === tabId), 1);
      throw new Error('simulated write failure');
    }
    return write(id, key, value);
  };
}

test('a group protection change that fails halfway reports the protection actually in force', async () => {
  // Default off, group 7 explicitly protected; then Unprotect fails for tab 2, which keeps its "protected" value.
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: false } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: true })).ok, true);
  failGroupWrite(h, 2);
  const result = await h.message({ type: 'setGroupProtection', groupId: 7, protected: false });
  assert.deepEqual({ ok: result.ok, protected: result.protected }, { ok: false, protected: true });
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
  await h.alarm();
  assert.equal(h.tabs.length, 2);
});

test('a failed group change is rolled back, so the member whose write failed closing later cannot unprotect the rest', async () => {
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: false } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: true })).ok, true);
  failGroupWrite(h, 2);
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: false })).protected, true);
  h.tabs.splice(h.tabs.findIndex((tab) => tab.id === 2), 1); // later, the tab whose write failed is closed
  await h.alarm();
  assert.deepEqual(h.tabs.map((tab) => tab.id), [1]);
});

test('a group change whose result cannot be read back is reported as unknown, not as success', async () => {
  for (const wanted of [true, false]) {
    const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 })];
    const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: !wanted } });
    await h.settle();
    // query 1 finds the members; query 2 is the read-back after the writes
    h.onQuery((n) => { if (n === 2) throw new Error('simulated tab list failure'); });
    const result = await h.message({ type: 'setGroupProtection', groupId: 7, protected: wanted });
    assert.deepEqual({ ok: result.ok, protected: result.protected }, { ok: false, protected: null }, `protect ${wanted}`);
  }
});

test('rolling back a failed group change never writes the old value into a tab that moved to another group', async () => {
  // Group 7 is explicitly unprotected; group 8 is protected by default. Protecting group 7 succeeds for tab 1,
  // which then moves to group 8 (Firefox clears its policy), and fails for tab 2: the rollback must skip tab 1.
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 }), makeTab(3, { groupId: 8 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: false })).ok, true);
  failGroupWrite(h, 2);
  const write = h.browser.sessions.setTabValue;
  h.browser.sessions.setTabValue = async (id, key, value) => {
    await write(id, key, value);
    if (id === 1 && key === 'ttt.groupProtection' && value === true) {
      h.tabs.find((tab) => tab.id === 1).groupId = 8;
      await h.browser.tabs.onUpdated.emit(1, { groupId: 8 });
    }
  };
  await h.message({ type: 'setGroupProtection', groupId: 7, protected: true });
  await h.alarm();
  assert.ok(h.tabs.some((tab) => tab.id === 1) && h.tabs.some((tab) => tab.id === 3), 'group 8 stays protected');
});

test('rollback re-checks each tab right before writing, so a move after the last tab list is not overwritten', async () => {
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 }), makeTab(3, { groupId: 8 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: false })).ok, true);
  failGroupWrite(h, 2);
  // query 1 finds the members; query 2 is the rollback's membership check: tab 1 moves to group 8 right after it
  h.onQuery(async (n, live) => {
    if (n !== 2) return;
    live.find((tab) => tab.id === 1).groupId = 8;
    await h.browser.tabs.onUpdated.emit(1, { groupId: 8 });
  });
  await h.message({ type: 'setGroupProtection', groupId: 7, protected: true });
  await h.alarm();
  assert.ok(h.tabs.some((tab) => tab.id === 1) && h.tabs.some((tab) => tab.id === 3), 'group 8 stays protected');
});

test('a member that moved out and closed mid-change does not stop the rollback for the others', async () => {
  // Group 7 explicitly protected. Unprotect: tab 2's write fails (it keeps "protected"); tab 3 leaves the group and
  // closes, so clearing its old policy fails. Tab 1 must still get "protected" back, or it is exposed once tab 2 closes.
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 }), makeTab(3, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: false } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.equal((await h.message({ type: 'setGroupProtection', groupId: 7, protected: true })).ok, true);
  failGroupWrite(h, 2);
  const write = h.browser.sessions.setTabValue;
  h.browser.sessions.setTabValue = async (id, key, value) => {
    await write(id, key, value);
    if (id === 3 && key === 'ttt.groupProtection' && value === false) {
      h.tabs.find((tab) => tab.id === 3).groupId = -1;
      h.tabs.splice(h.tabs.findIndex((tab) => tab.id === 3), 1); // gone before its policy can be cleared
      await h.browser.tabs.onUpdated.emit(3, { groupId: -1 });
    }
  };
  await h.message({ type: 'setGroupProtection', groupId: 7, protected: false });
  h.tabs.splice(h.tabs.findIndex((tab) => tab.id === 2), 1);
  await h.alarm();
  assert.deepEqual(h.tabs.map((tab) => tab.id), [1]);
});

test('an unreadable group policy is reported as unknown (null) to the popup, and the sweep still protects it', async () => {
  const tabs = [makeTab(1, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: false } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const read = h.browser.sessions.getTabValue;
  h.browser.sessions.getTabValue = async (id, key) => {
    if (key === 'ttt.groupProtection') throw new Error('simulated read failure');
    return read(id, key);
  };
  assert.equal((await h.message({ type: 'getGroupProtection' })).protection[7], null);
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), []);
});

test('a group member closing during a protection change does not block the change for the rest', async () => {
  const tabs = [makeTab(1, { groupId: 7 }), makeTab(2, { groupId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1, protectGroups: true } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  failGroupWrite(h, 2, { close: true });
  const result = await h.message({ type: 'setGroupProtection', groupId: 7, protected: false });
  assert.deepEqual({ ok: result.ok, protected: result.protected }, { ok: true, protected: false });
  assert.deepEqual(Array.from((await h.message({ type: 'previewSweep' })).ids), [1]);
});

test('manual hard age overrides target and unread guard; automatic sweep ignores hard age', async () => {
  const makeHardAgeHarness = () => makeHarness({
    tabs: [makeTab(1, { age: 10 * 60_000 })],
    settings: { tabThreshold: 20, maxAgeMinutes: 60, hardMaxAgeEnabled: true, hardMaxAgeMinutes: 5, dumpMaxAgeMinutes: 60 }
  });
  const automatic = makeHardAgeHarness();
  await automatic.settle();
  automatic.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  await automatic.browser.sessions.setTabValue(1, 'ttt.visited', false);
  await automatic.alarm();
  assert.equal(automatic.tabs.length, 1);

  const manual = makeHardAgeHarness();
  await manual.browser.sessions.setTabValue(1, 'ttt.visited', false);
  const confirmation = await manual.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(confirmation.ids), [1]);
  const result = await manual.message({ type: 'confirmAndRunSweep', ids: [1] });
  assert.equal(result.closed, 1);
});

test('history older than 30 days is omitted from the history view', async () => {
  const old = { id: 'old', batchId: 'old-batch', url: 'https://old.test/', title: 'Old', closedAt: Date.now() - 31 * 24 * 60 * 60_000, status: 'closed' };
  const recent = { ...old, id: 'recent', closedAt: Date.now() - 29 * 24 * 60 * 60_000 };
  const h = makeHarness({ localSeed: { 'ttt.cleanupHistory': [old, recent] } });
  const entries = (await h.message({ type: 'getCleanupHistory' })).entries;
  assert.deepEqual(Array.from(entries, (entry) => entry.id), ['recent']);
  assert.deepEqual(h.storageLocal.data['ttt.cleanupHistory'].map((entry) => entry.id), ['recent']);
});

test('scheduled alarm physically prunes expired history even when cleanup is disabled', async () => {
  const cutoffOld = Date.now() - 31 * 24 * 60 * 60_000;
  const cutoffRecent = Date.now() - 2 * 24 * 60 * 60_000;
  const local = [
    { id: 'old-local', closedAt: cutoffOld, status: 'closed' },
    { id: 'new-local', closedAt: cutoffRecent, status: 'closed' }
  ];
  const session = [
    { id: 'old-private', closedAt: cutoffOld, status: 'closed' },
    { id: 'new-private', closedAt: cutoffRecent, status: 'closed' }
  ];
  const h = makeHarness({ settings: { enabled: false }, localSeed: { 'ttt.cleanupHistory': local }, sessionSeed: { 'ttt.cleanupHistory': session } });
  await h.settle();
  await h.alarm();
  assert.deepEqual(h.storageLocal.data['ttt.cleanupHistory'].map((entry) => entry.id), ['new-local']);
  assert.deepEqual(h.storageSession.data['ttt.cleanupHistory'].map((entry) => entry.id), ['new-private']);
});

test('revalidation skips a tab selected or kept while history is being written', async () => {
  for (const mutate of [
    async (h) => { h.tabs[0].active = true; },
    async (h) => { await h.browser.sessions.setTabValue(1, 'ttt.keep', true); }
  ]) {
    const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
    const run = await h.message({ type: 'runSweepNow' });
    h.storageLocal.setOnSet(async (values) => {
      const pending = values['ttt.cleanupHistory'];
      if (Array.isArray(pending) && pending.some((entry) => entry.status === 'pending')) {
        h.storageLocal.setOnSet(null);
        await mutate(h);
      }
    });
    const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
    assert.equal(result.closed, 0);
    assert.equal(h.tabs.length, 1);
    assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 0);
  }
});

test('manual confirmation closes only the exact approved ids', async () => {
  const h = makeHarness({ tabs: [1, 2, 3].map((id) => makeTab(id)), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const confirmation = await h.message({ type: 'runSweepNow' });
  assert.equal(confirmation.needsConfirmation, true);
  const result = await h.message({ type: 'confirmAndRunSweep', ids: [confirmation.ids[1]] });
  assert.equal(result.closed, 1);
  assert.deepEqual(h.tabs.map((tab) => tab.id).sort(), Array.from(confirmation.ids).filter((id) => id !== confirmation.ids[1]).sort());
});

test('serializes concurrent manual cleanup mutations without duplicate history records', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const [a, b] = await Promise.all([
    h.message({ type: 'runSweepNow' }),
    h.message({ type: 'runSweepNow' })
  ]);
  const ids = a.ids || b.ids;
  const results = await Promise.all([
    h.message({ type: 'confirmAndRunSweep', ids }),
    h.message({ type: 'confirmAndRunSweep', ids })
  ]);
  assert.equal(results.reduce((sum, result) => sum + result.closed, 0), 1);
  assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 1);
});


test('a tab selected, pinned or loading after the last tab list was read is not closed', async () => {
  for (const change of [{ active: true }, { pinned: true }, { status: 'loading' }]) {
    const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    // the sweep's own list is query 1; the close loop takes 2 (start) and 3 (final): change the tab right after 3
    h.onQuery((n, live) => { if (n === 3) Object.assign(live[0], change); });
    await h.alarm();
    assert.equal(h.tabs.length, 1, JSON.stringify(change));
    assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 0, JSON.stringify(change));
  }
});

test('a tab pinned or unpinned after the last tab list was read is not closed from the wrong pool', async () => {
  // Target 2 with pinned cleanup on. Tab 1 (idle 2 h) is the only eligible tab, one over the target in its pool.
  // Moving it to the other pool right after the final list read leaves both pools at the target: nothing may close.
  for (const startsPinned of [false, true]) {
    const tabs = [
      makeTab(1, { pinned: startsPinned }),
      makeTab(2, { pinned: startsPinned, age: 5 * 60_000 }),
      makeTab(3, { pinned: startsPinned, age: 5 * 60_000 }),
      makeTab(4, { pinned: !startsPinned, age: 5 * 60_000 })
    ];
    const h = makeHarness({ tabs, settings: { tabThreshold: 2, closePinned: true, maxAgeMinutes: 60 } });
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    h.onQuery((n, live) => { if (n === 3) live.find((tab) => tab.id === 1).pinned = !startsPinned; });
    await h.alarm();
    assert.equal(h.tabs.length, 4, startsPinned ? 'unpinned late' : 'pinned late');
  }
});

test('a different tab pinned or unpinned after the last tab list was read stops a close that would undercut the target', async () => {
  // Same setup; this time tab 2 moves to the other pool, leaving tab 1's pool exactly at the target.
  for (const startsPinned of [false, true]) {
    const tabs = [
      makeTab(1, { pinned: startsPinned }),
      makeTab(2, { pinned: startsPinned, age: 5 * 60_000 }),
      makeTab(3, { pinned: startsPinned, age: 5 * 60_000 }),
      makeTab(4, { pinned: !startsPinned, age: 5 * 60_000 })
    ];
    const h = makeHarness({ tabs, settings: { tabThreshold: 2, closePinned: true, maxAgeMinutes: 60 } });
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    h.onQuery((n, live) => { if (n === 3) live.find((tab) => tab.id === 2).pinned = !startsPinned; });
    await h.alarm();
    assert.equal(h.tabs.length, 4, startsPinned ? 'other tab unpinned late' : 'other tab pinned late');
  }
});

test('only a shrinking pool stops a target-based close; unrelated tab activity does not', async () => {
  const setup = (settings) => {
    const tabs = [makeTab(1), makeTab(2, { age: 5 * 60_000 }), makeTab(3, { age: 5 * 60_000 })];
    return makeHarness({ tabs, settings: { maxAgeMinutes: 60, ...settings } });
  };
  const run = async (h, change) => {
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    h.onQuery((n, live) => { if (n === 3) change(live); });
    await h.alarm();
    return h.tabs.some((tab) => tab.id === 1) ? 'kept' : 'closed';
  };
  const openPinned = (live) => live.push(makeTab(99, { pinned: true, age: 0 }));
  const openRegular = (live) => live.push(makeTab(99, { age: 0 }));
  const closeSamePool = (live) => live.splice(live.findIndex((tab) => tab.id === 3), 1);
  assert.equal(await run(setup({ tabThreshold: 2 }), openPinned), 'closed', 'a pinned tab opening does not matter');
  assert.equal(await run(setup({ tabThreshold: 2 }), openRegular), 'closed', 'the pool growing does not matter');
  assert.equal(await run(setup({ tabThreshold: 0 }), closeSamePool), 'closed', 'with no target, pool size does not matter');
  assert.equal(await run(setup({ tabThreshold: 2 }), closeSamePool), 'kept', 'the pool would drop below the target');
});

test('turning Enabled off stops an automatic sweep that is already running', async () => {
  const h = makeHarness({ tabs: [makeTab(1), makeTab(2)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  h.storageLocal.setOnSet(async (values) => {
    const pending = values['ttt.cleanupHistory'];
    if (Array.isArray(pending) && pending.some((entry) => entry.status === 'pending')) {
      h.storageLocal.setOnSet(null);
      h.storageLocal.data.enabled = false; // the owner flips the switch while history is being written
    }
  });
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 0);
});

test('manual Run now still closes tabs while Enabled is off', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { enabled: false, tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(result.closed, 1);
  assert.equal(h.tabs.length, 0);
});

test('the toolbar popup in a private window (no sender.tab) sees and restores private history, a normal one never does', async () => {
  // Seeded: private windows are left alone now (D3), so private records only come from earlier versions.
  const entry = { id: 'private-entry', batchId: 'b', url: 'https://private.example/', title: 'Private', closedAt: Date.now(), status: 'closed', windowId: 2, incognito: true, cookieStoreId: 'firefox-private' };
  const h = makeHarness({ sessionSeed: { 'ttt.cleanupHistory': [entry] }, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  h.windows.splice(0, h.windows.length, { id: 2, focused: true, incognito: true });
  const seen = await h.popupMessage({ type: 'getCleanupHistory' });
  assert.equal(seen.entries.length, 1);
  const restored = await h.popupMessage({ type: 'restoreCleanupHistory', ids: [seen.entries[0].id] });
  assert.equal(restored.restored, 1);
  h.windows.splice(0, h.windows.length, { id: 1, focused: true, incognito: false });
  assert.equal((await h.popupMessage({ type: 'getCleanupHistory' })).entries.length, 0);
});

function controlledClock() {
  let value = Date.UTC(2026, 10, 7, 12);
  return { now: () => value, advance(ms) { value += ms; } };
}

function timedTab(clock, id, { age = 0, ...rest } = {}) {
  return makeTab(id, { ...rest, lastAccessed: clock.now() - age });
}

// Time passing with Firefox running: the alarm fires every minute.
async function runFor(h, clock, minutes) {
  for (let i = 0; i < minutes; i++) { clock.advance(60_000); await h.alarm(); }
}

async function selectTab(h, clock, id) {
  const selected = h.tabs.find((tab) => tab.id === id);
  // Firefox updates both the old and new tab on selection, before onActivated:
  // https://github.com/mozilla-firefox/firefox/blob/main/browser/components/tabbrowser/Tabbrowser.sys.mjs
  for (const tab of h.tabs) {
    if (tab.windowId !== selected.windowId) continue;
    if (tab.active) tab.lastAccessed = clock.now();
    tab.active = tab.id === id;
  }
  selected.lastAccessed = clock.now();
  await h.browser.tabs.onActivated.emit({ tabId: id, windowId: selected.windowId });
}

async function focusWindow(h, id) {
  for (const win of h.windows) win.focused = win.id === id;
  await h.browser.windows.onFocusChanged.emit(id);
}

test('activation, deactivation, focus loss and repeated alarms account for each stint once', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true }), timedTab(clock, 2)] });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(2 * 60_000);
  await h.alarm();
  await h.alarm();
  let state = await h.message({ type: 'getTabsState' });
  assert.equal(state.totalActiveMs[1], 2 * 60_000);
  assert.equal(state.idleMs[1], 0);
  assert.equal(state.idleMs[2], 2 * 60_000);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 2 * 60_000, 'the alarm saves the visit so far; reading adds nothing');
  await runFor(h, clock, 3);
  await selectTab(h, clock, 2);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 5 * 60_000);
  clock.advance(60_000);
  await focusWindow(h, -1);
  assert.equal(h.storageSession.data['ttt.stint'], undefined);
  clock.advance(3 * 60_000);
  await h.alarm();
  state = await h.message({ type: 'getTabsState' });
  assert.equal(state.totalActiveMs[1], 5 * 60_000);
  assert.equal(state.totalActiveMs[2], 60_000, 'time outside Firefox is not credited');
  await focusWindow(h, 1);
  clock.advance(2 * 60_000);
  await h.alarm();
  await h.alarm();
  state = await h.message({ type: 'getTabsState' });
  assert.equal(state.totalActiveMs[2], 3 * 60_000);
  assert.equal(state.idleMs[1], 6 * 60_000);
  assert.equal(state.idleMs[2], 0);
  // Saved minute by minute, so each minute fades from when it happened: within a second of fading it all at once.
  assert.ok(Math.abs(state.activeMs[1] - 5 * 60_000 * Math.pow(0.5, 6 * 60_000 / (24 * 60 * 60_000))) < 1000);
});

test('back-to-back activation and duplicate focus events do not double count time', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [1, 2, 3].map((id) => timedTab(clock, id, { active: id === 1 })) });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(1_000);
  h.tabs[0].active = false;
  h.tabs[0].lastAccessed = clock.now();
  h.tabs[1].active = true;
  h.tabs[1].lastAccessed = clock.now();
  const activated = h.browser.tabs.onActivated.emit({ tabId: 2, windowId: 1 });
  const focused = h.browser.windows.onFocusChanged.emit(1);
  await Promise.all([activated, focused, h.alarm(), h.alarm()]);
  clock.advance(1);
  const third = selectTab(h, clock, 3);
  clock.advance(1);
  const second = selectTab(h, clock, 2);
  await Promise.all([third, second]);
  clock.advance(10);
  const state = await h.message({ type: 'getTabsState' });
  assert.equal(state.totalActiveMs[1], 1_000);
  assert.equal(state.totalActiveMs[2], 11);
  assert.equal(state.totalActiveMs[3], 1);
  assert.equal(Object.values(state.totalActiveMs).reduce((sum, ms) => sum + ms, 0), 1_012);
  assert.equal(h.tabValues.get(2)['ttt.visited'], true);
});

test('only the focused window earns usage, including a switch between Firefox windows', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true }), timedTab(clock, 2, { active: true, windowId: 2 })] });
  h.windows.push({ id: 2, focused: false, incognito: false });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(60_000);
  await h.browser.tabs.onActivated.emit({ tabId: 2, windowId: 2 });
  assert.equal(h.storageSession.data['ttt.stint'].tabId, 1);
  await focusWindow(h, 2);
  clock.advance(2 * 60_000);
  await focusWindow(h, -1);
  // Tab state is per window (Phase 2): ask each tab's own window.
  assert.equal((await h.message({ type: 'getTabsState', windowId: 1 })).totalActiveMs[1], 60_000);
  assert.equal((await h.message({ type: 'getTabsState', windowId: 2 })).totalActiveMs[2], 2 * 60_000);
  assert.equal(h.tabValues.get(2)['ttt.visited'], true, 'activation still marks an unfocused tab visited');
});

test('repeated alarms cannot extend the 30-minute cap of one continuous visit', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true })] });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  for (let minute = 1; minute <= 45; minute++) {
    await runFor(h, clock, 1);
    assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], Math.min(minute, 30) * 60_000);
  }
  await focusWindow(h, -1);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 30 * 60_000);
  assert.equal(h.tabs.length, 1);
});

test('a long foreground visit earns usage but idle begins only after switching away', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true }), timedTab(clock, 2)], settings: { tabThreshold: 0, maxAgeMinutes: 5 } });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(20 * 60_000);
  await selectTab(h, clock, 2);
  const state = await h.message({ type: 'getTabsState' });
  assert.equal(state.idleMs[1], 0);
  assert.equal(state.totalActiveMs[1], 20 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  clock.advance(5 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 2, 'earned usage extends the five-minute base idle limit');
  // Keep alarms running normally so this checks usage grace rather than wake grace.
  for (let minute = 0; minute < 15; minute++) {
    clock.advance(60_000);
    await h.alarm();
  }
  assert.deepEqual(h.tabs.map((tab) => tab.id), [2]);
});

test('detach/attach restores lost per-tab values, idle age and Keep before later cleanup', async () => {
  const clock = controlledClock();
  const tab = timedTab(clock, 1, { age: 20 * 60_000 });
  const saved = { 'ttt.createdAt': clock.now() - 60 * 60_000, 'ttt.keep': true, 'ttt.visited': true, 'ttt.activeMs': 30_000, 'ttt.recentUsage': { ms: 30_000, at: clock.now() } };
  const h = makeHarness({ now: clock.now, tabs: [tab], tabValueSeed: { 1: saved }, settings: { tabThreshold: 0, maxAgeMinutes: 30 } });
  h.windows.push({ id: 2, focused: false, incognito: false });
  await h.settle();
  clock.advance(6 * 60_000);
  const before = await h.message({ type: 'getTabsState' });
  await h.browser.tabs.onDetached.emit(1, { oldWindowId: 1, oldPosition: 0 });
  h.tabValues.delete(1); // Model Firefox losing tab session values during the move.
  tab.windowId = 2;
  await h.browser.tabs.onAttached.emit(1, { newWindowId: 2, newPosition: 0 });
  const after = await h.message({ type: 'getTabsState', windowId: 2 }); // tab state is per window (Phase 2)
  assert.equal(after.idleMs[1], before.idleMs[1]);
  assert.equal(after.totalActiveMs[1], before.totalActiveMs[1]);
  assert.equal(after.activeMs[1], before.activeMs[1]);
  assert.equal(after.createdAt[1], before.createdAt[1]);
  assert.equal(after.keep[1], true);
  assert.equal(h.storageSession.data['ttt.moving.1'], undefined);
  await h.browser.sessions.setTabValue(1, 'ttt.keep', false);
  await h.alarm();
  assert.equal(h.tabs.length, 1, 'the move cannot close an unkept tab before its idle deadline');
  await h.browser.sessions.setTabValue(1, 'ttt.keep', true);
  clock.advance(5 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 1, 'Keep protects the moved tab past its idle deadline');
  await h.browser.sessions.setTabValue(1, 'ttt.keep', false);
  await Promise.all([h.alarm(), h.alarm()]);
  assert.equal(h.tabs.length, 0);
  assert.equal(h.recentlyClosed.length, 1);
  assert.equal((await h.message({ type: 'getCleanupHistory' })).entries.length, 1);
});

test('back-to-back detach/attach waits for saving and does not overwrite newer landing values', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: 60_000 })], tabValueSeed: { 1: { 'ttt.keep': true, 'ttt.activeMs': 12_000 } } });
  await h.settle();
  let releaseSave;
  let saving;
  const saveStarted = new Promise((resolve) => { saving = resolve; });
  h.storageSession.setOnSet(async (values) => {
    if (!values['ttt.moving.1']) return;
    saving();
    await new Promise((resolve) => { releaseSave = resolve; });
  });
  const detached = h.browser.tabs.onDetached.emit(1, { oldWindowId: 1 });
  await saveStarted;
  h.tabValues.delete(1);
  h.tabs[0].windowId = 2;
  const attached = h.browser.tabs.onAttached.emit(1, { newWindowId: 2 });
  h.storageSession.setOnSet(null);
  releaseSave();
  await Promise.all([detached, attached]);
  assert.equal(h.tabValues.get(1)['ttt.keep'], true);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 12_000);
  assert.equal(h.storageSession.data['ttt.moving.1'], undefined);
  await h.browser.tabs.onDetached.emit(1, { oldWindowId: 2 });
  await h.browser.sessions.setTabValue(1, 'ttt.keep', false);
  await h.browser.sessions.setTabValue(1, 'ttt.activeMs', 13_000);
  h.tabs[0].windowId = 1;
  await h.browser.tabs.onAttached.emit(1, { newWindowId: 1 });
  assert.equal(h.tabValues.get(1)['ttt.keep'], false);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 13_000);
});

test('group moves preserve usage and Keep, and an unkept tab closes only after its idle deadline', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { groupId: 7 }), timedTab(clock, 2, { groupId: 7 })], tabValueSeed: { 1: { 'ttt.keep': true, 'ttt.activeMs': 30_000 }, 2: { 'ttt.activeMs': 30_000 } }, settings: { tabThreshold: 0, maxAgeMinutes: 10, protectGroups: false } });
  await h.settle();
  clock.advance(6 * 60_000);
  const before = await h.message({ type: 'getTabsState' });
  for (const tab of h.tabs) {
    tab.groupId = 8;
    await h.browser.tabs.onUpdated.emit(tab.id, { groupId: 8 });
  }
  const after = await h.message({ type: 'getTabsState' });
  for (const id of [1, 2]) {
    assert.equal(after.idleMs[id], before.idleMs[id]);
    assert.equal(after.totalActiveMs[id], before.totalActiveMs[id]);
    assert.equal(after.keep[id], before.keep[id]);
  }
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  clock.advance(4 * 60_000);
  await Promise.all([h.alarm(), h.alarm()]);
  assert.deepEqual(h.tabs.map((tab) => tab.id), [1]);
  assert.equal(h.recentlyClosed.length, 1);
});

test('an eight-hour forward clock jump pauses automatic cleanup before resuming five per alarm', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: Array.from({ length: 7 }, (_, i) => timedTab(clock, i + 1)), settings: { tabThreshold: 0, maxAgeMinutes: 60 } });
  await h.settle();
  await h.alarm();
  assert.equal(h.tabs.length, 7);
  clock.advance(8 * 60 * 60_000);
  const state = await h.message({ type: 'getTabsState' });
  assert.ok(Object.values(state.idleMs).every((ms) => ms === 8 * 60 * 60_000));
  h.freshEventPage();
  await h.settle();
  await h.alarm();
  const deadline = clock.now() + 5 * 60_000;
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  assert.equal(h.storageSession.data['ttt.lastSweepAt'], clock.now());
  assert.equal(h.tabs.length, 7);
  assert.equal(h.recentlyClosed.length, 0);
  assert.equal((await h.message({ type: 'previewSweep' })).count, 0);
  for (let minute = 0; minute < 4; minute++) {
    clock.advance(60_000);
    await h.alarm();
    assert.equal(h.tabs.length, 7);
    assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
    assert.equal(h.storageSession.data['ttt.lastSweepAt'], clock.now());
  }
  clock.advance(60_000 - 1);
  await h.alarm();
  assert.equal(h.tabs.length, 7);
  clock.advance(1);
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  clock.advance(60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 0);
  assert.equal(h.recentlyClosed.length, 7);
});

test('a backward clock jump records the new sweep time without creating a pause', async () => {
  const clock = controlledClock();
  const deadline = clock.now() - 24 * 60 * 60_000;
  const h = makeHarness({ now: clock.now, tabs: Array.from({ length: 7 }, (_, i) => timedTab(clock, i + 1, { age: 24 * 60 * 60_000 })), settings: { tabThreshold: 0, maxAgeMinutes: 60 }, sessionSeed: { 'ttt.startupPauseUntil': deadline } });
  await h.settle();
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  clock.advance(-8 * 60 * 60_000);
  await h.alarm();
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  assert.equal(h.storageSession.data['ttt.lastSweepAt'], clock.now());
  assert.equal(h.tabs.length, 0);
});

test('one-minute sweeps never renew the pause, and an exactly five-minute gap does not pause', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: Array.from({ length: 7 }, (_, i) => timedTab(clock, i + 1, { age: 2 * 60 * 60_000 })), settings: { tabThreshold: 0, maxAgeMinutes: 60 } });
  await h.settle();
  const deadline = h.storageSession.data['ttt.startupPauseUntil'];
  assert.equal(h.storageSession.data['ttt.lastSweepAt'], undefined);
  for (let minute = 0; minute <= 6; minute++) {
    if (minute > 0) clock.advance(60_000);
    await h.alarm();
    assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
    assert.equal(h.storageSession.data['ttt.lastSweepAt'], clock.now());
    assert.equal(h.tabs.length, minute < 5 ? 7 : minute === 5 ? 2 : 0);
  }
  h.tabs.push(timedTab(clock, 8, { age: 2 * 60 * 60_000 }));
  clock.advance(5 * 60_000);
  await h.alarm();
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  assert.equal(h.tabs.length, 0);
});

test('manual cleanup still closes approved tabs during a wake pause without changing sweep time', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1)], settings: { tabThreshold: 0, maxAgeMinutes: 60 } });
  await h.settle();
  await h.alarm();
  clock.advance(8 * 60 * 60_000);
  await h.alarm();
  const deadline = h.storageSession.data['ttt.startupPauseUntil'];
  const lastSweep = h.storageSession.data['ttt.lastSweepAt'];
  assert.equal(deadline, clock.now() + 5 * 60_000);
  assert.equal(h.tabs.length, 1);
  clock.advance(60_000);
  const confirmation = await h.message({ type: 'runSweepNow' });
  assert.equal(confirmation.needsConfirmation, true);
  assert.deepEqual(Array.from(confirmation.ids), [1]);
  const result = await h.message({ type: 'confirmAndRunSweep', ids: confirmation.ids });
  assert.equal(result.closed, 1);
  assert.equal(h.tabs.length, 0);
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  assert.equal(h.storageSession.data['ttt.lastSweepAt'], lastSweep);
});

test('a forward clock jump caps foreground usage and never closes selected or kept tabs', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true }), timedTab(clock, 2)], tabValueSeed: { 2: { 'ttt.keep': true } }, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(8 * 60 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 2);
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], 30 * 60_000);
  await focusWindow(h, -1);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 30 * 60_000);
});

test('current behavior: a backward clock jump clamps idle and usage to zero but loses the open stint', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true }), timedTab(clock, 2)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(2 * 60_000);
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], 2 * 60_000);
  clock.advance(-8 * 60 * 60_000);
  await h.alarm();
  const state = await h.message({ type: 'getTabsState' });
  assert.deepEqual(Object.values(state.idleMs), [0, 0]);
  assert.deepEqual(Object.values(state.totalActiveMs), [0, 0]);
  assert.ok(Object.values(state.activeMs).every((ms) => Number.isFinite(ms) && ms >= 0));
  assert.equal(h.tabs.length, 2);
  await focusWindow(h, -1);
  // BUG? The two minutes already spent reading disappear when ending a stint
  // after a backward jump. Expected: retain elapsed use without negative time.
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 0);
});

test('event-page replacement reloads the live stint with exactly one listener per event', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true })] });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  const deadline = h.storageSession.data['ttt.startupPauseUntil'];
  clock.advance(2 * 60_000);
  h.freshEventPage();
  await h.settle();
  assert.equal(h.browser.runtime.onMessage.size, 1);
  assert.equal(h.browser.tabs.onActivated.size, 1);
  assert.equal(h.browser.alarms.onAlarm.size, 1);
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], deadline);
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], 2 * 60_000);
  clock.advance(60_000);
  await focusWindow(h, -1);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 3 * 60_000);
  assert.equal(h.storageSession.data['ttt.stint'], undefined);
});

test('browser startup preserves values on renumbered restored tabs and pauses cleanup for five minutes', async () => {
  const clock = controlledClock();
  const saved = { 'ttt.createdAt': clock.now() - 4 * 60 * 60_000, 'ttt.visited': true, 'ttt.keep': true, 'ttt.activeMs': 60_000, 'ttt.recentUsage': { ms: 60_000, at: clock.now() } };
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: 2 * 60 * 60_000 })], tabValueSeed: { 1: saved }, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  // Firefox owns the tab-attached values: restored tab 1 now has id 42.
  h.tabs[0].id = 42;
  h.tabValues.set(42, structuredClone(h.tabValues.get(1)));
  h.tabValues.delete(1);
  clock.advance(8 * 60 * 60_000);
  h.freshEventPage({ browserRestart: true });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  assert.equal(h.storageSession.data['ttt.startupPauseUntil'], clock.now() + 5 * 60_000);
  const state = await h.message({ type: 'getTabsState' });
  assert.equal(state.createdAt[42], saved['ttt.createdAt']);
  assert.equal(state.keep[42], true);
  assert.equal(state.totalActiveMs[42], 60_000);
  assert.equal(state.createdAt[1], undefined);
  await h.browser.sessions.setTabValue(42, 'ttt.keep', false);
  await h.alarm();
  assert.equal(h.tabs.length, 1);
  clock.advance(5 * 60_000 - 1);
  await h.alarm();
  assert.equal(h.tabs.length, 1);
  clock.advance(1);
  await h.alarm();
  await h.alarm();
  assert.equal(h.tabs.length, 0);
  assert.equal(h.recentlyClosed.length, 1);
});

test('a reused id on browser restart does not inherit the previous tab Keep, age or usage', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true })], tabValueSeed: { 1: { 'ttt.keep': true, 'ttt.activeMs': 10 * 60_000 } }, settings: { tabThreshold: 0, maxAgeMinutes: 10 } });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  clock.advance(8 * 60 * 60_000);
  h.tabs.splice(0, h.tabs.length, timedTab(clock, 1, { url: 'https://new-tab.test/' }));
  h.tabValues.clear(); // A new tab has no sessions values, regardless of its numeric id.
  h.freshEventPage({ browserRestart: true });
  await h.settle();
  await h.browser.tabs.onCreated.emit(h.tabs[0]);
  await h.browser.runtime.onStartup.emit();
  const state = await h.message({ type: 'getTabsState' });
  assert.equal(state.keep[1], false);
  assert.equal(state.totalActiveMs[1], 0);
  assert.equal(state.createdAt[1], clock.now());
  assert.equal(state.idleMs[1], 0);
  assert.equal(h.storageSession.data['ttt.stint'], undefined);
  clock.advance(5 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 1, 'startup expiry does not bypass the new tab idle/unread deadline');
  clock.advance(5 * 60_000);
  await h.alarm();
  assert.equal(h.tabs.length, 0);
});

test('startup discards an orphaned stint without writing values to a nonexistent tab', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { active: true })], sessionSeed: { 'ttt.stint': { tabId: 404, start: clock.now() - 60_000 } } });
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  assert.equal(h.tabValues.has(404), false);
  assert.equal(h.storageSession.data['ttt.stint'].tabId, 1);
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], 0);
  await focusWindow(h, -1);
  assert.equal(h.storageSession.data['ttt.stint'], undefined);
});

test('current behavior: startup leaves orphaned transfer snapshots in session storage', async () => {
  const clock = controlledClock();
  const snapshot = { 'ttt.keep': true, 'ttt.createdAt': clock.now() - 60_000 };
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1)], sessionSeed: { 'ttt.moving.404': snapshot } });
  await h.settle();
  h.freshEventPage();
  await h.settle();
  await h.browser.runtime.onStartup.emit();
  await h.alarm();
  // BUG? A detach without a matching attach leaves a snapshot for a tab that no
  // longer exists. Startup/sweeps should prune it rather than retain it all session.
  assert.deepEqual(h.storageSession.data['ttt.moving.404'], snapshot);
  assert.equal(h.tabValues.has(404), false);
  assert.equal((await h.message({ type: 'getTabsState' })).keep[1], false);
});

/* Ben, 12-08: "Ask before closing". Off to start. When on, tabs cleanup would close wait for a check in the popup
   (blank new tabs still close by themselves); the toolbar badge counts them per window; x leaves a tab open until it
   has been visited and goes unused again. */

function utilsContext() { const ctx = vm.createContext({ URL }); vm.runInContext(utilsSource, ctx); return ctx; }
// Tabs idle for hours, the longest first (ids from `from`).
const sites = (from, count, extra = {}) => Array.from({ length: count }, (_, i) => makeTab(from + i, { age: (3 + (count - i)) * 60 * 60_000, ...extra }));
const asking = { tabThreshold: 3, maxAgeMinutes: 1, askBeforeClosing: true };
const waitingIds = async (h, windowId = 1) => Array.from((await h.popupMessage({ type: 'previewSweep', windowId })).waiting, (row) => row.id);

test('Ask before closing is off to start, and a tab\'s left-alone mark moves with it between windows', () => {
  const ctx = utilsContext();
  assert.equal(vm.runInContext('DEFAULTS.askBeforeClosing', ctx), false);
  assert.ok(Array.from(vm.runInContext('Object.values(TAB_KEYS)', ctx)).includes('ttt.declinedAt'));
});

test('with Ask before closing on, a sweep closes only blank tabs and each window\'s badge counts what waits', async () => {
  const tabs = [...sites(1, 8), makeTab(20, { url: 'about:newtab', age: 6 * 60_000 }), ...sites(30, 5, { windowId: 2 }), makeTab(40, { windowId: 3 })];
  const total = tabs.length;
  const h = makeHarness({ tabs, settings: asking });
  h.windows.push({ id: 2, focused: false, incognito: false }, { id: 3, focused: false, incognito: false });
  await automaticSweep(h);
  assert.equal(h.tabs.some((tab) => tab.id === 20), false, 'the blank tab closed by itself');
  assert.equal(h.tabs.length, total - 1, 'no page closed without an OK');
  assert.equal(h.badges.get(1), '5', 'nine tabs, target 3, one excess taken by the blank tab');
  assert.equal(h.badges.get(2), '2');
  assert.equal(h.badges.get(3), '');
});

test('with Ask before closing off, nothing waits and no badge shows', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: { ...asking, askBeforeClosing: false } });
  await automaticSweep(h);
  assert.equal(h.tabs.length, 3, 'closes by itself, as before');
  for (const text of h.badges.values()) assert.equal(text, '');
  assert.deepEqual(await waitingIds(h), []);
});

test('the preview lists every waiting tab (not just five) with its title, address and idle time', async () => {
  const tabs = [...sites(1, 9), makeTab(20, { url: 'about:preferences', title: 'Settings', age: 3 * 24 * 60 * 60_000 }), makeTab(21, { url: 'about:newtab', age: 6 * 60_000 })];
  const h = makeHarness({ tabs, settings: { ...asking, tabThreshold: 2 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  const preview = await h.popupMessage({ type: 'previewSweep', windowId: 1 });
  assert.equal(preview.ask, true);
  assert.deepEqual(Array.from(preview.ids), [21], 'only the blank tab closes by itself');
  assert.equal(preview.waiting.length, 8, 'eleven tabs, target 2, one blank: eight wait');
  const settings = preview.waiting.find((row) => row.id === 20);
  assert.equal(settings.title, 'Settings');
  assert.equal(settings.firefoxPage, true);
  assert.ok(settings.idleMs >= 3 * 24 * 60 * 60_000 - 5000);
  const site = preview.waiting.find((row) => row.id === 1);
  assert.equal(site.host, 'example1.test');
  assert.equal(site.firefoxPage, false);
});

test('nothing waits during the startup pause, with Enabled off, or in a private window', async () => {
  const paused = makeHarness({ tabs: sites(1, 6), settings: asking });
  assert.deepEqual(await waitingIds(paused), [], 'startup pause');
  const off = makeHarness({ tabs: sites(1, 6), settings: { ...asking, enabled: false } });
  await automaticSweep(off);
  assert.deepEqual(await waitingIds(off), [], 'Enabled off');
  assert.equal(off.badges.get(1), '');
  const priv = makeHarness({ tabs: sites(1, 6, { windowId: 3, incognito: true, cookieStoreId: 'firefox-private' }), settings: asking });
  priv.windows.push({ id: 3, focused: false, incognito: true });
  await automaticSweep(priv);
  assert.equal(priv.badges.get(3), '');
  assert.deepEqual(await waitingIds(priv, 3), []);
});

test('a check closes exactly the approved tabs that still wait, saves them in history, and updates the badge', async () => {
  const h = makeHarness({ tabs: [...sites(1, 6), ...sites(30, 5, { windowId: 2 })], settings: asking });
  h.windows.push({ id: 2, focused: false, incognito: false });
  await automaticSweep(h);
  const waiting = await waitingIds(h);
  assert.equal(waiting.length, 3);
  const result = await h.popupMessage({ type: 'approveWaiting', windowId: 1, ids: [waiting[0], 103, 30] });
  assert.equal(result.ok, true);
  assert.equal(result.closed, 1, 'a tab that does not wait, and one in another window, are not closed');
  assert.equal(h.tabs.some((tab) => tab.id === waiting[0]), false);
  assert.equal(h.tabs.filter((tab) => tab.windowId === 2).length, 5);
  assert.deepEqual(historyUrls(h), [`https://example${waiting[0]}.test/`]);
  assert.equal(h.badges.get(1), '2', 'the window is nearer its target, so one fewer waits');
});

test('Close all closes every waiting tab in the window, down to the target', async () => {
  const h = makeHarness({ tabs: sites(1, 7), settings: asking });
  await automaticSweep(h);
  const result = await h.popupMessage({ type: 'approveWaiting', windowId: 1, ids: await waitingIds(h) });
  assert.equal(result.closed, 4);
  assert.equal(h.tabs.length, 3);
  assert.equal(h.badges.get(1), '');
});

test('a check from a page that moved to another window closes nothing', async () => {
  const h = makeHarness({ tabs: [...sites(1, 6), makeTab(50, { url: 'moz-extension://ttt/popup.html', windowId: 2 })], settings: asking });
  h.windows.push({ id: 2, focused: false, incognito: false });
  await automaticSweep(h);
  const result = await h.tabMessage({ type: 'approveWaiting', windowId: 1, ids: [1, 2, 3] }, { incognito: false, windowId: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'window');
  assert.equal(h.tabs.filter((tab) => tab.windowId === 1).length, 6);
  const declined = await h.tabMessage({ type: 'declineWaiting', windowId: 1, ids: [1] }, { incognito: false, windowId: 2 });
  assert.equal(declined.reason, 'window');
  assert.equal(h.tabValues.get(1)?.['ttt.declinedAt'], undefined);
});

test('a tab that no longer qualifies when the check arrives is not closed', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: asking });
  await automaticSweep(h);
  const waiting = await waitingIds(h);
  h.tabs.find((tab) => tab.id === waiting[0]).active = true; // selected after the list was drawn
  const result = await h.popupMessage({ type: 'approveWaiting', windowId: 1, ids: waiting });
  assert.equal(h.tabs.some((tab) => tab.id === waiting[0]), true);
  assert.equal(result.closed, waiting.length - 1);
});

test('an x leaves the tab open until it is visited and unused again; the next tab takes its place meanwhile', async () => {
  let offset = 0;
  const h = makeHarness({ tabs: sites(1, 5), settings: asking, now: () => Date.now() + offset });
  await automaticSweep(h);
  assert.deepEqual(await waitingIds(h), [1, 2], 'the two longest-idle tabs');
  const answer = await h.popupMessage({ type: 'declineWaiting', windowId: 1, ids: [1] });
  assert.equal(answer.ok, true);
  assert.equal(answer.declined, 1);
  assert.deepEqual(await waitingIds(h), [2, 3], 'tab 1 is left alone and the next tab waits instead');
  assert.equal(h.badges.get(1), '2');
  h.storageLocal.data.askBeforeClosing = false;
  assert.deepEqual(Array.from((await h.popupMessage({ type: 'previewSweep', windowId: 1 })).ids), [2, 3], 'left alone with asking off too');
  h.storageLocal.data.askBeforeClosing = true;
  h.storageLocal.data.tabThreshold = 0; // every idle tab may wait
  assert.deepEqual(await waitingIds(h), [2, 3, 4, 5]);
  offset = 5 * 60 * 60_000;
  h.tabs.find((tab) => tab.id === 1).lastAccessed = Date.now() + offset + 5; // visited
  offset += 5 * 60 * 60_000; // and unused for hours again
  assert.deepEqual(await waitingIds(h), [2, 3, 4, 5, 1], 'back in line, last because it was used most recently');
});

test('the badge follows the Ask switch and the numbers at once, not a minute later', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: asking });
  await automaticSweep(h);
  assert.equal(h.badges.get(1), '3');
  h.storageLocal.data.askBeforeClosing = false;
  await h.settingsChanged({ askBeforeClosing: { oldValue: true, newValue: false } });
  assert.equal(h.badges.get(1), '');
  h.storageLocal.data.askBeforeClosing = true;
  h.storageLocal.data.tabThreshold = 5;
  await h.settingsChanged({ askBeforeClosing: { oldValue: false, newValue: true } });
  assert.equal(h.badges.get(1), '1');
});

test('Run now still asks for its own confirmation with Ask before closing on', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: asking });
  const run = await h.message({ type: 'runSweepNow' });
  assert.equal(run.needsConfirmation, true);
  assert.equal(run.count, 3);
});

test('after an x with no other tab to take its place, the badge clears at once', async () => {
  const tabs = [makeTab(1, { age: 5 * 60 * 60_000 }), ...[2, 3, 4].map((id) => makeTab(id, { age: 10_000 }))];
  const h = makeHarness({ tabs, settings: asking });
  await automaticSweep(h);
  assert.equal(h.badges.get(1), '1');
  await h.popupMessage({ type: 'declineWaiting', windowId: 1, ids: [1] });
  assert.equal(h.badges.get(1), '');
});

// Codex review (12-09) of the ask-before-closing build.

test('Ask switched on while a sweep is already closing a page stops that close, and its history record is marked skipped', async () => {
  const h = makeHarness({ tabs: sites(1, 1), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  h.storageLocal.setOnSet((values) => { if (values['ttt.cleanupHistory']) h.storageLocal.data.askBeforeClosing = true; }); // lands while the history record is saved
  await h.alarm();
  assert.equal(h.tabs.length, 1, 'not closed without an OK');
  assert.deepEqual((h.storageLocal.data['ttt.cleanupHistory'] || []).map((entry) => entry.status), ['skipped']);
});

test('a waiting tab that moved to another page after the list was drawn is not closed by the old check', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: asking });
  await automaticSweep(h);
  const rows = (await h.popupMessage({ type: 'previewSweep', windowId: 1 })).waiting;
  assert.ok(rows.every((row) => typeof row.url === 'string'));
  const shown = rows[0];
  h.tabs.find((tab) => tab.id === shown.id).url = 'https://somewhere-else.test/';
  const urls = Object.fromEntries(rows.map((row) => [row.id, row.url]));
  const result = await h.popupMessage({ type: 'approveWaiting', windowId: 1, ids: rows.map((row) => row.id), urls });
  assert.equal(h.tabs.some((tab) => tab.id === shown.id), true, 'the page that replaced the one shown stays');
  assert.equal(result.closed, rows.length - 1);
});

test('a tab used between the last two reads is not closed, with or without a history record', async () => {
  for (const url of ['https://typed.test/', 'about:newtab']) {
    const h = makeHarness({ tabs: [makeTab(1, { url })], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
    const run = await h.message({ type: 'runSweepNow' });
    h.onQuery((n, live) => { if (n === 3) live[0].lastAccessed = Date.now(); }); // selected, then left again
    const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
    assert.equal(result.closed, 0, url);
    assert.equal(h.tabs.length, 1, url);
  }
});

test('one window\'s badge failing does not stop the others updating', async () => {
  const h = makeHarness({ tabs: [...sites(1, 6), ...sites(30, 6, { windowId: 2 })], settings: asking });
  h.windows.push({ id: 2, focused: false, incognito: false }, { id: 3, focused: false, incognito: false });
  h.failBadgeFor(2);
  await automaticSweep(h);
  assert.equal(h.badges.get(1), '3');
  assert.equal(h.badges.has(2), false);
  assert.equal(h.badges.get(3), '', 'the window after the failing one is still updated');
});

test('Run now with Ask before closing on updates the badge at once', async () => {
  const h = makeHarness({ tabs: sites(1, 6), settings: asking });
  await automaticSweep(h);
  assert.equal(h.badges.get(1), '3');
  const run = await h.message({ type: 'runSweepNow' });
  await h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  assert.equal(h.badges.get(1), '');
});

/* Codex whole-extension review (12-09): fixes the owner chose to make before the upload. */

test('about:blank is never treated as a blank new tab, whether or not an opener is known', async () => {
  const h = makeHarness({ tabs: [makeTab(1, { url: 'about:blank' }), makeTab(2, { url: 'about:blank', openerTabId: 9 })], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 2]);
});

test('a close is refused when the history record cannot be kept (a full history dated ahead of the clock)', async () => {
  const future = Date.now() + 24 * 60 * 60_000;
  const rows = Array.from({ length: 2000 }, (_, i) => ({ id: `old-${i}`, batchId: 'b', url: `https://old${i}.test/`, title: 'old', closedAt: future + i, status: 'closed', incognito: false }));
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 }, localSeed: { 'ttt.cleanupHistory': rows } });
  await automaticSweep(h);
  assert.equal(h.tabs.length, 1, 'the tab stays open: no record, no close');
});

test('a protection that cannot be read protects the tab', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 }, tabValueSeed: { 1: { 'ttt.keep': true } } });
  h.failTabValueReads(1);
  await automaticSweep(h);
  assert.equal(h.tabs.length, 1);
});

test('a protection saved while the last reads are running still stops the close', async () => {
  const cases = {
    'Enabled switched off': (h) => { h.storageLocal.data.enabled = false; },
    'Ask before closing switched on': (h) => { h.storageLocal.data.askBeforeClosing = true; },
    'site added to the whitelist': (h) => { h.storageLocal.data.whitelist = ['example1.test']; },
    'Keep pressed': (h) => { h.tabValues.set(1, { 'ttt.keep': true }); }
  };
  for (const [name, change] of Object.entries(cases)) {
    const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
    await h.settle();
    h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
    h.onQuery((n) => { if (n === 3) change(h); }); // while the final evaluation of the first close is reading
    await h.alarm();
    assert.equal(h.tabs.length, 1, name);
  }
});

test('Run now closes only the pages it listed: a tab that moved on to another address since stays', async () => {
  const h = makeHarness({ tabs: sites(1, 3), settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Object.keys(run.urls).map(Number).sort(), [1, 2, 3]);
  h.tabs.find((tab) => tab.id === 2).url = 'https://moved-on.test/';
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids, urls: run.urls });
  assert.equal(result.closed, 2);
  assert.equal(h.tabs.some((tab) => tab.id === 2), true);
});

test('the idle pane beside the selected one in a Firefox split view stays', async () => {
  const tabs = [makeTab(1, { active: true, splitViewId: 7 }), makeTab(2, { splitViewId: 7 }), makeTab(3), makeTab(4, { splitViewId: 9 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(run.ids).sort(), [3, 4], 'only the other split (not displayed) and the loose tab qualify');
});

test('whitelist entries that worked in 2.0.1 survive a Save: IPv6 literals and a trailing dot', async () => {
  const ctx = utilsContext();
  assert.deepEqual(Array.from(vm.runInContext("parseWhitelist('[::1]\\nIntranet.Test.\\n[::1]:8080')", ctx)), ['[::1]', 'intranet.test']);
  assert.equal(vm.runInContext("hostnameOf('http://intranet.test./page')", ctx), 'intranet.test');
  assert.equal(vm.runInContext("hostMatchesWhitelist(hostnameOf('http://[::1]:8080/'), ['[::1]'])", ctx), true);
  const h = makeHarness({ tabs: [makeTab(1, { url: 'http://intranet.test./page' })], settings: { tabThreshold: 0, maxAgeMinutes: 1, whitelist: ['intranet.test'] } });
  assert.equal((await h.message({ type: 'runSweepNow' })).closed, 0);
});

test('a tab whose protections cannot be read is skipped when choosing, so the next tab fills its place', async () => {
  const h = makeHarness({ tabs: sites(1, 2), settings: { tabThreshold: 1, maxAgeMinutes: 1 } }); // tab 1 has been idle longest
  h.failTabValueReads(1);
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1], 'tab 1 stays (unreadable), tab 2 closes');
});

/* Codex re-review of the whole-review fixes (12-09). */

test('whitelist entries saved with a trailing dot by 2.0.1 still protect the tab, before the settings are ever opened', async () => {
  const h = makeHarness({ tabs: [makeTab(1, { url: 'https://intranet.test./page' })], settings: { tabThreshold: 0, maxAgeMinutes: 1, whitelist: ['intranet.test.'] } });
  assert.equal((await h.message({ type: 'runSweepNow' })).closed, 0);
});

test('a tab selected while the last settings and Keep reads run is not closed', async () => {
  const h = makeHarness({ tabs: [makeTab(1)], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  let reads = 0;
  h.onTabValueRead((id, key) => {
    // after the record is written: the final evaluation reads Keep once, then the last look reads it again
    if (key === 'ttt.keep' && (h.storageLocal.data['ttt.cleanupHistory'] || []).length && ++reads === 2) h.tabs[0].active = true;
  });
  await h.alarm();
  assert.equal(h.tabs.length, 1);
});

test('a tab that becomes the sibling of a selected tab in Split View just before the close stays', async () => {
  const tabs = [makeTab(1, { pinned: true, splitViewId: 7 }), makeTab(2, { splitViewId: 7 })];
  const h = makeHarness({ tabs, settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(run.ids), [2]);
  h.onQuery((n, live) => { if (n === 3) live[0].active = true; }); // the split is selected after the last full read
  const result = await h.message({ type: 'confirmAndRunSweep', ids: run.ids, urls: run.urls });
  assert.equal(result.closed, 0);
  assert.equal(h.tabs.some((tab) => tab.id === 2), true);
});

/* Close unused tabs under the target (Ben, 12-13). */

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const under = { tabThreshold: 20, maxAgeMinutes: 15, closeUnderTarget: true };
// A run log saying Firefox has been running without a break for the last two days, plus any stretches it was not.
const running = (away = [], seen = Date.now()) => ({ 'ttt.runLog': { since: Date.now() - 48 * HOUR_MS, seen, away } });
const usedTab = (id, extra = {}) => makeTab(id, { age: 2 * HOUR_MS, ...extra });
// What the add-on stores for tabs it has seen clicked, plus any other per-tab values.
const clicked = (tabIds, extra = {}) => Object.fromEntries(tabIds.map((id) => [id, { 'ttt.visited': true, ...extra[id] }]));

test('closing unused tabs under the target is off to start', async () => {
  assert.equal(vm.runInContext('DEFAULTS.closeUnderTarget', utilsContext()), false);
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2)], settings: { tabThreshold: 20, maxAgeMinutes: 15 }, localSeed: running(), tabValueSeed: clicked([1, 2]) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 2]);
});

test('with the switch on, a used tab left for the Idle limit closes even in a window under the target', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2, { age: 5 * MIN_MS }), usedTab(3, { active: true })], settings: under, localSeed: running(), tabValueSeed: clicked([1, 2, 3]) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [2, 3]);
  assert.deepEqual(historyUrls(h), ['https://example1.test/']);
});

test('a tab with 10 minutes or more spent on it stays while its window is under the target', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2)], settings: under, localSeed: running(), tabValueSeed: clicked([1, 2], { 1: { 'ttt.activeMs': 10 * MIN_MS }, 2: { 'ttt.activeMs': 9 * MIN_MS } }) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1]);
});

test('less than 10 minutes on a tab still earns it the usual longer Idle limit', async () => {
  const usage = { 'ttt.activeMs': 9 * MIN_MS, 'ttt.recentUsage': { ms: 9 * MIN_MS, at: Date.now() } };
  const h = makeHarness({ tabs: [usedTab(1, { age: 20 * MIN_MS }), usedTab(2, { age: 20 * MIN_MS })], settings: under, localSeed: running(), tabValueSeed: clicked([1, 2], { 1: usage }) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1]);
});

test('a background tab that was never clicked stays while its window is under the target', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2)], settings: under, localSeed: running(), tabValueSeed: clicked([1, 2], { 1: { 'ttt.visited': false } }) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1]);
});

test('over the target, a heavily used tab can still close as the oldest one', async () => {
  const h = makeHarness({ tabs: [usedTab(1, { age: 10 * HOUR_MS }), usedTab(2, { active: true })], settings: { ...under, tabThreshold: 1 }, localSeed: running(), tabValueSeed: { 1: { 'ttt.activeMs': 30 * MIN_MS } } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [2]);
});

test('an unused tab that closes counts toward the target, so no heavily used tab closes in its place', async () => {
  const h = makeHarness({ tabs: [usedTab(1, { age: 10 * HOUR_MS }), usedTab(2), usedTab(3, { active: true })], settings: { ...under, tabThreshold: 2 }, localSeed: running(), tabValueSeed: clicked([1, 2], { 1: { 'ttt.activeMs': 30 * MIN_MS } }) });
  // Run now lists what would close: only the unused tab, not the heavy one as well.
  assert.deepEqual(Array.from((await h.message({ type: 'runSweepNow' })).ids), [2]);
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 3]);
});

test('time Firefox was not running does not count toward unused', async () => {
  const now = Date.now();
  for (const [ranMinutes, left] of [[6, [1]], [31, []]]) {
    const away = [[now - 10 * HOUR_MS + (ranMinutes - 1) * MIN_MS, now - MIN_MS]];
    const h = makeHarness({ tabs: [usedTab(1, { age: 10 * HOUR_MS })], settings: under, localSeed: running(away), tabValueSeed: clicked([1]) });
    await automaticSweep(h);
    assert.deepEqual(ids(h), left, `${ranMinutes} minutes of running`);
  }
});

test('right after a restart, before the first sweep, Run now does not count the closed hours', async () => {
  const h = makeHarness({ tabs: [usedTab(1, { age: 8 * HOUR_MS })], settings: under, localSeed: running([], Date.now() - 8 * HOUR_MS + MIN_MS), tabValueSeed: clicked([1]) });
  assert.equal((await h.message({ type: 'runSweepNow' })).closed, 0);
  assert.equal(h.tabs.length, 1);
});

test('time from before the add-on was watching does not count: 15 minutes of running come first', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: 2 * HOUR_MS })], settings: under, tabValueSeed: clicked([1]) });
  await h.settle();
  for (let minute = 0; minute < 15; minute++) {
    await h.alarm();
    assert.equal(h.tabs.length, 1, `minute ${minute}`);
    clock.advance(MIN_MS);
  }
  await h.alarm();
  assert.equal(h.tabs.length, 0);
});

test('a night asleep or with Firefox closed adds nothing: the tab needs the rest of its 15 running minutes', async () => {
  for (const restart of [false, true]) {
    const clock = controlledClock();
    const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: MIN_MS })], settings: under, tabValueSeed: clicked([1]) });
    await h.settle();
    // Watched for 8 minutes: the tab has had 9 minutes of running since it was last used.
    for (let minute = 0; minute <= 8; minute++) {
      if (minute) clock.advance(MIN_MS);
      await h.alarm();
    }
    clock.advance(8 * HOUR_MS);
    if (restart) { h.freshEventPage({ browserRestart: true }); await h.settle(); }
    await h.alarm();
    assert.equal(h.storageLocal.data['ttt.runLog'].away.length, 1);
    for (let minute = 1; minute <= 6; minute++) {
      clock.advance(MIN_MS);
      await h.alarm();
      assert.equal(h.tabs.length, 1, `restart=${restart}, minute ${minute} after waking`);
    }
    clock.advance(MIN_MS);
    await h.alarm();
    assert.equal(h.tabs.length, 0, `restart=${restart}`);
  }
});

test('the run log follows a clock set back, and forgets its oldest stretches past 200', async () => {
  const clock = controlledClock();
  const year = 365 * 24 * HOUR_MS;
  const ahead = { since: clock.now() + year, seen: clock.now() + year, away: [[clock.now() + year / 2, clock.now() + year / 2 + HOUR_MS]] };
  const back = makeHarness({ now: clock.now, settings: under, localSeed: { 'ttt.runLog': ahead } });
  await back.alarm();
  assert.equal(back.storageLocal.data['ttt.runLog'].since, clock.now());
  assert.equal(back.storageLocal.data['ttt.runLog'].away.length, 0);

  const start = clock.now() - 300 * HOUR_MS;
  const away = Array.from({ length: 200 }, (_, i) => [start + i * HOUR_MS, start + i * HOUR_MS + 30 * MIN_MS]);
  const full = makeHarness({ now: clock.now, settings: under, localSeed: { 'ttt.runLog': { since: start - HOUR_MS, seen: clock.now() - HOUR_MS, away } } });
  await full.alarm();
  assert.equal(full.storageLocal.data['ttt.runLog'].away.length, 200);
  assert.equal(full.storageLocal.data['ttt.runLog'].since, away[0][1]);
});

test('a tab whose time spent or clicked state cannot be read is not closed under the target', async () => {
  for (const unreadable of ['ttt.activeMs', 'ttt.visited']) {
    const h = makeHarness({ tabs: [usedTab(1), usedTab(2)], settings: under, localSeed: running(), tabValueSeed: clicked([1, 2]) });
    h.onTabValueRead((id, key) => { if (id === 1 && key === unreadable) throw new Error('unreadable'); });
    await automaticSweep(h);
    assert.deepEqual(ids(h), [1], unreadable);
  }
});

test('with Ask before closing on, unused tabs under the target wait for the OK', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2, { active: true })], settings: { ...under, askBeforeClosing: true }, localSeed: running(), tabValueSeed: clicked([1]) });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1, 2]);
  assert.equal(h.badges.get(1), '1');
  const preview = await h.popupMessage({ type: 'previewSweep', windowId: 1 });
  assert.deepEqual(Array.from(preview.waiting, (row) => row.id), [1]);
  assert.equal(preview.underTarget, true);
});

test('Run now lists and closes unused tabs under the target, also with automatic cleanup off', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2, { active: true })], settings: { ...under, enabled: false }, localSeed: running(), tabValueSeed: clicked([1]) });
  const run = await h.message({ type: 'runSweepNow' });
  assert.deepEqual(Array.from(run.ids), [1]);
  assert.equal((await h.message({ type: 'confirmAndRunSweep', ids: run.ids, urls: run.urls })).closed, 1);
  assert.deepEqual(ids(h), [2]);
});

/* Codex review of the under-target change (12-13). */

test('a tab the add-on has never seen clicked stays under the target: 2.0.1 stored only the open time', async () => {
  const h = makeHarness({ tabs: [usedTab(1), usedTab(2), usedTab(3)], settings: under, localSeed: running(),
    tabValueSeed: { 1: { 'ttt.createdAt': Date.now() - 3 * HOUR_MS }, 2: { 'ttt.activeMs': MIN_MS }, 3: { 'ttt.visited': true } } });
  await automaticSweep(h);
  assert.deepEqual(ids(h), [1], 'tab 2 has time on it and tab 3 was clicked; tab 1 has neither');
});

test('a short sleep or shutdown adds nothing to the running time either', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: MIN_MS })], settings: under, tabValueSeed: clicked([1]) });
  await h.settle();
  for (let minute = 0; minute <= 10; minute++) {
    if (minute) clock.advance(MIN_MS);
    await h.alarm();
  }
  clock.advance(4 * MIN_MS);
  await h.alarm();
  for (let minute = 1; minute <= 4; minute++) {
    clock.advance(MIN_MS);
    await h.alarm();
    assert.equal(h.tabs.length, 1, `minute ${minute} after the short sleep`);
  }
  clock.advance(MIN_MS);
  await h.alarm();
  assert.equal(h.tabs.length, 0);
});

test('switching the under-target rule off while the last checks run keeps the tab open', async () => {
  const h = makeHarness({ tabs: [usedTab(1)], settings: under, localSeed: running(), tabValueSeed: clicked([1]) });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  h.onTabValueRead((id, key) => {
    if (key === 'ttt.keep' && (h.storageLocal.data['ttt.cleanupHistory'] || []).length) h.storageLocal.data.closeUnderTarget = false;
  });
  await h.alarm();
  assert.equal(h.tabs.length, 1);
});

test('the visit in progress is saved on the tab every minute, so a restart keeps it, up to 30 minutes a visit', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
  await h.settle();
  await h.alarm();
  await selectTab(h, clock, 1);
  for (let minute = 1; minute <= 12; minute++) { clock.advance(MIN_MS); await h.alarm(); }
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 12 * MIN_MS);
  h.freshEventPage({ browserRestart: true });
  await h.settle();
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], 12 * MIN_MS);

  const long = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
  await long.settle();
  await long.alarm();
  await selectTab(long, clock, 1);
  for (let minute = 1; minute <= 45; minute++) { clock.advance(MIN_MS); await long.alarm(); }
  assert.equal((await long.message({ type: 'getTabsState' })).totalActiveMs[1], 30 * MIN_MS);
  await selectTab(long, clock, 2);
  assert.equal(long.tabValues.get(1)['ttt.activeMs'], 30 * MIN_MS);
});

test('a night asleep with a tab left selected is not time spent on it, whichever runs first on waking', async () => {
  for (const alarmFirst of [true, false]) {
    const clock = controlledClock();
    const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
    await h.settle();
    await h.alarm();
    await selectTab(h, clock, 1);
    clock.advance(MIN_MS);
    await h.alarm();
    clock.advance(8 * HOUR_MS);
    if (alarmFirst) await h.alarm();
    await selectTab(h, clock, 2);
    assert.equal(h.tabValues.get(1)['ttt.activeMs'], MIN_MS, `alarm first: ${alarmFirst}`);
  }
});

/* Codex re-check of the under-target fixes (12-13). */

test('the startup event marks the closed stretch, however short, and only time after launch counts', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
  await h.settle();
  await h.alarm();
  const seen = clock.now();
  clock.advance(55_000);
  h.freshEventPage({ browserRestart: true });
  await h.browser.runtime.onStartup.emit();
  assert.deepEqual(JSON.parse(JSON.stringify(h.storageLocal.data['ttt.runLog'].away)), [[seen, clock.now()]]);

  clock.advance(8 * HOUR_MS);
  h.freshEventPage({ browserRestart: true });
  await h.browser.runtime.onStartup.emit();
  await selectTab(h, clock, 1);
  clock.advance(45_000);
  await selectTab(h, clock, 2);
  assert.equal(h.tabValues.get(1)['ttt.activeMs'], 45_000);
});

test('a failed save of the visit in progress neither loses the time nor counts it twice', async () => {
  for (const failing of ['tab value', 'visit position']) {
    const clock = controlledClock();
    const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
    await h.settle();
    await h.alarm();
    await selectTab(h, clock, 1);
    await runFor(h, clock, 2);
    if (failing === 'visit position') h.storageSession.failNextSet();
    else {
      const write = h.browser.sessions.setTabValue;
      let failures = 1;
      h.browser.sessions.setTabValue = async (id, key, value) => {
        if (key === 'ttt.activeMs' && failures-- > 0) throw new Error('write failed');
        return write(id, key, value);
      };
    }
    await runFor(h, clock, 3);
    await selectTab(h, clock, 2);
    assert.equal(h.tabValues.get(1)['ttt.activeMs'], 5 * MIN_MS, failing);
  }
});

test('a cleanup that holds the queue does not make running minutes look like downtime', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1, { age: 2 * HOUR_MS }), timedTab(clock, 2, { active: true })], settings: { tabThreshold: 0, maxAgeMinutes: 1 } });
  await h.settle();
  await h.alarm();
  const run = await h.message({ type: 'runSweepNow' });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  h.storageLocal.setOnSet(async (values) => {
    if (values['ttt.cleanupHistory']) { h.storageLocal.setOnSet(null); await held; }
  });
  const closing = h.message({ type: 'confirmAndRunSweep', ids: run.ids });
  const alarms = [];
  for (let minute = 0; minute < 3; minute++) {
    clock.advance(MIN_MS);
    alarms.push(h.alarm());
    await h.settle();
  }
  release();
  await closing;
  await Promise.all(alarms);
  assert.equal(h.storageLocal.data['ttt.runLog'].away.length, 0);
});

test('the popup does not count a sleep in the visit in progress', async () => {
  const clock = controlledClock();
  const h = makeHarness({ now: clock.now, tabs: [timedTab(clock, 1), timedTab(clock, 2, { active: true })] });
  await h.settle();
  await h.alarm();
  await selectTab(h, clock, 1);
  await runFor(h, clock, 1);
  clock.advance(8 * HOUR_MS);
  assert.equal((await h.message({ type: 'getTabsState' })).totalActiveMs[1], MIN_MS);
});

test('with no target the under-target switch changes nothing, not even which tabs go first', async () => {
  const tabs = [...[1, 2, 3, 4, 5].map((id) => usedTab(id, { age: HOUR_MS })), usedTab(6, { age: 3 * HOUR_MS })];
  const h = makeHarness({ tabs, settings: { ...under, tabThreshold: 0 }, localSeed: running(), tabValueSeed: clicked([1, 2, 3, 4, 5]) });
  await h.settle();
  h.storageSession.data['ttt.startupPauseUntil'] = Date.now() - 1;
  assert.ok((await h.popupMessage({ type: 'previewSweep', windowId: 1 })).ids.includes(6), 'the longest-unused tab is among the next five');
});

test('a clock set back into a logged sleep does not count the coming running time as sleep', async () => {
  const clock = controlledClock();
  const away = [[clock.now() - HOUR_MS, clock.now() + HOUR_MS]];
  const h = makeHarness({ now: clock.now, settings: under, localSeed: { 'ttt.runLog': { since: clock.now() - 10 * HOUR_MS, seen: clock.now(), away } } });
  await h.alarm();
  assert.deepEqual(JSON.parse(JSON.stringify(h.storageLocal.data['ttt.runLog'].away)), [[clock.now() - HOUR_MS, clock.now()]]);
});
