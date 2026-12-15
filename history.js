/* Durable cleanup history. Call mutations through the background operation queue. */
const HISTORY_KEY = "ttt.cleanupHistory";
const HISTORY_MAX = 2000;
const HISTORY_AGE = 30 * 24 * 60 * 60 * 1000;

// Firefox may omit cookieStoreId in recently closed default-scope tabs.
function sessionTabMatches(saved, recent) {
  if (!recent || recent.url !== saved.url || !!recent.incognito !== !!saved.incognito) return false;
  if (recent.cookieStoreId) return !saved.cookieStoreId || recent.cookieStoreId === saved.cookieStoreId;
  return !saved.cookieStoreId || saved.cookieStoreId === (saved.incognito ? "firefox-private" : "firefox-default");
}

async function readHistoryArea(area) {
  const data = await area.get(HISTORY_KEY);
  return Array.isArray(data[HISTORY_KEY]) ? data[HISTORY_KEY] : [];
}

async function pruneHistoryArea(area) {
  const entries = await readHistoryArea(area);
  const cutoff = Date.now() - HISTORY_AGE;
  let retained = entries.filter((e) => e.closedAt >= cutoff);
  if (retained.length > HISTORY_MAX) {
    retained = retained.slice().sort((a, b) => b.closedAt - a.closedAt).slice(0, HISTORY_MAX);
  }
  if (retained.length !== entries.length) await area.set({ [HISTORY_KEY]: retained });
  return retained;
}

async function pruneHistory() {
  await pruneHistoryArea(browser.storage.local);
  await pruneHistoryArea(browser.storage.session);
}

async function writeHistoryArea(area, entries) {
  const cutoff = Date.now() - HISTORY_AGE;
  const retained = entries.filter((e) => e.closedAt >= cutoff)
    .sort((a, b) => b.closedAt - a.closedAt).slice(0, HISTORY_MAX);
  await area.set({ [HISTORY_KEY]: retained });
}

function historyArea(isPrivate) {
  return isPrivate ? browser.storage.session : browser.storage.local;
}

async function getCleanupHistory(includePrivate = false) {
  const [normal, privateEntries] = await Promise.all([
    pruneHistoryArea(browser.storage.local), includePrivate ? pruneHistoryArea(browser.storage.session) : Promise.resolve([])
  ]);
  // `clearable`: how many records Clear would erase from the asking mode, including skipped ones that aren't listed.
  return {
    entries: [...normal, ...privateEntries].filter((e) => e.status !== "skipped" && e.closedAt >= Date.now() - HISTORY_AGE).sort((a, b) => b.closedAt - a.closedAt),
    clearable: (includePrivate ? privateEntries : normal).length
  };
}

async function prepareHistory(tab, batchId) {
  const area = historyArea(tab.incognito);
  const entries = await readHistoryArea(area);
  const entry = {
    id: crypto.randomUUID(), batchId, url: tab.url, title: tab.title || tab.url,
    closedAt: Date.now(), cookieStoreId: tab.cookieStoreId, incognito: !!tab.incognito,
    windowId: tab.windowId, status: "pending"
  };
  await writeHistoryArea(area, [entry, ...entries]); // Must succeed before removal.
  // The write trims to the newest records, so a record that sorts last (a clock set back behind a full history)
  // could be dropped by the same write that "succeeded": read it back, and refuse the close if it is not there.
  if (!(await readHistoryArea(area)).some((e) => e.id === entry.id)) throw new Error("the history record was not kept");
  return entry;
}

async function updateHistoryEntry(entry, changes) {
  const area = historyArea(entry.incognito);
  const entries = await readHistoryArea(area);
  const found = entries.find((e) => e.id === entry.id);
  if (found) Object.assign(found, changes);
  await writeHistoryArea(area, entries);
}

async function restoreHistory(ids, includePrivate = false) {
  const wanted = new Set(ids || []);
  const { entries } = await getCleanupHistory(includePrivate);
  let restored = 0;
  let failed = 0;
  for (const entry of entries.filter((e) => wanted.has(e.id))) {
    try {
      let restoredTab = null;
      if (entry.sessionId) {
        try {
          const recent = await browser.sessions.getRecentlyClosed({ maxResults: browser.sessions.MAX_SESSION_RESULTS || 25 });
          const match = recent.find((r) => r.tab && r.tab.sessionId === entry.sessionId && sessionTabMatches(entry, r.tab));
          if (match) {
            const result = await browser.sessions.restore(entry.sessionId);
            restoredTab = result && result.tab;
          }
        } catch (_) { /* URL fallback remains available. */ }
      }
      if (!restoredTab) {
        if (entry.cookieStoreId && entry.cookieStoreId !== "firefox-default" && entry.cookieStoreId !== "firefox-private") {
          throw new Error("Cannot recreate a container tab without its browser session");
        }
        const windows = await browser.windows.getAll();
        const win = windows.find((w) => w.id === entry.windowId && !!w.incognito === entry.incognito) || windows.find((w) => !!w.incognito === entry.incognito);
        if (!win) throw new Error("No matching private or normal window available");
        const options = { url: entry.url, windowId: win.id, active: false };
        restoredTab = await browser.tabs.create(options);
      }
      if (!restoredTab || typeof restoredTab.id !== "number") throw new Error("Restored tab ID unavailable");
      await browser.sessions.setTabValue(restoredTab.id, TAB_KEYS.restoredUntil, Date.now() + 60 * 60000);
      await browser.sessions.setTabValue(restoredTab.id, TAB_KEYS.visited, true);
      // Do not remove the record if persistence fails after restoring.
      const area = historyArea(entry.incognito);
      const current = await readHistoryArea(area);
      await writeHistoryArea(area, current.filter((e) => e.id !== entry.id));
      restored++;
    } catch (e) {
      failed++;
      console.warn("Timely Tab Terminator: history restore failed", e);
    }
  }
  return { restored, failed };
}

// Erases only the history of the browsing mode it is asked from (Ben, 11-25: "Clear only this mode"): a private
// window's page clears private records, a normal window's page normal ones.
async function clearHistory(isPrivate = false) {
  await historyArea(isPrivate).remove(HISTORY_KEY);
  return { ok: true };
}
