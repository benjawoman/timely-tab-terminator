const elements = {};
let entries = [];
let busy = false;
const privateContext = Boolean(browser.extension && browser.extension.inIncognitoContext);
let refreshTimer;

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (busy) { scheduleRefresh(); return; }
    loadHistory();
  }, 150);
}

function cacheElements() {
  for (const id of ["reopenLatest", "clearHistory", "searchHistory", "notice", "historyList", "clearConfirm", "confirmClear", "cancelClear"]) {
    elements[id] = document.getElementById(id);
  }
}

function showNotice(message, isError = false) {
  elements.notice.textContent = message;
  elements.notice.classList.toggle("error", isError);
  elements.notice.hidden = !message;
}

// Clear erases only this browsing mode's records (Ben, 11-25: "Clear only this mode"). A private window's page also
// lists normal records; those stay. The background says how many records Clear would erase, including ones that
// aren't listed (a skipped close still holds its title and address).
let clearable = null;
function clearableCount() {
  if (typeof clearable === "number") return clearable;
  return privateContext ? entries.filter((entry) => entry.incognito).length : entries.length;
}

function setBusy(value) {
  busy = value;
  elements.reopenLatest.disabled = value || !latestBatch().length;
  elements.clearHistory.disabled = value || clearableCount() === 0;
  elements.searchHistory.disabled = value;
  elements.confirmClear.disabled = value;
  elements.cancelClear.disabled = value;
  for (const button of elements.historyList.querySelectorAll("button")) button.disabled = value;
}

function latestBatch() {
  const newest = entries.find((entry) => entry.batchId);
  return newest ? entries.filter((entry) => entry.batchId === newest.batchId) : [];
}

function domainOf(url) {
  try { return new URL(url).hostname || new URL(url).protocol.replace(":", ""); }
  catch (_) { return ""; }
}

