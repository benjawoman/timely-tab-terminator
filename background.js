/* Timely Tab Terminator — background script (Manifest V3 event page).
 *
 * IMPORTANT DESIGN NOTES:
 * - In Manifest V3, Firefox runs this as a NON-PERSISTENT event page:
 *   it is switched off when idle and ALL in-memory variables are lost.
 *   Therefore nothing important is ever kept in memory here.
 * - Tab open-time ("createdAt") is stored ON THE TAB ITSELF using
 *   browser.sessions.setTabValue(). This survives tab unloading,
 *   close/restore (Ctrl+Shift+T), and browser restarts with session
 *   restore.
 * - Idle time comes from Firefox's own tab.lastAccessed timestamp,
 *   which Firefox maintains for us across unloads and restarts.
 */

const ALARM_NAME = "tab-cleaner-sweep";
const SWEEP_PERIOD_MINUTES = 1;
const STARTUP_PAUSE_KEY = "ttt.startupPauseUntil";
const PAUSE_MS = 5 * 60 * 1000;
const LAST_SWEEP_KEY = "ttt.lastSweepAt";
const WAKE_GAP_MS = 5 * 60 * 1000;
const HALF_LIFE_MS = 24 * 60 * 60 * 1000;
let operationQueue = Promise.resolve();
function queueOperation(task) {
  const run = operationQueue.then(task);
  operationQueue = run.catch(() => {});
  return run;
}
async function startupPause() {
  const stored = await browser.storage.session.get(STARTUP_PAUSE_KEY);
  if (typeof stored[STARTUP_PAUSE_KEY] === "number") return stored[STARTUP_PAUSE_KEY];
  const deadline = nowMs() + PAUSE_MS;
  await browser.storage.session.set({ [STARTUP_PAUSE_KEY]: deadline });
  return deadline;
}
function decayedUsage(value, now) {
  if (!value || typeof value.ms !== "number" || typeof value.at !== "number") return 0;
  return Math.max(0, value.ms) * Math.pow(0.5, Math.max(0, now - value.at) / HALF_LIFE_MS);
}

/* ---------- settings ---------- */

async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

function nowMs() {
  return Date.now();
}

/* ---------- whitelist ---------- */

function isWhitelisted(url, whitelist) {
  if (!url) return false;
  const host = hostnameOf(url);
  if (!host) {
    // Blank tabs and Firefox's own pages can close. Every other non-http page (moz-extension:, file:,
    // reader view and so on) is always protected.
    return !(isBlankUrl(url) || isFirefoxPage(url));
  }
  return hostMatchesWhitelist(host, whitelist);
}

/* ---------- time Firefox has been running ---------- */

// "Close unused tabs under the target" counts only time Firefox was running (Ben, 12-13): hours closed or asleep
// don't make a tab unused. storage.local keeps, across restarts, when watching began, when Firefox was last seen
// running (every alarm), and the stretches in between when it was not.
const RUN_LOG_KEY = "ttt.runLog";
const MAX_AWAY_STRETCHES = 200;
// The alarm runs every minute, so a longer silence than this means Firefox was not running. Shorter than the
// wake-grace gap: a short sleep or a quick restart must not count either (Codex review, 12-13).
const RUN_GAP_MS = 2 * 60 * 1000;

async function readRunLog(now) {
  const stored = await browser.storage.local.get(RUN_LOG_KEY);
  const log = stored[RUN_LOG_KEY];
  if (!log || typeof log.since !== "number" || typeof log.seen !== "number" || !Array.isArray(log.away)) {
    return { since: now, seen: now, away: [] };
  }
  return log;
}

// The log brought up to `now`: a gap longer than `gap` since Firefox was last seen is a stretch it was not
// running. A clock set back drops what now lies in the future.
function advancedRunLog(log, now, gap = RUN_GAP_MS) {
  const away = log.away.filter(([left]) => left < now).map(([left, back]) => [left, Math.min(back, now)]);
  if (now - log.seen > gap) away.push([log.seen, now]);
  let since = Math.min(log.since, now);
  // Nothing before a forgotten stretch is known any more, so watching now starts where it ended.
  while (away.length > MAX_AWAY_STRETCHES) since = away.shift()[1];
  return { since, seen: now, away };
}

// The log as of now, without saving it; null when storage cannot be read.
async function currentRunLog(now) {
  try {
    return advancedRunLog(await readRunLog(now), now);
  } catch (e) {
    console.warn("Timely Tab Terminator: could not read running time", e);
    return null;
  }
}

async function saveRunLog(log) {
  try {
    await browser.storage.local.set({ [RUN_LOG_KEY]: log });
  } catch (e) {
    // The stretch since the last note then counts as not running: fewer closes, never more.
    console.warn("Timely Tab Terminator: could not record running time", e);
  }
}

async function noteRunning(now) {
  const log = await currentRunLog(now);
  if (log) await saveRunLog(log);
  return log;
}

// Firefox has just started, so everything since it was last seen was not running, however short.
async function noteStartup(now) {
  try {
    // Before the first note there is nothing to mark.
    if (!(await browser.storage.local.get(RUN_LOG_KEY))[RUN_LOG_KEY]) return;
    await saveRunLog(advancedRunLog(await readRunLog(now), now, 0));
  } catch (e) {
    console.warn("Timely Tab Terminator: could not read running time", e);
  }
}

function awayMsBetween(from, now, log) {
  let total = 0;
  for (const [left, back] of log.away) total += Math.max(0, Math.min(back, now) - Math.max(left, from));
  return total;
}

// How long Firefox has been running since `from`, as far as this add-on has watched it.
function runningMsSince(from, now, log) {
  const start = Math.max(from, log.since);
  return Math.max(0, now - start - awayMsBetween(start, now, log));
}

/* ---------- per-tab values (survive unload + restart) ---------- */

async function getTabValue(tabId, key) {
  try {
    return await browser.sessions.getTabValue(tabId, key);
  } catch (e) {
    // Tab no longer exists, or the sessions API is unavailable.
    return undefined;
  }
}

async function setTabValue(tabId, key, value) {
  try {
    await browser.sessions.setTabValue(tabId, key, value);
  } catch (e) {
    console.warn("Timely Tab Terminator: could not store tab value", key, e);
  }
}

async function getCreatedAt(tabId) {
  const value = await getTabValue(tabId, TAB_KEYS.createdAt);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
}

async function setCreatedAt(tabId, timestamp) {
  await setTabValue(tabId, TAB_KEYS.createdAt, timestamp);
}

// Makes sure a tab has an open-time. Restored tabs (session restore or
// Ctrl+Shift+T) already carry their original value; only tabs that have
// none get stamped.
async function ensureCreatedAt(tab, now = nowMs()) {
  const existing = await getCreatedAt(tab.id);
  if (existing != null) return existing;

  // Seed value: Firefox's lastAccessed is the best available hint for
  // when an already-existing/restored tab was opened.
  let seed = now;
  if (
    typeof tab.lastAccessed === "number" &&
    tab.lastAccessed > 0 &&
    tab.lastAccessed <= now
  ) {
    seed = tab.lastAccessed;
  }
  await setCreatedAt(tab.id, seed);
  return seed;
}

