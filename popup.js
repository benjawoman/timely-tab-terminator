/* Timely Tab Terminator — popup script.
 * Uses DEFAULTS, hostnameOf(), hostMatchesWhitelist(), formatDuration(), usageFactor(),
 * parseWhitelist(), LOTS_OF_TIME_MINUTES and GROUP_COLORS from utils.js. */

const $ = (id) => document.getElementById(id);

// DOM element cache (filled by cacheElements()).
const elements = {};
// The tabs a Run now confirmation would close, and the window they were listed in: { ids, windowId }.
let pendingSweep = null;
// Resolves true once the form shows the stored settings, or false if they could not be read. Save and the
// one-click switches wait for it: until then the form only holds the page's empty defaults, and writing
// those would overwrite the stored whitelist, protections and target.
let resolveSettingsReady;
const settingsReady = new Promise((resolve) => { resolveSettingsReady = resolve; });
// Settings fields the person typed in or flipped before the stored values arrived: the load leaves them alone.
const editedBeforeLoad = new Set();
const SETTING_FIELDS = ["enabled", "maxAge", "threshold", "dumpMaxAge", "closePinned", "closeAudible",
  "protectGroups", "closeUnderTarget", "askBeforeClosing", "hardMaxAgeEnabled", "hardMaxAge", "whitelist"];
// The fields Save writes, with their stored names and smallest values, and what each last showed or saved in this
// view. Save writes only the fields that differ from that, so a view never writes back a stale copy of something it
// was not used to change: another view may have saved it meanwhile (a whitelist added in the toolbar popup, say).
const SAVED_FIELDS = {
  maxAge: { key: "maxAgeMinutes", min: 1 },
  threshold: { key: "tabThreshold", min: 0 },
  dumpMaxAge: { key: "dumpMaxAgeMinutes", min: 0 },
  hardMaxAge: { key: "hardMaxAgeMinutes", min: 1 },
  whitelist: { key: "whitelist" }
};
const shown = {};
function fieldValue(name) {
  return name === "whitelist" ? parseWhitelist(elements.whitelist.value) : readNumber(name, DEFAULTS[SAVED_FIELDS[name].key], SAVED_FIELDS[name].min);
}
function isDirty(name) {
  return JSON.stringify(fieldValue(name)) !== JSON.stringify(shown[name]);
}
const SETTINGS_UNREADABLE = "the stored settings could not be read; close and reopen this popup";
// Switches that save the moment they are flipped. They stay unavailable until the stored settings are shown,
// so nobody flips a switch that is only showing the page's empty default (Enabled would look off while on).
const SWITCH_FIELDS = ["enabled", "closeUnderTarget", "askBeforeClosing", "closePinned", "closeAudible",
  "protectGroups", "hardMaxAgeEnabled"];
// The cleanup batch the Restore banner shows: Restore acts on exactly these records, never on a newer batch.
let displayedBatch = null;
// True while an approved cleanup is on its way to the background, so Cancel can no longer claim to stop it.
let sweepClosing = false;
// The tabs waiting for the person's OK (Ask before closing) and the window the list was drawn for; true while an
// answer is on its way to the background, so a second click can't send it twice.
let waitingRows = [];
let waitingWindowId = null;
let answering = false;
// A second click that lands just after an answer (half of a double-click) would hit the row that took the answered
// row's place, so clicks wait this long after each answer.
let answerCooldownUntil = 0;
const ANSWER_COOLDOWN_MS = 600;
// True while a Restore runs; `undoRequest` numbers banner refreshes so an older history reply can't re-arm it.
let restoring = false;
let undoRequest = 0;
// Numbers each status message, so a slow refresh never replaces a newer message.
let messageCount = 0;
// Numbers each refresh of the tab views, so one that finishes late can't put back older tabs or an outdated summary.
let viewRequest = 0;
const LOADING_SETTINGS = "Loading settings…";

// The Firefox window this popup (or settings tab) is in, as { id, incognito }. Its tab list, counts, preview and
// Run now cover this window only (Ben, 11-25: each window keeps its own counts). Read again for every action: a
// settings tab can be dragged to another window while open. If Firefox can't say, a tab of the current window tells;
// null when neither works (then nothing is listed and Run now refuses, rather than guess a window).
async function popupWindow() {
  try {
    const win = await browser.windows.getCurrent();
    if (win && typeof win.id === "number") return { id: win.id, incognito: Boolean(win.incognito) };
  } catch (_) { /* ask this window's tabs instead */ }
  try {
    const [tab] = await browser.tabs.query({ currentWindow: true });
    if (tab && typeof tab.windowId === "number") return { id: tab.windowId, incognito: Boolean(tab.incognito) };
  } catch (_) { /* unknown */ }
  return null;
}

const WINDOW_UNKNOWN = "Could not tell which window this is; nothing was closed. Try Run now again";

// That window's tabs, without those another add-on has hidden (cleanup leaves those alone and doesn't count them).
async function windowTabs(win) {
  if (!win) return [];
  return (await browser.tabs.query({ windowId: win.id })).filter((tab) => !tab.hidden);
}