function formatClosedAt(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function matchesSearch(entry, query) {
  if (!query) return true;
  return `${entry.title || ""}\n${entry.url || ""}`.toLocaleLowerCase().includes(query);
}

function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function render() {
  const list = elements.historyList;
  list.replaceChildren();
  const query = elements.searchHistory.value.trim().toLocaleLowerCase();
  const visible = entries.filter((entry) => matchesSearch(entry, query));

  if (!entries.length) {
    list.appendChild(makeElement("p", "state-message", "No cleanup history yet."));
  } else if (!visible.length) {
    list.appendChild(makeElement("p", "state-message", "No history matches that search."));
  } else {
    for (const entry of visible) list.appendChild(renderEntry(entry));
  }
  setBusy(busy);
}

function renderEntry(entry) {
  const row = makeElement("article", "history-entry");
  const main = makeElement("div", "entry-main");
  const title = makeElement("span", "entry-title", entry.title || entry.url || "Untitled tab");
  title.title = entry.title || "";
  const domain = makeElement("div", "entry-domain", domainOf(entry.url));
  const url = makeElement("span", "entry-url", entry.url || "URL unavailable");
  url.title = entry.url || "";
  // In a private window both modes are listed; Clear only removes the private ones, so they are marked.
  const meta = makeElement("div", "entry-meta", `${privateContext && entry.incognito ? "Private · " : ""}${formatClosedAt(entry.closedAt)}`);
  main.append(title, domain, url, meta);

  const actions = makeElement("div", "entry-actions");
  if (entry.status === "pending") actions.appendChild(makeElement("span", "entry-status", "Closure may have been interrupted"));
  const reopen = makeElement("button", "button entry-reopen", "Reopen");
  reopen.type = "button";
  reopen.setAttribute("aria-label", `Reopen ${entry.title || entry.url || "tab"}`);
  reopen.addEventListener("click", () => reopenEntries([entry.id]));
  actions.appendChild(reopen);
  row.append(main, actions);
  return row;
}

async function loadHistory() {
  setBusy(true);
  showNotice("");
  elements.historyList.replaceChildren(makeElement("p", "state-message", "Loading history…"));
  try {
    const result = await browser.runtime.sendMessage({ type: "getCleanupHistory", incognito: privateContext });
    if (!result || !Array.isArray(result.entries)) throw new Error("The background script returned an invalid history response.");
    entries = result.entries.slice().sort((a, b) => Number(b.closedAt || 0) - Number(a.closedAt || 0));
    clearable = typeof result.clearable === "number" ? result.clearable : null;
    render();
    return true;
  } catch (error) {
    entries = [];
    clearable = null;
    render();
    showNotice(`Could not load cleanup history: ${error.message || error}`, true);
    return false;
  } finally {
    setBusy(false);
  }
}

async function reopenEntries(ids) {
  if (busy || !ids.length) return;
  setBusy(true);
  showNotice("");
  try {
    const result = await browser.runtime.sendMessage({ type: "restoreCleanupHistory", ids, incognito: privateContext });
    if (!result || typeof result.restored !== "number" || typeof result.failed !== "number") {
      throw new Error("The background script returned an invalid restore response.");
    }
    const historyLoaded = await loadHistory();
    if (!historyLoaded) {
      showNotice(`Reopened ${result.restored}; ${result.failed} could not be reopened. History could not be refreshed.`, true);
      return;
    }
    if (result.restored === 0 && result.failed === 0) showNotice("Those records are no longer available. History has been refreshed.", true);
    else if (result.failed) showNotice(`Reopened ${result.restored}; ${result.failed} could not be reopened.`, result.restored === 0);
    else showNotice(`Reopened ${result.restored} tab${result.restored === 1 ? "" : "s"}.`);
  } catch (error) {
    showNotice(`Could not reopen tabs: ${error.message || error}`, true);
  } finally {
    setBusy(false);
  }
}

function showClearConfirmation(show) {
  elements.clearConfirm.hidden = !show;
  if (show) elements.confirmClear.focus();
  else elements.clearHistory.focus();
}

async function clearHistory() {
  if (busy) return;
  setBusy(true);
  showNotice("");
  try {
    const result = await browser.runtime.sendMessage({ type: "clearCleanupHistory", incognito: privateContext });
    if (!result || result.ok !== true) throw new Error("The background script did not clear the history.");
    elements.searchHistory.value = "";
    showClearConfirmation(false);
    if (privateContext) {
      // History from normal windows stays: show what is left.
      const reloaded = await loadHistory();
      showNotice(reloaded ? "Private cleanup history cleared." : "Private cleanup history cleared; the list could not be refreshed.", !reloaded);
    } else {
      entries = [];
      clearable = 0;
      render();
      showNotice("Cleanup history cleared.");
    }
  } catch (error) {
    showNotice(`Could not clear cleanup history: ${error.message || error}`, true);
  } finally {
    setBusy(false);
  }
}

async function applyTheme() {
  try {
    const stored = await browser.storage.local.get({ theme: "light" });
    document.body.classList.toggle("dark", stored.theme === "dark");
  } catch (error) {
    console.warn("Timely Tab Terminator: could not read theme", error);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  cacheElements();
  if (privateContext) {
    document.getElementById("clearConfirmTitle").textContent = "Clear private cleanup history? History from normal windows stays.";
  }
  elements.searchHistory.addEventListener("input", render);
  elements.reopenLatest.addEventListener("click", () => reopenEntries(latestBatch().map((entry) => entry.id)));
  elements.clearHistory.addEventListener("click", () => showClearConfirmation(true));
  elements.confirmClear.addEventListener("click", clearHistory);
  elements.cancelClear.addEventListener("click", () => showClearConfirmation(false));
  applyTheme();
  loadHistory();
  browser.storage.onChanged.addListener((changes) => {
    if (changes["ttt.cleanupHistory"]) scheduleRefresh();
  });
  window.addEventListener("focus", scheduleRefresh);
});