/* ---------- time spent on each tab ---------- */

// The tab being looked at right now and when that visit began. Kept in
// storage.session, so it survives this event page going to sleep; it
// is cleared when Firefox closes (losing at most one visit).
const STINT_KEY = "ttt.stint";

async function getStint() {
  try {
    const stored = await browser.storage.session.get(STINT_KEY);
    const stint = stored[STINT_KEY];
    if (stint && typeof stint.tabId === "number" && typeof stint.start === "number") {
      return stint;
    }
  } catch (e) {
    // storage.session unavailable: no visit in progress.
  }
  return null;
}

// The part of the visit not yet saved on its tab: time Firefox was not running left out, and at most
// STINT_CAP_MS for the whole visit (`used` is what earlier saves of this visit already counted).
function stintLength(stint, now, log) {
  const away = log ? awayMsBetween(stint.start, now, log) : 0;
  return Math.max(0, Math.min(STINT_CAP_MS - (stint.used || 0), now - stint.start - away));
}

// Visit changes run one at a time, so quick tab switches cannot
// overwrite each other's totals.
let stintQueue = Promise.resolve();
function queueStint(task) {
  const run = stintQueue.then(task);
  stintQueue = run.catch(() => {});
  return run;
}

// False when the tab's values could not be written (or the tab is gone).
async function addStintTime(tabId, ms, now) {
  try {
    const total = await browser.sessions.getTabValue(tabId, TAB_KEYS.activeMs);
    const oldRecent = await browser.sessions.getTabValue(tabId, TAB_KEYS.recentUsage);
    const oldMs = oldRecent ? decayedUsage(oldRecent, now) : 0;
    await browser.sessions.setTabValue(tabId, TAB_KEYS.recentUsage, { ms: oldMs + ms, at: now });
    await browser.sessions.setTabValue(tabId, TAB_KEYS.activeMs, (typeof total === "number" ? total : 0) + ms);
    return true;
  } catch (e) {
    // Usually a tab that has closed; its time no longer matters.
    return false;
  }
}

// Saves the visit in progress on its tab, so a Firefox restart or crash keeps the time already spent: it decides
// whether a tab may close under the target (Codex review, 12-13). The visit's position moves first, and moves back
// if the tab can't be written, so a failed save is retried in full and never counted twice.
async function checkpointStint(now, log) {
  const stint = await getStint();
  // A visit that began after this alarm fired is saved by the next one.
  if (!stint || stint.start >= now) return;
  const length = stintLength(stint, now, log);
  try {
    await browser.storage.session.set({ [STINT_KEY]: { tabId: stint.tabId, start: now, used: (stint.used || 0) + length } });
    if (length > 0 && !(await addStintTime(stint.tabId, length, now))) {
      await browser.storage.session.set({ [STINT_KEY]: stint });
    }
  } catch (e) {
    console.warn("Timely Tab Terminator: could not track time on tab", e);
  }
}

// Every alarm: Firefox is alive now, and the visit in progress is saved. It does not wait behind a cleanup that is
// still running, which would make running minutes look like downtime.
function heartbeat(now) {
  return queueStint(async () => checkpointStint(now, await noteRunning(now)));
}

// Ends the visit in progress (adding its time, capped, to that tab's
// total) and starts one on tabId, or none when tabId is null.
// Call only from inside queueStint(); switchStint() does that for you.
async function switchStintNow(tabId, now) {
  const stint = await getStint();
  if (stint && stint.tabId === tabId) return;
  if (stint) await addStintTime(stint.tabId, stintLength(stint, now, await currentRunLog(now)), now);
  try {
    if (tabId == null) {
      await browser.storage.session.remove(STINT_KEY);
    } else {
      await browser.storage.session.set({ [STINT_KEY]: { tabId, start: now } });
    }
  } catch (e) {
    console.warn("Timely Tab Terminator: could not track time on tab", e);
  }
}

function switchStint(tabId, now = nowMs()) {
  return queueStint(() => switchStintNow(tabId, now));
}

// Starts a visit on the selected tab of the focused Firefox window, or
// ends the current one when no Firefox window has focus.
function trackFocusedTab() {
  const now = nowMs();
  return queueStint(async () => {
    let tabId = null;
    try {
      const win = await browser.windows.getLastFocused();
      if (win && win.focused) {
        const [tab] = await browser.tabs.query({ active: true, windowId: win.id });
        if (tab) tabId = tab.id;
      }
    } catch (e) {
      // No window: no visit.
    }
    await switchStintNow(tabId, now);
  });
}

/* ---------- tab info (open-time + idle time) ---------- */

async function getTabInfo(tabs, now = nowMs()) {
  const info = new Map();
  const stint = await getStint();
  // The part of the visit in progress not saved yet, with any sleep left out.
  const live = stint ? stintLength(stint, now, await currentRunLog(now)) : 0;
  await Promise.all(
    tabs.map(async (tab) => {
      const [created, visitedRead, activeRead, keepRead, recentUsage, restoredRead, declinedRead] = await Promise.all([
        // Stamps tabs that have no open-time yet, so they age normally
        // instead of looking brand new on every sweep.
        ensureCreatedAt(tab, now),
        readProtectionValue(tab.id, TAB_KEYS.visited),
        readProtectionValue(tab.id, TAB_KEYS.activeMs),
        readProtectionValue(tab.id, TAB_KEYS.keep),
        getTabValue(tab.id, TAB_KEYS.recentUsage),
        readProtectionValue(tab.id, TAB_KEYS.restoredUntil),
        readProtectionValue(tab.id, TAB_KEYS.declinedAt)
      ]);
      const visited = visitedRead.value;
      const activeMs = activeRead.value;
      const keep = keepRead.value;
      const restoredUntil = restoredRead.value;
      const declinedAt = declinedRead.value;
      // A tab cannot have been used before it was opened. This also
      // guards against lastAccessed being 0 for a tab never selected,
      // which would otherwise look decades idle.
      const lastAccessed = Math.max(
        typeof tab.lastAccessed === "number" ? tab.lastAccessed : 0,
        created
      );
      // Migrate the old lifetime total once, anchored at last use, never at each evaluation.
      let recent = recentUsage;
      if (!recent && typeof activeMs === "number" && activeMs > 0) {
        recent = { ms: activeMs, at: Math.min(now, lastAccessed) };
        await setTabValue(tab.id, TAB_KEYS.recentUsage, recent);
      }
      info.set(tab.id, {
        createdAt: created,
        lastAccessed,
        declinedAt: typeof declinedAt === "number" ? declinedAt : 0,
        idleMs: tab.active ? 0 : Math.max(0, now - lastAccessed),
        discarded: Boolean(tab.discarded),
        // No stored answer (tabs from before this feature, or tabs moved
        // between windows) means "unknown": treat as visited so a tab is
        // never mistaken for a never-visited link dump.
        visited: visited !== false,
        // Stored total plus the visit in progress, if this is the tab
        // being looked at right now.
        activeMs:
          (typeof activeMs === "number" ? activeMs : 0) +
          (stint && stint.tabId === tab.id ? live : 0),
        recentMs: decayedUsage(recent, now) + (stint && stint.tabId === tab.id ? live : 0),
        restoredUntil: typeof restoredUntil === "number" ? restoredUntil : 0,
        // A protection that could not be read counts as present.
        unreadable: Boolean(keepRead.failed || restoredRead.failed || declinedRead.failed),
        // Under the target only a tab this add-on has seen used may close. A tab with no record at all (open
        // since before the add-on, or since 2.0.1, which stored only the open time) stays until it is clicked.
        seenUsed: visited === true || (visited === undefined && typeof activeMs === "number"),
        // Clicked at all, and time spent: what keeps a tab under the target. Unknown keeps it too.
        useUnknown: Boolean(visitedRead.failed || activeRead.failed),
        keep: keep === true
      });
    })
  );
  return info;
}