function cacheElements() {
  elements.themeToggle = $("themeToggle");
  elements.enabled = $("enabled");
  elements.undoBar = $("undoBar");
  elements.undoText = $("undoText");
  elements.undoBtn = $("undoBtn");
  elements.currentTabHost = $("currentTabHost");
  elements.currentTabAge = $("currentTabAge");
  elements.addToWhitelist = $("addToWhitelist");
  elements.whitelistLabel = $("whitelistLabel");
  elements.keepToggle = $("keepToggle");
  elements.keepLabel = $("keepLabel");
  elements.maxAge = $("maxAge");
  elements.threshold = $("threshold");
  elements.dumpMaxAge = $("dumpMaxAge");
  elements.closePinned = $("closePinned");
  elements.closeAudible = $("closeAudible");
  elements.protectGroups = $("protectGroups");
  elements.closeUnderTarget = $("closeUnderTarget");
  elements.askBeforeClosing = $("askBeforeClosing");
  elements.waitingSection = $("waitingSection");
  elements.waitingCount = $("waitingCount");
  elements.waitingList = $("waitingList");
  elements.waitingCloseAll = $("waitingCloseAll");
  elements.waitingLeaveAll = $("waitingLeaveAll");
  elements.cleanupNote = $("cleanupNote");
  elements.openHistory = $("openHistory");
  elements.confirmSweep = $("confirmSweep");
  elements.confirmSweepText = $("confirmSweepText");
  elements.approveSweep = $("approveSweep");
  elements.cancelSweep = $("cancelSweep");
  elements.hardMaxAgeEnabled = $("hardMaxAgeEnabled");
  elements.hardMaxAge = $("hardMaxAge");
  elements.tabCount = $("tabCount");
  elements.previewCount = $("previewCount");
  elements.tabList = $("tabList");
  elements.groupCount = $("groupCount");
  elements.groupList = $("groupList");
  elements.whitelist = $("whitelist");
  elements.saveBtn = $("save");
  elements.sweepBtn = $("sweep");
  elements.status = $("status");
}

function applyTheme(dark) {
  document.body.classList.toggle("dark", dark);
}

// Confirmations fade after two seconds; errors stay until the next message, so a failed save can't vanish unread.
// Returns the message's number (see refreshAfter).
function flash(msg, isError = false) {
  const el = elements.status;
  el.textContent = msg;
  el.classList.toggle("error", isError);
  const count = ++messageCount;
  if (!isError) {
    setTimeout(() => {
      if (el.textContent === msg) el.textContent = "";
    }, 2000);
  }
  return count;
}

function setSwitchesAvailable(available) {
  for (const name of SWITCH_FIELDS) elements[name].disabled = !available;
}

// Shows the result of an action that already succeeded, then refreshes the tab views. A refresh error is
// reported as such, never as a failure of the action itself (which would invite a second, unwanted click),
// and only while no newer message has replaced this one.
async function refreshAfter(done, { isError = false, whitelist } = {}) {
  const shown = flash(done, isError);
  try {
    await refreshViews(whitelist);
  } catch (error) {
    if (shown === messageCount) flash(`${done}; could not refresh tabs: ${error.message}`, true);
  }
}

// Reads a whole number from an input field. Empty/invalid fields fall
// back to the default instead of silently becoming 0.
function readNumber(id, fallback, min) {
  const value = parseInt($(id).value, 10);
  if (Number.isNaN(value)) return fallback;
  return Math.max(min, value);
}

// Asks the background for tab open-times / idle times. Never throws:
// if the background is unavailable we fall back to empty maps.
async function getTabsState(win) {
  try {
    const state = await browser.runtime.sendMessage({ type: "getTabsState", windowId: win?.id });
    if (state && state.createdAt) return state;
  } catch (e) {
    console.warn("Timely Tab Terminator: could not reach background script", e);
  }
  return { createdAt: {}, idleMs: {}, discarded: {}, keep: {}, activeMs: {} };
}

async function getGroups(win) {
  if (!browser.tabGroups || !win) return [];
  try {
    return await browser.tabGroups.query({ windowId: win.id });
  } catch (e) {
    console.warn("Timely Tab Terminator: tabGroups query failed", e);
    return [];
  }
}

// Asks the background which tabs the next automatic sweep would close.
// Never throws; falls back to "nothing would close".
async function getPreview(win) {
  try {
    const preview = await browser.runtime.sendMessage({ type: "previewSweep", windowId: win?.id });
    if (preview && Array.isArray(preview.ids)) return preview;
  } catch (e) {
    console.warn("Timely Tab Terminator: could not get close preview", e);
  }
  return { ids: [], count: 0, waiting: [], unavailable: true };
}

async function getGroupProtection() {
  const result = await browser.runtime.sendMessage({ type: "getGroupProtection" });
  if (!result || !result.protection) throw new Error("Could not load group protection");
  return result.protection;
}

function renderCurrentTab(tab, state, whitelist) {
  const host = hostnameOf(tab.url);
  elements.currentTabHost.textContent = host || tab.title || tab.url || "—";
  elements.currentTabHost.title = tab.url || "";

  const created = state.createdAt[tab.id];
  const idle = state.idleMs[tab.id];
  const parts = [
    created != null
      ? `Opened ${formatDuration(Date.now() - created)} ago`
      : "Opened recently"
  ];
  if (!tab.active && typeof idle === "number") {
    parts.push(`idle ${formatDuration(idle)}`);
  }
  if (state.discarded[tab.id]) parts.push("unloaded by Firefox");
  elements.currentTabAge.textContent = parts.join(" · ");

  renderWhitelistButton(host, hostMatchesWhitelist(host, whitelist || []));
  renderKeepButton(state.keep?.[tab.id] === true);
}

function renderWhitelistButton(host, whitelisted) {
  const on = Boolean(host) && whitelisted;
  elements.addToWhitelist.disabled = !host;
  elements.addToWhitelist.classList.toggle("on", on);
  elements.whitelistLabel.textContent = whitelisted ? "Whitelisted" : "Whitelist";
  elements.addToWhitelist.title = !host
    ? "Cannot whitelist this page type"
    : whitelisted
      ? `${host} is already whitelisted`
      : `Add ${host} to the whitelist`;
}

function renderKeepButton(kept) {
  elements.keepLabel.textContent = kept ? "Kept" : "Keep";
  elements.keepToggle.classList.toggle("on", kept);
  elements.keepToggle.title = kept
    ? "Click to stop protecting this tab"
    : "Never close this tab until you close it";
}

