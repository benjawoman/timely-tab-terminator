/* Timely Tab Terminator — shared helpers used by both the background
 * script and the popup. Loaded first in both contexts. */

const DEFAULTS = {
  enabled: true,
  // Idle limit for new installs (Ben, 11-25: 15 minutes); a saved limit is kept on update.
  maxAgeMinutes: 15,
  tabThreshold: 20,
  whitelist: [],
  closePinned: false,
  closeAudible: false,
  hardMaxAgeEnabled: false,
  hardMaxAgeMinutes: 10,
  // Minimum age for unread tabs; 0 disables this additional guard.
  dumpMaxAgeMinutes: 10,
  protectGroups: true,
  // Ben, 12-08: tabs cleanup would close wait for a check in the popup instead of closing by themselves
  // (blank new tabs still close). Off to start, so cleanup stays automatic.
  askBeforeClosing: false,
  // Ben, 12-13: a used tab left for the Idle limit can close even when its window is at or below the target.
  closeUnderTarget: false,
  theme: "light"
};

// Per-tab session-storage keys (Firefox sessions API). Shared because
// the popup reads and writes some of them too.
const TAB_KEYS = {
  createdAt: "ttt.createdAt",
  visited: "ttt.visited",
  // Total time this tab has been the one you were looking at (ms).
  activeMs: "ttt.activeMs",
  recentUsage: "ttt.recentUsage",
  groupProtection: "ttt.groupProtection",
  restoredUntil: "ttt.restoredUntil",
  keep: "ttt.keep",
  // When the person last said "leave it" (x) to a tab waiting for their OK: it is left alone until it is used again.
  declinedAt: "ttt.declinedAt"
};

// Time spent on a tab buys it a longer idle limit. One visit counts for
// at most STINT_CAP_MS, so a tab left on screen overnight earns only
// that much.
const STINT_CAP_MS = 30 * 60 * 1000;
const USAGE_MAX_FACTOR = 4;
const USAGE_FULL_MINUTES = 60;

// With "close unused tabs under the target" on, a tab with this much time spent on it, all visits together, is
// still left until its window is over the target (Ben, 12-13).
const LOTS_OF_TIME_MINUTES = 10;

// Idle-limit multiplier for a tab's total time spent:
//   under 1 min -> 1x, 10 min -> about 2.2x, 30 min -> about 3.1x,
//   60 min or more -> 4x.
function usageFactor(activeMs) {
  const minutes = (activeMs || 0) / 60000;
  if (minutes <= 1) return 1;
  const share = Math.min(1, Math.sqrt((minutes - 1) / (USAGE_FULL_MINUTES - 1)));
  return 1 + (USAGE_MAX_FACTOR - 1) * share;
}

const GROUP_COLORS = {
  blue: "#1c71d8",
  purple: "#9141ac",
  cyan: "#0c8c8c",
  green: "#26a269",
  yellow: "#c89800",
  orange: "#e66100",
  red: "#e01b24",
  pink: "#c061cb",
  grey: "#77767b"
};

function hostnameOf(url) {
  try {
    const parsed = new URL(url);
    // A trailing dot ("intranet.test.") names the same host; the whitelist keeps the name without it.
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname.replace(/[.]$/, "") : "";
  } catch {
    return "";
  }
}

// Blank new tabs close after this long unused, whatever the Target or Idle limit (Ben, 12-08).
const BLANK_IDLE_MINUTES = 5;

// Pages with no website in them. Closing one loses nothing, and Firefox keeps no closed-tab record of it.
// about:blank is not one of them: a page can open one and write into it, and once its opener is gone there is
// no telling that apart from an empty tab (Codex review, 12-09).
function isBlankUrl(url) {
  return url === "about:newtab" || url === "about:home";
}

// Firefox's own pages that close like websites (Ben, 12-08). Any other about: page stays: reader view holds an
// article, session restore holds a crashed session, and the developer tools hold a debugging session.
const FIREFOX_PAGES = new Set([
  "about", "addons", "certificate", "config", "crashes", "debugging", "downloads", "license", "logins", "memory",
  "networking", "policies", "preferences", "processes", "profiles", "protections", "studies", "support",
  "telemetry", "webrtc"
]);
function isFirefoxPage(url) {
  const match = /^about:([a-z-]+)(?=$|[?#])/.exec(url || "");
  return Boolean(match) && FIREFOX_PAGES.has(match[1]);
}

function formatDuration(ms) {
  if (ms == null || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return "<1m";

  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;

  const hr = Math.floor(min / 60);
  const rmin = min % 60;
  if (hr < 24) return rmin > 0 ? `${hr}h ${rmin}m` : `${hr}h`;

  const day = Math.floor(hr / 24);
  const rhr = hr % 24;
  if (day < 7) return rhr > 0 ? `${day}d ${rhr}h` : `${day}d`;

  const week = Math.floor(day / 7);
  const rday = day % 7;
  return rday > 0 ? `${week}w ${rday}d` : `${week}w`;
}

// True when a hostname is a whitelist entry or a subdomain of one.
// Entries are expected to be normalized already (see below).
function hostMatchesWhitelist(host, whitelist) {
  if (!host) return false;
  const h = host.toLowerCase();
  // An entry saved with a trailing dot (as 2.0.1 allowed) names the same host as one without it.
  return (whitelist || []).some((entry) => {
    const e = String(entry || "").replace(/[.]$/, "");
    return e && (h === e || h.endsWith("." + e));
  });
}

// Normalizes one whitelist line into a bare hostname, so pasted URLs
// and wildcards still work:
//   https://www.example.com/page  ->  example.com
//   *.example.com                 ->  example.com
//   example.com:8080/foo          ->  example.com
//   bücher.de                     ->  xn--bcher-kva.de (matches tab hosts)
// Lines that cannot be a hostname are dropped.
function normalizeWhitelistEntry(line) {
  let entry = String(line || "").trim().toLowerCase();
  if (!entry) return "";

  if (entry.includes("://")) {
    entry = hostnameOf(entry); // "" when it does not parse
  } else {
    entry = entry.split(/[/?#]/)[0];
    entry = entry.replace(/^\*\./, "");
    // Let the URL parser drop any port and convert non-ASCII names to
    // the punycode form that tab URLs use.
    entry = hostnameOf("http://" + entry);
  }

  entry = entry.replace(/^\*\./, "");
  entry = entry.replace(/^www\./, "");
  entry = entry.replace(/\.$/, "");

  // Hostnames, and IPv6 literals in brackets ("[::1]"), which the URL parser keeps that way in tab addresses.
  if (!entry || (/[^\w.-]/.test(entry) && !/^\[[0-9a-f:.]+\]$/.test(entry))) return "";
  return entry;
}

function parseWhitelist(text) {
  const seen = new Set();
  const entries = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const entry = normalizeWhitelistEntry(line);
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
  }
  return entries;
}