/* ---------- deciding which tabs may be closed ---------- */

// Tabs cleanup never touches and never counts toward a target: private tabs (Ben, 11-25: private windows are left
// alone) and tabs another add-on has hidden with tabs.hide (Ben, 11-25: hidden tabs never close and don't count).
function isLeftAlone(tab) {
  return Boolean(tab.incognito || tab.hidden);
}

// The Split Views on screen: the ones whose selected pane is among `tabs`.
function shownSplitIds(tabs) {
  return new Set(tabs.filter((tab) => tab.active && typeof tab.splitViewId === "number" && tab.splitViewId > 0).map((tab) => tab.splitViewId));
}
function inShownSplit(tab, shownSplits) {
  return typeof tab.splitViewId === "number" && shownSplits.has(tab.splitViewId);
}

// Each window keeps its own counts against the same target (Ben, 11-25: "can we make the tab counts per firefox
// window?"), with pinned tabs counted apart from the rest inside that window.
function poolKey(tab) {
  return `${tab.windowId}:${tab.pinned ? "pinned" : "regular"}`;
}

// Reads a per-tab value that decides whether a tab may close. { failed: true } when Firefox cannot say: such a tab
// is left alone rather than assumed unprotected (Codex review, 12-09).
async function readProtectionValue(tabId, key) {
  try {
    return { value: await browser.sessions.getTabValue(tabId, key) };
  } catch (e) {
    return { failed: true };
  }
}

// Protections that need only the tab object. Checked first, so the
// per-tab session values are fetched only for tabs that could close.
function isProtectedTab(tab, settings) {
  if (isLeftAlone(tab)) return true;
  // The selected tab in each window is always safe.
  if (tab.active) return true;
  // A tab that is mid-load, or one that is flashing for attention,
  // is not settled — leave it alone this sweep.
  if (tab.status === "loading") return true;
  if (tab.attention) return true;
  // A tab using the camera, microphone or screen sharing is in use,
  // even when it is muted and idle (a call, for example).
  const sharing = tab.sharingState;
  if (sharing && (sharing.camera || sharing.microphone || sharing.screen)) {
    return true;
  }
  // Without the cookies permission, tabs.create cannot reopen a specific container.
  if (tab.cookieStoreId && tab.cookieStoreId !== "firefox-default" && tab.cookieStoreId !== "firefox-private") return true;
  if (!settings.closePinned && tab.pinned) return true;
  if (!settings.closeAudible && tab.audible) return true;
  if (tab.groupId != null && tab.groupId !== -1 && (!settings.groupProtection || settings.groupProtection[tab.groupId] !== false)) return true;
  if (isWhitelisted(tab.url, settings.whitelist)) return true;
  return false;
}

// Single source of truth for "which tabs should close". Used by the
// automatic sweep, the "Run now" preview, and the confirmed run, so the
// number shown in the confirmation dialog always matches the logic that
// actually runs.
// Membership changes clear a policy carried from the previous group.
const groupChanges = new Map();
browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!("groupId" in changeInfo)) return;
  const previous = groupChanges.get(tabId) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => browser.sessions.removeTabValue(tabId, TAB_KEYS.groupProtection));
  groupChanges.set(tabId, pending);
  // Forget it once done, also when the clear failed (the tab closed meanwhile).
  const forget = () => { if (groupChanges.get(tabId) === pending) groupChanges.delete(tabId); };
  pending.then(forget, forget);
  return pending.catch((e) => console.warn("Timely Tab Terminator: could not clear group policy", e));
});

// Waits for pending group-policy clears. One that failed (its tab closed) doesn't matter to the caller.
function groupChangesSettled(tabs) {
  return Promise.allSettled(tabs.map((t) => groupChanges.get(t.id)));
}

async function getGroupProtection(tabs, settings) {
  const groups = new Map();
  for (const tab of tabs) {
    if (tab.groupId == null || tab.groupId === -1) continue;
    if (!groups.has(tab.groupId)) groups.set(tab.groupId, []);
    groups.get(tab.groupId).push(tab);
  }
  const protection = {};
  for (const [id, members] of groups) {
    let values;
    try {
      await groupChangesSettled(members);
      values = await Promise.all(members.map((t) => browser.sessions.getTabValue(t.id, TAB_KEYS.groupProtection)));
    } catch (_) {
      // Unknown. The sweep treats anything but false as protected; the popup shows it as undecided.
      protection[id] = null;
      continue;
    }
    const value = groupPolicyFrom(values, settings);
    protection[id] = value;
    // New members inherit their group policy.
    if (values.some((v) => typeof v === "boolean")) await Promise.all(members.map((t, i) => values[i] === undefined ? setTabValue(t.id, TAB_KEYS.groupProtection, value) : null));
  }
  return protection;
}

// One group's policy from its members' stored values. Conflicting policies favor safety.
function groupPolicyFrom(values, settings) {
  const explicit = values.filter((v) => typeof v === "boolean");
  return explicit.length ? explicit.some(Boolean) : settings.protectGroups !== false;
}

// Reads one group's policy strictly: null when the tab list or any member's value cannot be read
// (or the group is gone), so a caller never reports a change as confirmed when it is not.
async function readGroupPolicy(groupId) {
  try {
    const members = (await browser.tabs.query({})).filter((t) => t.groupId === groupId);
    if (!members.length) return null;
    await groupChangesSettled(members);
    const values = await Promise.all(members.map((t) => browser.sessions.getTabValue(t.id, TAB_KEYS.groupProtection)));
    return groupPolicyFrom(values, await getSettings());
  } catch (_) {
    return null;
  }
}