// The line under the settings, built from the target and Idle limit the background just used, so it always says
// what the numbers do (Ben, 11-25: the settings made it hard to tell what changing the limit really does).
function cleanupSummary(preview, isPrivate) {
  if (isPrivate) return "Cleanup leaves private windows alone.";
  if (preview?.unavailable) return "Could not check what cleanup would close; reopen this popup to try again.";
  if (preview?.disabled) return "Automatic cleanup is off. Run now still works.";
  if (preview?.pausedUntil > Date.now()) {
    return `Startup pause: cleanup resumes in ${formatDuration(preview.pausedUntil - Date.now())}.`;
  }
  const { target, idleMinutes } = preview || {};
  if (typeof target !== "number" || typeof idleMinutes !== "number") return "Up to 5 closures a minute in each window.";
  // With unused tabs closing under the target, the target only still holds back links never clicked and tabs with a
  // lot of time on them. With no target every idle tab can close already, so the switch changes nothing.
  const under = Boolean(preview.underTarget) && target > 0;
  const held = `tabs with ${LOTS_OF_TIME_MINUTES}+ min on them, and links never clicked,`;
  // Ask before closing: the same rules decide which tabs qualify, but they wait for a check instead of closing.
  if (preview.ask) {
    const blankRule = `Blank new tabs close after ${BLANK_IDLE_MINUTES} min unused`;
    if (under) {
      return `${blankRule}. Other tabs unused for ${idleMinutes}+ min wait for your OK, even in a window with ${target} tabs or fewer (${held} only when it has more); no answer keeps them open.`;
    }
    return target > 0
      ? `${blankRule}. In a window above ${target} tabs (pinned tabs count apart), tabs unused for ${idleMinutes}+ min wait for your OK instead of closing; no answer keeps them open.`
      : `${blankRule}. Tabs unused for ${idleMinutes}+ min wait for your OK instead of closing; no answer keeps them open.`;
  }
  // The target is a floor per pool, not a cap, and the Idle limit is the earliest a tab may close (recent use and
  // the Unread grace can keep it longer): "can close", never "close".
  // The floor is automatic cleanup's: Run now's "older than" option may go below it.
  // Blank new tabs have their own short rule, which goes below the target.
  const blank = `Blank new tabs close after ${BLANK_IDLE_MINUTES} min unused`;
  if (under) {
    return `${blank}. Other tabs can close after ${idleMinutes}+ min unused, even in a window with ${target} tabs or fewer; ${held} stay until it has more (pinned tabs count apart). Up to 5 a minute.`;
  }
  return target > 0
    ? `${blank}. For other tabs, automatic cleanup never takes a window below ${target} (pinned tabs count apart); above that, tabs unused for ${idleMinutes}+ min can close. Up to 5 a minute.`
    : `${blank}, other tabs after ${idleMinutes}+ min. Up to 5 a minute per window.`;
}

function renderTabList(tabs, state, whitelist, preview, isPrivate = false, win = null) {
  const pinnedCount = tabs.filter((tab) => tab.pinned).length;
  elements.tabCount.textContent = `${tabs.length - pinnedCount} open${pinnedCount ? ` · ${pinnedCount} pinned` : ""}`;

  renderWaiting(preview, isPrivate, win);
  const waitingIds = new Set(waitingRows.map((row) => row.id));
  const previewIds = new Set([...(preview?.ids || []), ...waitingIds]);
  elements.previewCount.textContent =
    preview && preview.count > 0 ? `${preview.count} to close` : "";
  elements.cleanupNote.textContent = cleanupSummary(preview, isPrivate);

  const list = elements.tabList;
  list.innerHTML = "";

  const now = Date.now();
  const rows = tabs.map((t) => {
    const created = state.createdAt[t.id];
    return {
      tab: t,
      openMs: created != null ? Math.max(0, now - created) : null,
      idleMs: t.active ? 0 : (state.idleMs[t.id] ?? 0)
    };
  });

  // Active tab last; otherwise longest-open first.
  rows.sort((a, b) => {
    if (a.tab.active !== b.tab.active) return a.tab.active ? 1 : -1;
    return (b.openMs ?? -1) - (a.openMs ?? -1);
  });

  for (const { tab, openMs, idleMs } of rows) {
    const activeMs = state.activeMs?.[tab.id] ?? 0;
    const kept = state.keep?.[tab.id] === true;

    const li = document.createElement("li");
    if (tab.active) li.classList.add("active-tab");
    if (state.discarded[tab.id]) li.classList.add("discarded");
    if (previewIds.has(tab.id)) li.classList.add("would-close");
    if (kept) li.classList.add("kept-tab");

    const host = hostnameOf(tab.url);
    if (hostMatchesWhitelist(host, whitelist)) li.classList.add("whitelisted");
    if (tab.groupId != null && tab.groupId !== -1) li.classList.add("grouped-tab");

    const hostEl = document.createElement("span");
    hostEl.className = "tab-host";
    hostEl.textContent = host || tab.title || tab.url || "(blank)";
    hostEl.title = tab.title ? `${tab.title}\n${tab.url || ""}` : tab.url || "";

    const ageEl = document.createElement("span");
    ageEl.className = "tab-age";
    const ageText = tab.active
      ? "active"
      : openMs != null
        ? formatDuration(openMs)
        : "—";
    ageEl.textContent = kept ? `📌 ${ageText}` : ageText;

    const extras = [];
    if (kept) extras.push("kept — will not be closed");
    if (activeMs >= 60000) {
      const factor = usageFactor(activeMs);
      extras.push(
        factor > 1.05
          ? `recent time on tab: ${formatDuration(activeMs)} — ${factor.toFixed(1)}× idle grace, fading over time`
          : `recent time on tab: ${formatDuration(activeMs)}`
      );
    }
    if (waitingIds.has(tab.id)) extras.push("waiting for your OK");
    else if (previewIds.has(tab.id)) extras.push("would close on the next sweep");
    const extraText = extras.length ? "\n" + extras.join("\n") : "";

    ageEl.title = tab.active
      ? `This is the currently selected tab${extraText}`
      : `open: ${openMs != null ? formatDuration(openMs) : "unknown"}\nidle: ${formatDuration(idleMs)}${state.discarded[tab.id] ? "\nunloaded by Firefox (still open)" : ""}${extraText}`;

    li.appendChild(hostEl);
    li.appendChild(ageEl);
    list.appendChild(li);
  }
}

/* ---------- waiting for your OK (Ask before closing) ---------- */

// A small drawn icon, so it is centered whatever the font.
function drawIcon(pathData) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathData);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function answerButton(kind, row) {
  const button = document.createElement("button");
  button.className = kind === "close" ? "w-btn yes" : "w-btn";
  const label = row.title || row.host || "this tab";
  button.title = kind === "close" ? "Close it" : "Leave it open";
  button.setAttribute("aria-label", kind === "close" ? `Close ${label}` : `Leave ${label} open`);
  button.appendChild(drawIcon(kind === "close" ? "M3 8.5l3.2 3.2L13 4.8" : "M4 4l8 8M12 4l-8 8"));
  button.addEventListener("click", () => answerWaiting(kind, [row.id]));
  return button;
}

// The list comes from the background's preview: the tabs cleanup would close right now, nothing is queued. Hidden
// in private windows (their tabs are left alone) and when asking is off or nothing waits.
function renderWaiting(preview, isPrivate, win) {
  waitingRows = !isPrivate && preview && Array.isArray(preview.waiting) ? preview.waiting : [];
  waitingWindowId = win ? win.id : null;
  elements.waitingSection.hidden = waitingRows.length === 0;
  elements.waitingCount.textContent = String(waitingRows.length);
  const list = elements.waitingList;
  list.innerHTML = "";
  for (const row of waitingRows) {
    const li = document.createElement("li");
    const text = document.createElement("span");
    text.className = "w-text";
    const title = document.createElement("span");
    title.className = "w-title";
    title.textContent = row.title || row.host || "(blank)";
    title.title = row.title || "";
    const meta = document.createElement("span");
    meta.className = "w-meta";
    meta.textContent = `${row.firefoxPage ? "Firefox page" : row.host || "page"} · unused ${formatDuration(row.idleMs)}`;
    text.appendChild(title);
    text.appendChild(meta);
    li.appendChild(text);
    li.appendChild(answerButton("close", row));
    li.appendChild(answerButton("leave", row));
    list.appendChild(li);
  }
}

// kind: "close" (check, or Close all) or "leave" (x, or Leave all). Always for the window the list was drawn for, so a
// page dragged to another window can't answer for tabs it no longer sits beside.
async function answerWaiting(kind, ids) {
  if (answering || Date.now() < answerCooldownUntil || !ids.length) return;
  answering = true;
  for (const button of [...elements.waitingList.children, elements.waitingCloseAll, elements.waitingLeaveAll]) button.disabled = true;
  try {
    // A check names the page it was shown (by address), so a tab that has since moved on stays open.
    const urls = Object.fromEntries(waitingRows.filter((row) => ids.includes(row.id)).map((row) => [row.id, row.url]));
    const result = await browser.runtime.sendMessage({
      type: kind === "close" ? "approveWaiting" : "declineWaiting", ids, windowId: waitingWindowId, ...(kind === "close" ? { urls } : {})
    });
    if (result && result.reason === "window") {
      await refreshAfter("This page moved to another window; nothing was changed. Choose again", { isError: true });
      return;
    }
    const plural = (n) => `${n} tab${n === 1 ? "" : "s"}`;
    if (kind === "close") {
      const closed = result && typeof result.closed === "number" ? result.closed : 0;
      await refreshAfter(closed === ids.length ? `Closed ${plural(closed)}` : `Closed ${closed} of ${plural(ids.length)}; the rest stayed open`);
    } else {
      const left = result && typeof result.declined === "number" ? result.declined : 0;
      await refreshAfter(result && result.ok === false ? `Left ${left} of ${plural(ids.length)} open; the rest could not be saved` : left === 1 ? "Left open" : `Left ${left} tabs open`, { isError: Boolean(result && result.ok === false) });
    }
  } catch (error) {
    flash(kind === "close" ? `Could not close: ${error.message}` : `Could not leave it open: ${error.message}`, true);
    try { await refreshViews(); } catch (_) { /* the error above is already on screen */ }
  } finally {
    answering = false;
    answerCooldownUntil = Date.now() + ANSWER_COOLDOWN_MS;
    // The rows are drawn fresh by the refresh; these two buttons are not.
    elements.waitingCloseAll.disabled = false;
    elements.waitingLeaveAll.disabled = false;
  }
}