async function computeTabsToClose(settings, tabs, now, includeHardAge) {
  return (await evaluateTabs(settings, tabs, now, includeHardAge)).ids;
}

// Also returns the group policies it used, so a caller can re-check one tab against them later.
async function evaluateTabs(settings, tabs, now, includeHardAge) {
  // Group policies come from every member, so a hidden or private member's stored value still counts.
  const groupProtection = await getGroupProtection(tabs, settings);
  settings = { ...settings, groupProtection };
  const counted = tabs.filter((tab) => !isLeftAlone(tab));
  // Firefox's Split View shows two tabs side by side while only one is the selected ("active") tab: the other pane
  // is in use too, and closing it would take the view apart.
  const shownSplits = shownSplitIds(counted);
  const unprotected = counted.filter((tab) => !isProtectedTab(tab, settings) && !inShownSplit(tab, shownSplits));
  const info = await getTabInfo(unprotected, now);
  const candidates = unprotected.filter((tab) => {
    const state = info.get(tab.id);
    // A tab the person said to leave (x) stays until they have used it again (Ben, 12-08: "leave it for now").
    const left = state.declinedAt > 0 && state.lastAccessed <= state.declinedAt;
    return !state.keep && !state.unreadable && state.restoredUntil <= now && !left;
  });
  const target = Math.max(0, Number(settings.tabThreshold) || 0);
  // Every pool (one window's regular or pinned tabs) has the same target; protected tabs count in their own pool.
  // Without a target, a pool can lose every eligible tab.
  const available = new Map();
  for (const tab of counted) available.set(poolKey(tab), (available.get(poolKey(tab)) || 0) + 1);
  for (const [key, size] of available) available.set(key, target ? Math.max(0, size - target) : Infinity);
  const idleMs = Math.max(0, settings.maxAgeMinutes) * 60000;
  const unreadMinutes = Number(settings.dumpMaxAgeMinutes) || 0;
  const unreadMs = Math.max(0, unreadMinutes) * 60000;
  // These close whatever the target: blank new tabs unused for 5 minutes (first in line) and, on Run now, tabs past
  // the hard age. Each still counts toward its pool's excess, so fewer other tabs close.
  const blank = candidates.filter((tab) => isBlankUrl(tab.url) && info.get(tab.id).idleMs >= BLANK_IDLE_MINUTES * 60000);
  const hard = candidates.filter((tab) => includeHardAge && settings.hardMaxAgeEnabled && now - info.get(tab.id).createdAt >= settings.hardMaxAgeMinutes * 60000);
  const untargeted = new Set([...blank, ...hard].map((tab) => tab.id));
  // Tabs that close only because of the switch below, so a close can be dropped if it is switched off meanwhile.
  const underTarget = new Set();
  // With the switch on, a tab that was used and then left for the Idle limit closes too, target or not (Ben, 12-13).
  // Links never clicked, and tabs with a lot of time on them, are still left to the target rule below.
  // With no target every idle tab can close already, so the switch changes nothing, the order included.
  const log = settings.closeUnderTarget && target > 0 ? await currentRunLog(now) : null;
  if (log) {
    const unused = candidates.filter((tab) => {
      if (untargeted.has(tab.id) || isBlankUrl(tab.url)) return false;
      const state = info.get(tab.id);
      if (state.useUnknown || !state.seenUsed || state.activeMs >= LOTS_OF_TIME_MINUTES * 60000) return false;
      return runningMsSince(state.lastAccessed, now, log) >= idleMs * usageFactor(state.recentMs);
    });
    unused.sort((a, b) => info.get(a.id).lastAccessed - info.get(b.id).lastAccessed);
    for (const tab of unused) {
      untargeted.add(tab.id);
      underTarget.add(tab.id);
    }
  }
  for (const tab of candidates) {
    if (untargeted.has(tab.id)) available.set(poolKey(tab), Math.max(0, available.get(poolKey(tab)) - 1));
  }
  const eligible = candidates.filter((tab) => {
    // Blank tabs follow only their own rule above.
    if (untargeted.has(tab.id) || isBlankUrl(tab.url)) return false;
    const state = info.get(tab.id);
    if (!state.visited && now - state.createdAt < unreadMs) return false;
    // The Idle limit as set, up to 4x longer for tabs in recent use (Ben, 11-25: "Idle limit as labeled"; above
    // the target it used to be capped at 15 minutes, so any limit above 15 acted like 15).
    return state.idleMs >= idleMs * usageFactor(state.recentMs);
  });
  eligible.sort((a, b) => info.get(b.id).idleMs / usageFactor(info.get(b.id).recentMs) - info.get(a.id).idleMs / usageFactor(info.get(a.id).recentMs));
  const ids = new Set(untargeted);
  for (const tab of eligible) {
    const key = poolKey(tab);
    if (available.get(key) > 0) {
      ids.add(tab.id);
      available.set(key, available.get(key) - 1);
    }
  }
  return { ids, groupProtection, untargeted, underTarget };
}

/* ---------- closing tabs ---------- */