function renderGroupList(tabs, groups, state, protection) {
  const container = elements.groupList;
  container.innerHTML = "";

  const groupedTabs = tabs.filter((t) => t.groupId != null && t.groupId !== -1);
  if (groupedTabs.length === 0) {
    elements.groupCount.textContent = "0";
    const empty = document.createElement("p");
    empty.className = "group-empty";
    empty.textContent = "No tab groups";
    container.appendChild(empty);
    return;
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const buckets = new Map();

  for (const tab of groupedTabs) {
    const list = buckets.get(tab.groupId) || [];
    list.push(tab);
    buckets.set(tab.groupId, list);
  }

  const now = Date.now();
  const entries = [...buckets.entries()].map(([groupId, groupTabs]) => {
    const meta = groupById.get(groupId);
    return {
      groupId,
      title: meta?.title || "Untitled group",
      color: meta?.color || "grey",
      tabs: groupTabs.sort((a, b) => {
        const aOpen = now - (state.createdAt[a.id] ?? now);
        const bOpen = now - (state.createdAt[b.id] ?? now);
        return bOpen - aOpen;
      })
    };
  });

  entries.sort((a, b) => a.title.localeCompare(b.title));
  elements.groupCount.textContent = `${entries.length}`;

  for (const entry of entries) {
    const details = document.createElement("details");
    details.className = "group-item";

    const summary = document.createElement("summary");
    summary.className = "group-summary";

    const swatch = document.createElement("span");
    swatch.className = "group-swatch";
    swatch.style.backgroundColor = GROUP_COLORS[entry.color] || GROUP_COLORS.grey;
    swatch.setAttribute("aria-hidden", "true");

    const title = document.createElement("span");
    title.className = "group-title";
    title.textContent = entry.title;

    const count = document.createElement("span");
    count.className = "group-count";
    count.textContent = `${entry.tabs.length}`;

    summary.appendChild(swatch);
    summary.appendChild(title);
    summary.appendChild(count);
    details.appendChild(summary);

    const protectLabel = document.createElement("label");
    protectLabel.className = "check group-protection";
    const protect = document.createElement("input");
    protect.type = "checkbox";
    // null: the background couldn't read this group's setting (cleanup leaves it alone meanwhile). Shown as a
    // dash over an unchecked box, so a click on the dash asks for protection, never for less.
    protect.checked = protection[entry.groupId] !== false && protection[entry.groupId] !== null;
    protect.indeterminate = protection[entry.groupId] === null;
    protect.addEventListener("change", async () => {
      const wanted = protect.checked;
      protect.disabled = true;
      try {
        const result = await browser.runtime.sendMessage({
          type: "setGroupProtection", groupId: entry.groupId, protected: wanted
        });
        // The background answers with the protection actually in force, also when the change failed
        // (it rolls a half-done change back), so the box never shows a wrong state. null = it could not
        // read the result: show the box as undecided rather than guess.
        if (result && result.protected === null) {
          protect.checked = false; // see above: a click on the dash asks for protection
          protect.indeterminate = true;
          flash("Could not confirm the group's protection; close and reopen this popup to see it", true);
          return;
        }
        protect.indeterminate = false;
        protect.checked = typeof result?.protected === "boolean" ? result.protected : !wanted;
        if (!result?.ok) {
          flash(protect.checked
            ? "Could not change group protection; the group is still protected"
            : "Could not change group protection; the group is not protected", true);
          return;
        }
      } catch (error) {
        // The request never arrived, so nothing changed.
        protect.checked = !wanted;
        flash(`Could not change group protection: ${error.message}`, true);
        return;
      } finally {
        protect.disabled = false;
      }
      await refreshAfter(wanted ? "Group protected" : "Group uses normal cleanup rules");
    });
    protectLabel.append(protect, document.createTextNode("Protect this group"));
    details.appendChild(protectLabel);

    const tabList = document.createElement("ul");
    tabList.className = "group-tab-list";

    for (const tab of entry.tabs) {
      const li = document.createElement("li");
      const host = hostnameOf(tab.url);

      const hostEl = document.createElement("span");
      hostEl.className = "tab-host";
      hostEl.textContent = host || tab.title || tab.url || "(blank)";
      hostEl.title = tab.title ? `${tab.title}\n${tab.url || ""}` : tab.url || "";

      const ageEl = document.createElement("span");
      ageEl.className = "tab-age";
      const created = state.createdAt[tab.id];
      ageEl.textContent = created != null ? formatDuration(now - created) : "recent";

      li.appendChild(hostEl);
      li.appendChild(ageEl);
      tabList.appendChild(li);
    }

    details.appendChild(tabList);
    container.appendChild(details);
  }
}

async function refreshViews(whitelist) {
  // The Restore banner reads cleanup history on its own, so it stays current even when the tab list can't refresh.
  const undo = refreshUndoBar().then(() => null, (error) => { retryUndoBarLater(); return error; });
  const request = ++viewRequest;
  // One window read for the whole refresh, so the list, preview and groups describe the same window.
  const win = await popupWindow();
  const [tabs, state, groups, preview, protection] = await Promise.all([
    windowTabs(win),
    getTabsState(win),
    getGroups(win),
    getPreview(win),
    getGroupProtection()
  ]);
  if (request === viewRequest) {
    renderTabList(
      tabs,
      state,
      whitelist ?? parseWhitelist(elements.whitelist.value),
      preview,
      Boolean(win?.incognito),
      win
    );
    renderGroupList(tabs, groups, state, protection);
  }
  const undoError = await undo;
  if (undoError) throw undoError;
}

// A failed banner read is retried once a second later (the background may be busy with a sweep).
function retryUndoBarLater() {
  setTimeout(() => { refreshUndoBar().catch(() => { /* the banner keeps its last state */ }); }, 1000);
}

// Banner refresh after a cleanup-history change.
function refreshUndoBarSoon() {
  refreshUndoBar().catch(retryUndoBarLater);
}

// Tab-view refresh after a change made in another view. A failed one is retried a second later (it may have
// replaced a good render, and nothing else would redraw the lists); if that fails too, say so.
function refreshViewsSoon() {
  refreshViews().catch(() => {
    setTimeout(() => {
      refreshViews().catch((error) => flash(`Could not refresh tabs: ${error.message}. Close and reopen this popup.`, true));
    }, 1000);
  });
}

// Updates the current-tab card's Whitelist pill after the list changes.
async function refreshCurrentTabWhitelist(whitelist) {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const host = hostnameOf(tab.url);
  renderWhitelistButton(host, hostMatchesWhitelist(host, whitelist));
}

async function load() {
  let stored;
  try {
    stored = await browser.storage.local.get(DEFAULTS);
  } catch (e) {
    flash(`Could not load settings: ${e.message}. The switches may not show your settings; close and reopen this popup.`, true);
    resolveSettingsReady(false);
    return;
  }
  const s = { ...DEFAULTS, ...stored };
  if (elements.status.textContent === LOADING_SETTINGS) elements.status.textContent = "";

  applyTheme(s.theme === "dark");
  // A field the person already changed while the read was pending keeps their value.
  const fresh = (name) => !editedBeforeLoad.has(name);
  if (fresh("enabled")) elements.enabled.checked = s.enabled;
  if (fresh("maxAge")) elements.maxAge.value = s.maxAgeMinutes;
  if (fresh("threshold")) elements.threshold.value = s.tabThreshold;
  if (fresh("dumpMaxAge")) elements.dumpMaxAge.value = s.dumpMaxAgeMinutes;
  if (fresh("closePinned")) elements.closePinned.checked = s.closePinned;
  if (fresh("closeAudible")) elements.closeAudible.checked = s.closeAudible;
  if (fresh("protectGroups")) elements.protectGroups.checked = s.protectGroups;
  if (fresh("closeUnderTarget")) elements.closeUnderTarget.checked = s.closeUnderTarget;
  if (fresh("askBeforeClosing")) elements.askBeforeClosing.checked = s.askBeforeClosing;
  if (fresh("hardMaxAgeEnabled")) elements.hardMaxAgeEnabled.checked = s.hardMaxAgeEnabled;
  if (fresh("hardMaxAge")) elements.hardMaxAge.value = s.hardMaxAgeMinutes;
  elements.hardMaxAge.disabled = !elements.hardMaxAgeEnabled.checked;
  if (fresh("whitelist")) elements.whitelist.value = (s.whitelist || []).join("\n");
  for (const [name, spec] of Object.entries(SAVED_FIELDS)) shown[name] = name === "whitelist" ? (s.whitelist || []) : s[spec.key];
  setSwitchesAvailable(true);
  resolveSettingsReady(true);

  try {
    const request = ++viewRequest;
    const win = await popupWindow();
    const [activeTabResult, tabs, state, groups, preview, protection] = await Promise.all([
      browser.tabs.query({ active: true, currentWindow: true }),
      windowTabs(win),
      getTabsState(win),
      getGroups(win),
      getPreview(win),
      getGroupProtection()
    ]);
    const activeTab = activeTabResult[0];

    if (activeTab) renderCurrentTab(activeTab, state, s.whitelist || []);
    // A refresh that started after this load has newer tabs and numbers.
    if (request === viewRequest) {
      renderTabList(tabs, state, s.whitelist || [], preview, Boolean(win?.incognito), win);
      renderGroupList(tabs, groups, state, protection);
    }
    await refreshUndoBar();
  } catch (e) {
    flash(`Could not load tab data: ${e.message}`, true);
  }
}

// Returns true when the settings were stored, so callers can stop.
async function save() {
  elements.saveBtn.disabled = true;
  elements.saveBtn.textContent = "Saving...";

  try {
    if (!(await settingsReady)) throw new Error(SETTINGS_UNREADABLE);
    // Only the fields that wait for this button, and only those changed in this view. The switches save themselves
    // when flipped; writing their on-screen state here could undo a newer change (a switch write still pending, or a
    // settings tab left open while Enabled was switched off in the toolbar popup). The same goes for a field this view
    // never touched: another view may have saved a newer value.
    const changed = {};
    for (const name of Object.keys(SAVED_FIELDS)) {
      if (isDirty(name)) changed[SAVED_FIELDS[name].key] = fieldValue(name);
    }
    if (Object.keys(changed).length) await browser.storage.local.set(changed);
    const saved = await browser.storage.local.get([...new Set(["maxAgeMinutes", "dumpMaxAgeMinutes", "whitelist", ...Object.keys(changed)])]);
    for (const [key, value] of Object.entries(changed)) {
      if (JSON.stringify(saved[key]) !== JSON.stringify(value)) throw new Error("Settings changed while saving; please try again");
    }
    const idle = typeof saved.maxAgeMinutes === "number" ? saved.maxAgeMinutes : DEFAULTS.maxAgeMinutes;
    const unread = typeof saved.dumpMaxAgeMinutes === "number" ? saved.dumpMaxAgeMinutes : DEFAULTS.dumpMaxAgeMinutes;
    for (const [name, spec] of Object.entries(SAVED_FIELDS)) {
      if (!(spec.key in changed)) continue;
      shown[name] = changed[spec.key];
      if (name !== "whitelist") elements[name].value = changed[spec.key];
    }
    const whitelist = Array.isArray(saved.whitelist) ? saved.whitelist : shown.whitelist;
    const message = flash(`Saved — idle ${idle} min; unread ${unread} min`);
    try {
      await refreshViews(whitelist);
      await refreshCurrentTabWhitelist(whitelist);
    } catch (error) {
      // Only while no newer message (a later switch error, say) has replaced the Saved one.
      if (message === messageCount) flash(`Settings saved; could not refresh tabs: ${error.message}`, true);
    }
    return true;
  } catch (e) {
    flash(`Save failed: ${e.message}`, true);
    return false;
  } finally {
    elements.saveBtn.disabled = false;
    elements.saveBtn.textContent = "Save";
  }
}

async function sweepNow() {
  pendingSweep = null;
  elements.confirmSweep.hidden = true;
  // Unavailable from the first moment, so a quick second click can't start a second run.
  elements.sweepBtn.disabled = true;
  elements.sweepBtn.textContent = "Running...";

  try {
    // Run now cleans only this window (Ben, 11-25), read now: the page may have moved since it opened.
    const win = await popupWindow();
    if (!win) {
      flash(WINDOW_UNKNOWN, true);
      return;
    }
    // Private windows are left alone (Ben, 11-25): there is nothing to close here.
    if (win.incognito) {
      flash("Cleanup leaves private windows alone");
      return;
    }
    // Never sweep with settings the user did not manage to save.
    if (!(await save())) return;
    const result = await browser.runtime.sendMessage({ type: "runSweepNow", windowId: win.id });
    if (result && result.reason === "window") {
      flash(WINDOW_UNKNOWN, true);
      return;
    }
    let closed = null;

    if (result && result.needsConfirmation) {
      // The approval belongs to this window: the confirmation is dropped if the page moves meanwhile.
      pendingSweep = { ids: result.ids, urls: result.urls || {}, windowId: win.id };
      elements.confirmSweepText.textContent = `Close ${result.count} of the ${result.total} tabs in this window? Pages are saved in cleanup history first; blank new tabs aren't.`;
      elements.confirmSweep.hidden = false;
      elements.approveSweep.focus();
      return;
    } else if (result && typeof result.closed === "number") {
      closed = result.closed;
    }

    await refreshViews();
    if (closed != null) {
      flash(`Cleanup run — closed ${closed} tab${closed === 1 ? "" : "s"}`);
    } else {
      flash("Cleanup run");
    }
  } catch (e) {
    flash(`Cleanup failed: ${e.message}`, true);
  } finally {
    elements.sweepBtn.disabled = false;
    elements.sweepBtn.textContent = "Run now";
  }
}

const PAGE_MOVED = "This page moved to another window; nothing was closed. Use Run now again";

async function confirmSweep() {
  const pending = pendingSweep;
  if (!pending || sweepClosing) return;
  pendingSweep = null;
  sweepClosing = true;
  elements.approveSweep.disabled = true;
  elements.cancelSweep.disabled = true;
  elements.sweepBtn.disabled = true;
  let result = null;
  try {
    // The listed tabs are in the window Run now looked at. If this page is in another window now, closing them
    // would close tabs the person can't see: drop the approval instead.
    const win = await popupWindow();
    if (!win || win.id !== pending.windowId) {
      flash(win ? PAGE_MOVED : WINDOW_UNKNOWN, true);
    } else {
      result = await browser.runtime.sendMessage({ type: "confirmAndRunSweep", ids: pending.ids, urls: pending.urls, windowId: pending.windowId });
      if (!result || typeof result.closed !== "number") throw new Error("No cleanup result received");
      if (result.reason === "window") {
        // The background saw the page in another window by the time it ran.
        flash(PAGE_MOVED, true);
        result = null;
      }
    }
  } catch (error) {
    // Some tabs may have closed before the failure: never offer the same approval again.
    result = null;
    flash(`Cleanup result unknown: ${error.message}. Check the open tabs and cleanup history, then use Run now again.`, true);
  } finally {
    sweepClosing = false;
    elements.confirmSweep.hidden = true;
    elements.approveSweep.disabled = false;
    elements.cancelSweep.disabled = false;
    elements.sweepBtn.disabled = false;
  }
  if (!result) {
    try { await refreshViews(); } catch (_) { /* the error above is already on screen */ }
    return;
  }
  await refreshAfter(`Cleanup run — closed ${result.closed} tab${result.closed === 1 ? "" : "s"}`);
}

async function addCurrentSiteToWhitelist() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  const host = hostnameOf(tab.url);
  if (!host) return;
  if (!(await settingsReady)) {
    flash(`Could not add ${host}: ${SETTINGS_UNREADABLE}`, true);
    return;
  }

  const lower = host.toLowerCase();
  // Added to what is stored, not to this form's copy, which another view may have changed since it was drawn.
  let current;
  try {
    const stored = await browser.storage.local.get({ whitelist: [] });
    current = Array.isArray(stored.whitelist) ? stored.whitelist.slice() : [];
  } catch (e) {
    flash(`Could not add ${host}: ${e.message}`, true);
    return;
  }
  if (hostMatchesWhitelist(lower, current)) {
    flash(`${host} is already covered by the whitelist`);
    return;
  }

  current.push(lower);
  // The box shows the stored list plus this host. A list being edited here keeps its edits (an entry deleted but not
  // yet saved stays deleted), plus this host: the next Save then writes the edited list.
  const draft = parseWhitelist(elements.whitelist.value);
  const typing = isDirty("whitelist");
  elements.whitelist.value = (typing ? (draft.includes(lower) ? draft : [...draft, lower]) : current).join("\n");
  try {
    await browser.storage.local.set({ whitelist: current });
    shown.whitelist = current; // what is stored now; a draft that differs is still unsaved
    renderWhitelistButton(host, true);
    flash(`Added ${host} and saved`);
    await refreshViews(current);
  } catch (e) {
    flash(`Added ${host} — click Save to keep it`, true);
  }
}

/* ---------- keep (protect one tab) ---------- */

async function toggleKeep() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  let next;
  try {
    const kept = await browser.sessions.getTabValue(tab.id, TAB_KEYS.keep);
    next = kept !== true;
    if (next) {
      await browser.sessions.setTabValue(tab.id, TAB_KEYS.keep, true);
    } else {
      await browser.sessions.removeTabValue(tab.id, TAB_KEYS.keep);
    }
  } catch (e) {
    flash(`Could not update Keep: ${e.message}`, true);
    return;
  }
  renderKeepButton(next);
  await refreshAfter(next ? "Tab kept — it will not be closed" : "Keep removed");
}

/* ---------- restore the latest durable cleanup batch ---------- */

async function getUndoBatch() {
  const result = await browser.runtime.sendMessage({ type: "getCleanupHistory" });
  if (!result || !Array.isArray(result.entries)) throw new Error("Could not load cleanup history");
  const latest = result.entries[0];
  if (!latest) return null;
  return {
    time: latest.closedAt,
    ids: result.entries.filter((entry) => entry.batchId === latest.batchId).map((entry) => entry.id)
  };
}

function hideUndoBar() {
  elements.undoBar.hidden = true;
}

async function refreshUndoBar() {
  const request = ++undoRequest;
  const batch = await getUndoBatch();
  // A newer refresh or a Restore started while this reply was on its way: it is out of date.
  if (request !== undoRequest || restoring) return;
  displayedBatch = batch;
  if (!batch) {
    hideUndoBar();
    return;
  }
  const age = Date.now() - (batch.time || 0);
  const when = age < 60000 ? "just now" : `${formatDuration(age)} ago`;
  elements.undoText.textContent =
    `Latest cleanup ${when} — ${batch.ids.length} tab${batch.ids.length === 1 ? "" : "s"}`;
  elements.undoBtn.textContent = "Restore";
  elements.undoBtn.disabled = false;
  elements.undoBar.hidden = false;
}