// `automatic` is the alarm's sweep: the Enabled switch governs it, so it is checked before every
// close and turning the switch off stops a sweep that is already running. Manual Run now ignores it.
async function removeTabs(ids, tabs = [], includeHardAge = false, { automatic = false } = {}) {
  let closed = 0;
  const batchId = crypto.randomUUID();
  const original = new Map(tabs.map((tab) => [tab.id, tab]));
  for (const id of ids) {
    try {
      const currentTabs = await browser.tabs.query({});
      const tab = currentTabs.find((t) => t.id === id);
      const before = original.get(id);
      // A tab that moved to another window is out of the window it was chosen in (Run now cleans one window).
      if (!tab || !before || tab.url !== before.url || !!tab.incognito !== !!before.incognito || tab.windowId !== before.windowId) continue;
      const settings = await getSettings();
      if (automatic && !settings.enabled) break;
      // Every count and group is per window, so the tab's own window is all these checks need (reading every
      // window's tabs before each close multiplied the work by the number of windows).
      const sameWindow = (list) => list.filter((t) => t.windowId === tab.windowId);
      const eligible = await computeTabsToClose(settings, sameWindow(currentTabs), nowMs(), includeHardAge);
      if (!eligible.has(id)) continue;
      // A blank tab has nothing to bring back, so it gets no history record.
      const entry = isBlankUrl(tab.url) ? null : await prepareHistory(tab, batchId);
      const markSkipped = () => entry && updateHistoryEntry(entry, { status: "skipped" });
      let existingSessions = null;
      if (entry) {
        try {
          const beforeRecent = await browser.sessions.getRecentlyClosed({ maxResults: browser.sessions.MAX_SESSION_RESULTS || 25 });
          existingSessions = new Set(beforeRecent.map((r) => r.tab && r.tab.sessionId).filter(Boolean));
        } catch (_) { /* URL fallback remains available. */ }
      }
      // Recheck after all potentially slow history and session lookups.
      const finalSettings = await getSettings();
      if (automatic && !finalSettings.enabled) {
        await markSkipped();
        break;
      }
      // Ask before closing was switched on after this sweep chose its tabs: a page now waits for the person's OK.
      if (automatic && finalSettings.askBeforeClosing && !isBlankUrl(tab.url)) {
        await markSkipped();
        continue;
      }
      const latestTabs = await browser.tabs.query({});
      const latest = latestTabs.find((t) => t.id === id);
      const final = await evaluateTabs(finalSettings, sameWindow(latestTabs), nowMs(), includeHardAge);
      // What the person may have changed during the reads so far (settings, Keep). Read here, so the tab list below
      // is the last thing read before the close and a tab selected meanwhile still shows in it.
      const allowed = await stillAllowed(tab, automatic, final.underTarget.has(id));
      // The reads above take a while and the tab list is only a snapshot: read the tabs again, as late as
      // possible, so a tab selected, pinned, moved (to another group or window) or reloading in the meantime stays
      // open. A target-based close also depends on its own pool's size: if a tab left that pool meanwhile (closed,
      // pinned, unpinned, moved to another window or hidden), this close could take the pool below the target, so
      // it waits for the next sweep. Tabs joining a pool, changes in other pools, idle-only cleanup (target 0) and
      // manual hard-age closes don't depend on it.
      let fresh = null;
      let poolShrank = false;
      let freshSplits = new Set();
      if (latest) {
        try {
          const freshTabs = await browser.tabs.query({});
          fresh = freshTabs.find((t) => t.id === id) || null;
          freshSplits = shownSplitIds(freshTabs.filter((t) => !isLeftAlone(t)));
          const poolSize = (list) => list.filter((t) => !isLeftAlone(t) && poolKey(t) === poolKey(latest)).length;
          const dependsOnPool = Number(finalSettings.tabThreshold) > 0 && !final.untargeted.has(id);
          poolShrank = dependsOnPool && poolSize(freshTabs) < poolSize(latestTabs);
        } catch (_) { /* unknown: `fresh` stays null, so the tab is skipped */ }
      }
      if (
        !latest || !fresh || poolShrank || latest.url !== tab.url || fresh.url !== tab.url ||
        !!fresh.incognito !== !!tab.incognito || fresh.groupId !== latest.groupId || !!fresh.pinned !== !!latest.pinned ||
        // Selected and left again since the last read: it was just used, so its idle time no longer holds.
        (typeof fresh.lastAccessed === "number" && typeof latest.lastAccessed === "number" && fresh.lastAccessed > latest.lastAccessed) ||
        latest.windowId !== before.windowId || fresh.windowId !== before.windowId ||
        !final.ids.has(id) || !allowed || inShownSplit(fresh, freshSplits) ||
        isProtectedTab(fresh, { ...finalSettings, groupProtection: final.groupProtection })
      ) {
        await markSkipped();
        continue;
      }
      try { await browser.tabs.remove(id); } catch (e) {
        await markSkipped();
        throw e;
      }
      closed++;
      if (!entry) continue;
      try {
        let sessionId = null;
        if (existingSessions) {
          for (let attempt = 0; attempt < 2; attempt++) {
            const recent = await browser.sessions.getRecentlyClosed({ maxResults: browser.sessions.MAX_SESSION_RESULTS || 25 });
            const matches = recent.filter((r) => r.tab && r.tab.sessionId && !existingSessions.has(r.tab.sessionId) && sessionTabMatches(tab, r.tab));
            if (matches.length === 1) { sessionId = matches[0].tab.sessionId; break; }
            if (matches.length > 1) break; // Ambiguous: retain URL fallback.
            if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        await updateHistoryEntry(entry, { status: "closed", sessionId });
      } catch (e) { console.warn("Timely Tab Terminator: history remains pending", e); }
    } catch (e) {
      console.warn("Timely Tab Terminator: skipped close", id, e);
    }
  }
  return closed;
}

// The last check before a close: what the person may have changed during the reads that came before it.
async function stillAllowed(tab, automatic, underTargetOnly) {
  const settings = await getSettings();
  if (automatic && !settings.enabled) return false;
  if (underTargetOnly && !settings.closeUnderTarget) return false;
  if (automatic && settings.askBeforeClosing && !isBlankUrl(tab.url)) return false;
  if (isWhitelisted(tab.url, settings.whitelist)) return false;
  const keep = await readProtectionValue(tab.id, TAB_KEYS.keep);
  return !keep.failed && keep.value !== true;
}

// The history page is a tab, so its messages say whether the window is private. The toolbar popup is not a
// tab (no sender.tab); it opens in the window that has focus, so that window decides. If that can't be
// read, treat the sender as private: the worst case is an empty list, never private tabs in a normal view.
async function senderIsPrivate(sender) {
  if (sender && sender.tab) return Boolean(sender.tab.incognito);
  try { return Boolean((await browser.windows.getLastFocused()).incognito); } catch (_) { return true; }
}

// The window a page's request is about, or null when that isn't certain (then nothing is listed or closed). A page
// in a tab (a settings tab, the history page) is in its tab's window right now; if it names a different window, it
// was dragged to another window since it looked, and the request is about neither. A toolbar popup is not a tab, so
// it must name its window; the focused window is no stand-in, since focus may have moved by the time this runs.
// Firefox fixes `sender.tab` when the message is sent, and a request can wait in the operation queue behind a sweep:
// the page's tab is read again here, as late as possible (a tab that can't be read, closed say, gives null).
async function senderWindowId(msg, sender) {
  const named = typeof msg.windowId === "number" ? msg.windowId : null;
  if (!sender || !sender.tab) return named;
  let own = typeof sender.tab.windowId === "number" ? sender.tab.windowId : null;
  if (typeof sender.tab.id === "number") {
    try { own = (await browser.tabs.get(sender.tab.id)).windowId; } catch (_) { return null; }
  }
  if (own == null) return named;
  return named == null || named === own ? own : null;
}

// Up to `perWindow` of `ids` from each window, in their order (Ben, 11-25: "5 a minute per window").
function limitPerWindow(ids, tabs, perWindow) {
  const windowOf = new Map(tabs.map((tab) => [tab.id, tab.windowId]));
  const taken = new Map();
  const kept = new Set();
  for (const id of ids) {
    const windowId = windowOf.get(id);
    const count = taken.get(windowId) || 0;
    if (count >= perWindow) continue;
    kept.add(id);
    taken.set(windowId, count + 1);
  }
  return kept;
}

/* ---------- automatic sweep (runs on the alarm) ---------- */

async function sweep() {
  const counts = new Map();
  try {
    await runSweep(counts);
  } finally {
    // Whatever happened (paused, switched off, nothing to do), the badges show what waits right now.
    await setBadges(counts);
  }
}

async function runSweep(counts) {
  const now = nowMs();
  const stored = await browser.storage.session.get(LAST_SWEEP_KEY);
  const lastSweep = stored[LAST_SWEEP_KEY];
  const woke = typeof lastSweep === "number" && now - lastSweep > WAKE_GAP_MS;
  // Give tabs a fresh grace period after sleep, suspension, or a forward clock jump.
  const timing = { [LAST_SWEEP_KEY]: now };
  if (woke) timing[STARTUP_PAUSE_KEY] = now + PAUSE_MS;
  await browser.storage.session.set(timing);
  if (woke) return;

  const settings = await getSettings();
  if (!settings.enabled || nowMs() < await startupPause()) return;

  const tabs = await browser.tabs.query({});
  if (tabs.length === 0) return;

  // Automatic sweeps use only the idle/threshold rules (no hard age).
  const toClose = await computeTabsToClose(settings, tabs, nowMs(), false);
  // With Ask before closing on, only blank tabs close here; the rest wait for the person's OK and are counted for
  // the toolbar badge.
  const { closeNow, waiting } = splitByAsking([...toClose], tabs, settings);
  addWaitingCounts(counts, waiting, tabs);
  await removeTabs(limitPerWindow(closeNow, tabs, 5), tabs, false, { automatic: true });
}

/* ---------- ask before closing ---------- */

// With "Ask before closing" on, `waiting` is every tab on the close list but the blank ones, which still close by
// themselves. With it off, everything closes as before and nothing waits.
function splitByAsking(ids, tabs, settings) {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const closeNow = [];
  const waiting = [];
  for (const id of ids) {
    const tab = byId.get(id);
    if (!tab) continue;
    if (settings.askBeforeClosing && !isBlankUrl(tab.url)) waiting.push(id);
    else closeNow.push(id);
  }
  return { closeNow, waiting };
}

function addWaitingCounts(counts, waiting, tabs) {
  const windowOf = new Map(tabs.map((tab) => [tab.id, tab.windowId]));
  for (const id of waiting) counts.set(windowOf.get(id), (counts.get(windowOf.get(id)) || 0) + 1);
}

// The number on the toolbar icon, per window; empty when nothing waits there.
async function setBadges(counts) {
  try {
    if (!browser.action || !browser.action.setBadgeText) return;
    if (counts.size && browser.action.setBadgeBackgroundColor) await browser.action.setBadgeBackgroundColor({ color: "#0061e0" });
    if (counts.size && browser.action.setBadgeTextColor) await browser.action.setBadgeTextColor({ color: "#ffffff" });
    for (const win of await browser.windows.getAll()) {
      const count = counts.get(win.id) || 0;
      // A window that closed meanwhile must not stop the others from updating.
      try { await browser.action.setBadgeText({ text: count ? String(count) : "", windowId: win.id }); } catch (_) { /* gone */ }
    }
  } catch (e) {
    console.warn("Timely Tab Terminator: could not update the toolbar badge", e);
  }
}

// Recounts what waits in every window and updates the badges now: after a check or x, or a change of settings.
async function refreshBadges() {
  const counts = new Map();
  try {
    const settings = await getSettings();
    if (settings.enabled && settings.askBeforeClosing && nowMs() >= await startupPause()) {
      const tabs = await browser.tabs.query({});
      const { waiting } = splitByAsking([...await computeTabsToClose(settings, tabs, nowMs(), false)], tabs, settings);
      addWaitingCounts(counts, waiting, tabs);
    }
  } catch (e) {
    console.warn("Timely Tab Terminator: could not count waiting tabs", e);
  }
  await setBadges(counts);
}

// What the popup shows for each waiting tab.
async function describeWaiting(ids, tabs) {
  const byId = new Map(tabs.map((tab) => [tab.id, tab]));
  const listed = ids.map((id) => byId.get(id)).filter(Boolean);
  const info = await getTabInfo(listed, nowMs());
  return listed.map((tab) => ({
    id: tab.id,
    title: tab.title || tab.url || "",
    url: tab.url || "",
    host: hostnameOf(tab.url),
    firefoxPage: isFirefoxPage(tab.url),
    idleMs: info.get(tab.id).idleMs
  }));
}

// Settings that change what waits: the badge follows them at once instead of at the next sweep.
const BADGE_SETTINGS = ["enabled", "askBeforeClosing", "closeUnderTarget", "tabThreshold", "maxAgeMinutes",
  "dumpMaxAgeMinutes", "protectGroups", "closePinned", "closeAudible", "whitelist"];
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !BADGE_SETTINGS.some((key) => key in changes)) return;
  return queueOperation(refreshBadges);
});

/* ---------- startup / install ---------- */

async function initializeTabs() {
  const tabs = await browser.tabs.query({});
  const now = nowMs();
  await Promise.all(tabs.map((tab) => ensureCreatedAt(tab, now)));
}

async function ensureAlarm() {
  const existing = await browser.alarms.get(ALARM_NAME);
  if (!existing) {
    browser.alarms.create(ALARM_NAME, { periodInMinutes: SWEEP_PERIOD_MINUTES });
  }
}

browser.runtime.onInstalled.addListener(async () => {
  const stored = await browser.storage.local.get(DEFAULTS);
  await browser.storage.local.set({ ...DEFAULTS, ...stored });
  // Remove leftovers from the old implementation, which stored
  // timestamps keyed by tab id (unreliable; no longer used).
  await browser.storage.local.remove(["lastActive", "createdAt"]);
  await initializeTabs();
  await ensureAlarm();
  await trackFocusedTab();
});

browser.runtime.onStartup.addListener(async () => {
  const now = nowMs();
  await queueStint(() => noteStartup(now));
  await initializeTabs();
  await ensureAlarm();
  await trackFocusedTab();
});

// Also check on every load of this event page: neither event above fires
// when the add-on is disabled and re-enabled, which can drop the alarm.
ensureAlarm();
startupPause().catch((e) => console.warn("Timely Tab Terminator: startup pause unavailable", e));

browser.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  // Noted as the alarm arrives, whether or not automatic cleanup is on.
  const alive = heartbeat(nowMs());
  await queueOperation(async () => {
    await alive;
    await pruneHistory();
    await sweep();
  });
});

// New tabs — including tabs being restored after a restart or via
// Ctrl+Shift+T. Restored tabs already carry their original open-time,
// so ensureCreatedAt() only stamps genuinely new tabs.
browser.tabs.onCreated.addListener(async (tab) => {
  // A tab born in the background that is never clicked is a "link
  // dump": stamp it as unvisited. Done before anything else to keep
  // the gap before a quick click small. Never overwrite an existing
  // value, so tabs restored with session data keep their history.
  // Tabs Firefox restores unloaded (session restore at startup) are
  // skipped: their stored values may not be back yet, and a freshly
  // opened link is never born unloaded.
  if (tab.active === false && !tab.discarded) {
    const visited = await getTabValue(tab.id, TAB_KEYS.visited);
    if (visited === undefined) {
      await setTabValue(tab.id, TAB_KEYS.visited, false);
      // If the user selected the tab while we were writing, onActivated
      // may already have marked it visited; put that back.
      try {
        const current = await browser.tabs.get(tab.id);
        if (current.active) await setTabValue(tab.id, TAB_KEYS.visited, true);
      } catch (e) {
        // Tab already closed.
      }
    }
  }
  await ensureCreatedAt(tab);
});