async function restoreLastCleanup() {
  // Restore exactly the batch the banner shows; a cleanup that ran since then is not part of this click.
  const batch = displayedBatch;
  if (restoring) return;
  if (!batch) { hideUndoBar(); return; }
  restoring = true;
  undoRequest++; // history replies already on their way describe the state before this restore
  elements.undoBtn.disabled = true;
  elements.undoBtn.textContent = "Restoring…";

  let result;
  try {
    result = await browser.runtime.sendMessage({ type: "restoreCleanupHistory", ids: batch.ids });
    if (!result || typeof result.restored !== "number") throw new Error("Could not restore cleanup");
  } catch (e) {
    flash(`Restore failed: ${e.message}`, true);
    elements.undoBtn.disabled = false;
    elements.undoBtn.textContent = "Restore";
    return;
  } finally {
    restoring = false;
  }
  // That batch is handled. The banner comes back only when the refresh shows which batch is now the latest.
  displayedBatch = null;
  hideUndoBar();
  await refreshAfter(
    `Restored ${result.restored} tab${result.restored === 1 ? "" : "s"}${result.failed ? `; ${result.failed} could not reopen — still in history` : ""}`,
    { isError: result.failed > 0 }
  );
}

/* ---------- immediate save for toggles ---------- */

// Checkbox settings save the moment they are flipped, so a half-saved
// state cannot survive a popup close (the header switch especially must
// not wait for Save). Numbers and the whitelist still use the button.
// `key` is both the stored setting and the switch's element id.
async function saveToggle(key, checked) {
  const box = elements[key];
  box.disabled = true; // one write at a time, so a failure can put back a known value
  try {
    if (!(await settingsReady)) throw new Error(SETTINGS_UNREADABLE);
    await browser.storage.local.set({ [key]: checked });
  } catch (e) {
    // Nothing was stored: show the setting actually in force (the Enabled switch must never look off while
    // on). Read it back, since another page may have saved it meanwhile; if that fails too, assume no change.
    let inForce = !checked;
    try {
      const stored = await browser.storage.local.get({ [key]: DEFAULTS[key] });
      if (typeof stored[key] === "boolean") inForce = stored[key];
    } catch (_) { /* keep the assumption */ }
    box.checked = inForce;
    if (key === "hardMaxAgeEnabled") elements.hardMaxAge.disabled = !inForce;
    flash(`Save failed: ${e.message}`, true);
    return;
  } finally {
    box.disabled = !(await settingsReady);
  }
  await refreshAfter("Saved");
}