// Any activation marks a tab as visited. If it happened in the focused
// window, the time-on-tab clock moves to this tab.
// Clock changes are queued the moment each event arrives, so they apply
// in the order they happened even when the lookups take a while.
browser.tabs.onActivated.addListener((activeInfo) => {
  const now = nowMs();
  const clock = queueStint(async () => {
    try {
      const win = await browser.windows.get(activeInfo.windowId);
      if (win.focused) await switchStintNow(activeInfo.tabId, now);
    } catch (e) {
      // Window already closed.
    }
  });
  return Promise.all([setTabValue(activeInfo.tabId, TAB_KEYS.visited, true), clock]);
});

// Switching windows, or leaving Firefox for another app, moves or stops
// the time-on-tab clock.
browser.windows.onFocusChanged.addListener((windowId) => {
  const now = nowMs();
  return queueStint(async () => {
    let tabId = null;
    if (windowId !== browser.windows.WINDOW_ID_NONE) {
      try {
        const [tab] = await browser.tabs.query({ active: true, windowId });
        if (tab) tabId = tab.id;
      } catch (e) {
        // Window already closed.
      }
    }
    await switchStintNow(tabId, now);
  });
});

// Tabs moved between windows can lose their session data. Copy the
// values aside when a tab leaves its window and put back any that are
// missing when it lands, so Keep (and the visit count and open age)
// survive the move. storage.session is cleared when Firefox closes.
function movingKey(tabId) {
  return `ttt.moving.${tabId}`;
}

// Firefox fires onDetached and onAttached back to back, so onAttached
// waits for the matching save to finish. Both events happen while this
// event page is awake, so keeping the promise in memory is safe.
const pendingDetach = new Map();

async function saveMovingTab(tabId) {
  const keys = Object.values(TAB_KEYS);
  const values = await Promise.all(keys.map((key) => getTabValue(tabId, key)));
  const saved = {};
  keys.forEach((key, i) => {
    if (values[i] !== undefined) saved[key] = values[i];
  });
  try {
    await browser.storage.session.set({ [movingKey(tabId)]: saved });
  } catch (e) {
    console.warn("Timely Tab Terminator: could not save values for a moving tab", e);
  }
}

browser.tabs.onDetached.addListener((tabId) => {
  const done = saveMovingTab(tabId);
  pendingDetach.set(tabId, done);
  return done;
});

browser.tabs.onAttached.addListener(async (tabId) => {
  const pending = pendingDetach.get(tabId);
  if (pending) {
    await pending;
    pendingDetach.delete(tabId);
  }
  try {
    const key = movingKey(tabId);
    const stored = await browser.storage.session.get(key);
    const saved = stored[key] || {};
    await browser.storage.session.remove(key);
    for (const [name, value] of Object.entries(saved)) {
      if ((await getTabValue(tabId, name)) === undefined) {
        await setTabValue(tabId, name, value);
      }
    }
  } catch (e) {
    console.warn("Timely Tab Terminator: could not restore values for a moved tab", e);
  }
  try {
    const tab = await browser.tabs.get(tabId);
    await ensureCreatedAt(tab);
  } catch (e) {
    // Tab already gone; nothing to do.
  }
});

/* ---------- messages from the popup ---------- */

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== "object" || !msg.type) return;

  if (msg.type === "getTabsState") {
    return (async () => {
      // Only the tabs the asking page lists: its own window's, without hidden ones (none when the window is unknown).
      const windowId = await senderWindowId(msg, sender);
      const tabs = (await browser.tabs.query({})).filter((tab) => tab.windowId === windowId && !tab.hidden);
      const info = await getTabInfo(tabs, nowMs());
      const createdAt = {};
      const idleMs = {};
      const discarded = {};
      const keep = {};
      const activeMs = {};
      const totalActiveMs = {};
      for (const tab of tabs) {
        const tabInfo = info.get(tab.id);
        createdAt[tab.id] = tabInfo.createdAt;
        idleMs[tab.id] = tabInfo.idleMs;
        discarded[tab.id] = tabInfo.discarded;
        keep[tab.id] = tabInfo.keep;
        activeMs[tab.id] = tabInfo.recentMs;
        totalActiveMs[tab.id] = tabInfo.activeMs;
      }
      return { createdAt, idleMs, discarded, keep, activeMs, totalActiveMs };
    })();
  }

  // Preview: which tabs would the next AUTOMATIC sweep close, with the
  // current saved settings? Hard-age closings are manual-only, so they
  // are not part of this preview.
  // Covers the popup's window only (each window keeps its own counts and closes up to 5 a minute). The target and
  // Idle limit it used go back too, so the popup's summary line always matches the rules that run.
  if (msg.type === "previewSweep") {
    return (async () => {
      const settings = await getSettings();
      const rules = {
        target: Math.max(0, Number(settings.tabThreshold) || 0),
        idleMinutes: Math.max(0, Number(settings.maxAgeMinutes) || 0),
        underTarget: Boolean(settings.closeUnderTarget)
      };
      const ask = Boolean(settings.askBeforeClosing);
      if (!settings.enabled) return { ids: [], count: 0, waiting: [], ask, disabled: true, ...rules };
      const windowId = await senderWindowId(msg, sender);
      const tabs = (await browser.tabs.query({})).filter((tab) => tab.windowId === windowId);
      const pausedUntil = await startupPause();
      const toClose = nowMs() < pausedUntil ? new Set() : await computeTabsToClose(settings, tabs, nowMs(), false);
      // `ids` close by themselves (up to 5 a minute); `waiting` wait for the person's OK (no limit).
      const { closeNow, waiting } = splitByAsking([...toClose], tabs, settings);
      const ids = closeNow.slice(0, 5);
      return { ids, count: ids.length, waiting: await describeWaiting(waiting, tabs), ask, disabled: false, pausedUntil, ...rules };
    })();
  }

  // The check on a waiting tab ("Close", or Close all): closes the approved tabs that still qualify now, in the window
  // the list was drawn for. A tab that was selected, pinned or visited meanwhile no longer qualifies and stays.
  if (msg.type === "approveWaiting") {
    return queueOperation(async () => {
      const windowId = await senderWindowId(msg, sender);
      if (windowId == null) return { ok: false, closed: 0, reason: "window" };
      const settings = await getSettings();
      const tabs = (await browser.tabs.query({})).filter((tab) => tab.windowId === windowId);
      const approved = new Set(Array.isArray(msg.ids) ? msg.ids : []);
      const toClose = await computeTabsToClose(settings, tabs, nowMs(), false);
      const blank = new Set(tabs.filter((tab) => isBlankUrl(tab.url)).map((tab) => tab.id));
      // The check is for the page the person saw: a tab that has moved on to another address since stays open.
      const shown = msg.urls && typeof msg.urls === "object" ? msg.urls : {};
      const sameAsShown = new Set(tabs.filter((tab) => typeof shown[tab.id] !== "string" || shown[tab.id] === tab.url).map((tab) => tab.id));
      const ids = new Set([...toClose].filter((id) => approved.has(id) && !blank.has(id) && sameAsShown.has(id)));
      const closed = await removeTabs(ids, tabs, false);
      await refreshBadges();
      return { ok: true, closed };
    });
  }

  // The x on a waiting tab ("leave it open"): it is left alone until it has been used again.
  if (msg.type === "declineWaiting") {
    return queueOperation(async () => {
      const windowId = await senderWindowId(msg, sender);
      if (windowId == null) return { ok: false, declined: 0, reason: "window" };
      const tabs = (await browser.tabs.query({})).filter((tab) => tab.windowId === windowId && !isLeftAlone(tab));
      const now = nowMs();
      let declined = 0;
      let failed = 0;
      for (const id of Array.isArray(msg.ids) ? msg.ids : []) {
        if (!tabs.some((tab) => tab.id === id)) continue;
        try {
          await browser.sessions.setTabValue(id, TAB_KEYS.declinedAt, now);
          declined++;
        } catch (_) { failed++; }
      }
      await refreshBadges();
      return { ok: failed === 0, declined, failed };
    });
  }

  // Manual "Run now". This works even when the automatic "Enabled"
  // switch is off — the switch only controls the automatic sweep.
  // Hard-age closing only ever happens here, never automatically.
  // It cleans only the window the popup is open in (Ben, 11-25), so the confirmation lists tabs the person can see.
  // Each window keeps its own counts, so leaving the other windows out doesn't change what qualifies here.
  if (msg.type === "runSweepNow" || msg.type === "confirmAndRunSweep") {
    return queueOperation(async () => {
      const settings = await getSettings();
      const windowId = await senderWindowId(msg, sender);
      if (windowId == null) return { ok: false, closed: 0, reason: "window" };
      const tabs = (await browser.tabs.query({})).filter((tab) => tab.windowId === windowId);
      const now = nowMs();
      const toClose = await computeTabsToClose(settings, tabs, now, true);

      if (
        msg.type === "runSweepNow" && toClose.size > 0
      ) {
        return {
          needsConfirmation: true,
          count: toClose.size,
          // The tabs cleanup counts (hidden and private ones are left out), matching the popup's list.
          total: tabs.filter((tab) => !isLeftAlone(tab)).length,
          ids: [...toClose],
          // The page each tab showed when it was listed: the approval is for those pages.
          urls: Object.fromEntries(tabs.filter((tab) => toClose.has(tab.id)).map((tab) => [tab.id, tab.url]))
        };
      }

      // After confirmation, close only tabs the user approved that still
      // qualify now; anything that became eligible during the dialog
      // waits for the next run.
      if (msg.type === "confirmAndRunSweep") {
        const approved = new Set(Array.isArray(msg.ids) ? msg.ids : []);
        const shown = msg.urls && typeof msg.urls === "object" ? msg.urls : {};
        const urlOf = new Map(tabs.map((tab) => [tab.id, tab.url]));
        for (const id of toClose) {
          // Not approved, or a tab that has moved on to another address since it was listed.
          if (!approved.has(id) || (typeof shown[id] === "string" && shown[id] !== urlOf.get(id))) toClose.delete(id);
        }
      }

      const closed = await removeTabs(toClose, tabs, true);
      if (settings.askBeforeClosing) await refreshBadges();
      return { ok: true, closed };
    });
  }

  if (msg.type === "getCleanupHistory") return queueOperation(async () => getCleanupHistory(await senderIsPrivate(sender)));
  if (msg.type === "restoreCleanupHistory") return queueOperation(async () => restoreHistory(msg.ids, await senderIsPrivate(sender)));
  if (msg.type === "clearCleanupHistory") return queueOperation(async () => clearHistory(await senderIsPrivate(sender)));
  if (msg.type === "getGroupProtection") return queueOperation(async () => {
    const tabs = await browser.tabs.query({});
    return { protection: await getGroupProtection(tabs, await getSettings()) };
  });
  if (msg.type === "setGroupProtection") return queueOperation(async () => {
    if (typeof msg.groupId !== "number" || msg.groupId === -1 || typeof msg.protected !== "boolean") return { ok: false };
    const tabs = await browser.tabs.query({});
    const members = tabs.filter((t) => t.groupId === msg.groupId);
    if (!members.length) return { ok: false };
    const key = TAB_KEYS.groupProtection;
    // The change must take for the whole group or not at all: a group left half-changed can flip later,
    // when the member that kept the old value closes. Remember every member's value first.
    let before;
    try {
      await groupChangesSettled(members);
      before = await Promise.all(members.map((t) => browser.sessions.getTabValue(t.id, key)));
    } catch (_) {
      return { ok: false, protected: await readGroupPolicy(msg.groupId) };
    }
    const writes = await Promise.allSettled(members.map((t) => browser.sessions.setTabValue(t.id, key, msg.protected)));
    if (writes.some((w) => w.status === "rejected")) {
      // A member that closed or left the group meanwhile doesn't matter. Any other failed write: put back the old values.
      let now = null;
      try { now = await browser.tabs.query({}); } catch (_) { /* unknown: treat every failed member as still there */ }
      const stillThere = (tab) => !now || now.some((t) => t.id === tab.id && t.groupId === msg.groupId);
      if (members.some((t, i) => writes[i].status === "rejected" && stillThere(t))) {
        // Only on tabs still in this group, checked per tab right before its write: a tab that moved meanwhile
        // has its new group's policy, and this group's old value written there could unprotect that other group.
        // A tab whose membership can't be read is left alone. Each tab is handled on its own, so one closed tab
        // doesn't stop the rollback for the rest.
        await groupChangesSettled(members);
        await Promise.allSettled(members.map(async (t, i) => {
          if (writes[i].status !== "fulfilled") return;
          const current = await browser.tabs.get(t.id);
          if (current.groupId !== msg.groupId || groupChanges.has(t.id)) return;
          if (before[i] === undefined) await browser.sessions.removeTabValue(t.id, key);
          else await browser.sessions.setTabValue(t.id, key, before[i]);
        }));
      }
    }
    // Answer with the protection actually in force, read back strictly: true/false, or null when unknown.
    const inForce = await readGroupPolicy(msg.groupId);
    return { ok: inForce === msg.protected, protected: inForce };
  });

  // Unknown message type: no response.
});