document.addEventListener("DOMContentLoaded", () => {
  cacheElements();
  setSwitchesAvailable(false);
  elements.status.textContent = LOADING_SETTINGS;
  browser.storage.onChanged.addListener((changes, area) => {
    // Any cleanup or restore (from the history page, an alarm, another popup) updates the Restore banner.
    if (changes["ttt.cleanupHistory"]) refreshUndoBarSoon();
    if (area !== "local") return;
    // A switch flipped in another settings view shows here too, unless this view is saving that switch
    // right now (its own write decides) or the stored settings never loaded here.
    let switched = false;
    for (const name of SWITCH_FIELDS) {
      const change = changes[name];
      if (!change || typeof change.newValue !== "boolean" || elements[name].disabled) continue;
      elements[name].checked = change.newValue;
      if (name === "hardMaxAgeEnabled") elements.hardMaxAge.disabled = !change.newValue;
      switched = true;
    }
    // The preview ("cleanup is off", what would close), the summary line and the group defaults depend on the
    // switches and the saved numbers (the number fields themselves keep what is typed here).
    // Numbers and the whitelist saved in another view show here too, unless this view is editing that field.
    let renumbered = false;
    for (const [name, spec] of Object.entries(SAVED_FIELDS)) {
      const change = changes[spec.key];
      if (!change) continue;
      renumbered = true;
      if (!(name in shown)) continue; // the stored settings have not been shown yet
      const value = change.newValue;
      if (name === "whitelist" ? !Array.isArray(value) : typeof value !== "number") continue;
      if (isDirty(name)) continue;
      shown[name] = value;
      elements[name].value = name === "whitelist" ? value.join("\n") : value;
    }
    if (switched || renumbered) refreshViewsSoon();
  });
  for (const name of SETTING_FIELDS) {
    const markEdited = () => { editedBeforeLoad.add(name); };
    elements[name].addEventListener("input", markEdited);
    elements[name].addEventListener("change", markEdited);
  }

  elements.saveBtn.addEventListener("click", save);
  elements.sweepBtn.addEventListener("click", sweepNow);
  elements.approveSweep.addEventListener("click", confirmSweep);
  elements.cancelSweep.addEventListener("click", () => {
    if (sweepClosing) return; // the approved cleanup is already on its way
    pendingSweep = null;
    elements.confirmSweep.hidden = true;
    flash("Cleanup cancelled");
  });
  elements.addToWhitelist.addEventListener("click", addCurrentSiteToWhitelist);
  elements.keepToggle.addEventListener("click", toggleKeep);
  elements.undoBtn.addEventListener("click", restoreLastCleanup);

  elements.enabled.addEventListener("change", () =>
    saveToggle("enabled", elements.enabled.checked)
  );
  elements.closePinned.addEventListener("change", () =>
    saveToggle("closePinned", elements.closePinned.checked)
  );
  elements.closeAudible.addEventListener("change", () =>
    saveToggle("closeAudible", elements.closeAudible.checked)
  );
  elements.protectGroups.addEventListener("change", () =>
    saveToggle("protectGroups", elements.protectGroups.checked)
  );
  elements.closeUnderTarget.addEventListener("change", () =>
    saveToggle("closeUnderTarget", elements.closeUnderTarget.checked)
  );
  elements.askBeforeClosing.addEventListener("change", () =>
    saveToggle("askBeforeClosing", elements.askBeforeClosing.checked)
  );
  elements.waitingCloseAll.addEventListener("click", () => answerWaiting("close", waitingRows.map((row) => row.id)));
  elements.waitingLeaveAll.addEventListener("click", () => answerWaiting("leave", waitingRows.map((row) => row.id)));
  elements.openHistory.addEventListener("click", async () => {
    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      await browser.tabs.create({ url: browser.runtime.getURL("history.html"), ...(tab ? {windowId: tab.windowId} : {}) });
      window.close();
    } catch (error) { flash(`Could not open history: ${error.message}`, true); }
  });
  elements.hardMaxAgeEnabled.addEventListener("change", () => {
    elements.hardMaxAge.disabled = !elements.hardMaxAgeEnabled.checked;
    return saveToggle("hardMaxAgeEnabled", elements.hardMaxAgeEnabled.checked);
  });
  elements.themeToggle.addEventListener("click", async () => {
    const dark = !document.body.classList.contains("dark");
    applyTheme(dark);
    await browser.storage.local.set({ theme: dark ? "dark" : "light" });
  });

  load();
});
